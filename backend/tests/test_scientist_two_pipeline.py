"""阶段4：ScientistTwo 六阶段编排流程骨架 + 角色异构模型选配 / 会话内热切换。

覆盖：

* 角色注册表与全局「角色 → 模型」默认映射（含分组批量、422 校验）；
* 默认 Stub 全流程 Stage 1 → Stage 6 到达 ``completed``，并校验时间线事件与
  ``state_json`` 断点持久化；
* ``stub_script`` 驱动的分支：Stage 2 Engineer 精炼、Stage 3 全 Bad →
  ``no_improvement``、Stage 4 Refine 严格更优/非更优、Stage 5 审稿 < 阈值触发
  Rebuttal、Stage 6 Refine 严格更优后回跳 Stage 4 → 5 → 6；
* 单步暂停 + 会话内模型热切换 + 多会话隔离；
* 401（未登录）与 422（非法 Profile / 角色 / 脚本）错误码。
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import time
from typing import Any, Iterable
from uuid import uuid4

import pytest

from backend.app.core.models import PipelineRun
from backend.tests.conftest import authed_client

#: 终态（需要等 pipeline_finished 事件落库）
TERMINAL_STATUSES = frozenset({"completed", "failed", "cancelled", "no_improvement"})

#: 测试用紧凑预算（默认值太大，会让单个用例跑几十次子 Agent 调用）
BUDGET: dict[str, Any] = {
    "max_limitation_rounds": 2,
    "n_seed": 2,
    "n_eng": 2,
    "n_0": 1,
    "max_evolve_rounds": 1,
    "n_k": 1,
    "n_e": 0,
    "target_good_ideas": 1,
    "h_best": 1,
    "n_abl": 1,
    "review_accept_threshold": 8.0,
    "n_peer": 1,
    "n_meta": 1,
}

#: 任务书 §D 提供的两个可用模型端点
PROFILE_A: dict[str, Any] = {
    "provider": "openai",
    "base_url": "http://192.168.10.121:8000/v1",
    "api_key": "sk-token",
    "model": "Qwen4-35B-A3B",
    "timeout_sec": 600,
}
PROFILE_B: dict[str, Any] = {
    "provider": "openai",
    "base_url": "http://192.168.10.121:8000/v1",
    "api_key": "sk-token",
    "model": "Qwen3.8-27B",
    "timeout_sec": 600,
}

ALL_GROUPS = ("ideation", "coding", "review", "writing")


# ---------------------------------------------------------------------------
# 辅助
# ---------------------------------------------------------------------------
async def _create_project(client: Any) -> str:
    response = await client.post(
        "/api/v1/projects",
        json={"name": f"p4-{uuid4().hex[:8]}", "description": "阶段4 流水线测试"},
    )
    assert response.status_code == 201, response.text
    return response.json()["id"]


async def _save_profile(client: Any, name: str, payload: dict[str, Any]) -> None:
    response = await client.put(f"/api/v1/config/llm-profiles/{name}", json=payload)
    assert response.status_code == 200, response.text


async def _create_run(client: Any, project_id: str, **overrides: Any) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "title": "ScientistTwo 六阶段演练",
        "problem_statement": "长尾样本下现有方法失效（测试问题陈述）",
        "budget_config": BUDGET,
    }
    payload.update(overrides)
    response = await client.post(f"/api/v1/projects/{project_id}/pipelines", json=payload)
    assert response.status_code == 201, response.text
    return response.json()


async def _detail(client: Any, run_id: str) -> dict[str, Any]:
    response = await client.get(f"/api/v1/pipelines/{run_id}")
    assert response.status_code == 200, response.text
    return response.json()


async def _wait_status(
    client: Any, run_id: str, targets: Iterable[str], *, timeout: float = 60.0
) -> dict[str, Any]:
    wanted = set(targets)
    deadline = time.monotonic() + timeout
    last: dict[str, Any] | None = None
    while time.monotonic() < deadline:
        last = await _detail(client, run_id)
        if last["status"] in wanted:
            # 终态要等 pipeline_finished 审计事件落库，避免与后台任务的收尾写入竞态
            if last["status"] not in TERMINAL_STATUSES:
                return last
            if any(event["event_type"] == "pipeline_finished" for event in last["events"]):
                return last
        await asyncio.sleep(0.02)
    raise AssertionError(
        f"状态未在 {timeout}s 内到达 {wanted}；当前={last and last.get('status')} "
        f"error={last and last.get('error_message')}"
    )


async def _wait_calls(
    client: Any,
    run_id: str,
    count: int,
    *,
    status: str = "paused",
    timeout: float = 60.0,
) -> dict[str, Any]:
    """单步推进后等待「第 N 个子 Agent 已完成且重新暂停」。"""
    deadline = time.monotonic() + timeout
    last: dict[str, Any] | None = None
    while time.monotonic() < deadline:
        last = await _detail(client, run_id)
        if last["status"] == status and len(_events(last, "agent_completed")) >= count:
            return last
        await asyncio.sleep(0.02)
    raise AssertionError(
        f"等待第 {count} 次子 Agent 完成后暂停超时；当前={last and last.get('status')} "
        f"calls={last and len(_events(last, 'agent_completed'))}"
    )


async def _step_until(
    client: Any, run_id: str, count: int, *, timeout: float = 120.0
) -> dict[str, Any]:
    """连续单步推进，直到累计完成 ``count`` 个子 Agent（每一步后都应重新 paused）。"""
    deadline = time.monotonic() + timeout
    detail = await _detail(client, run_id)
    calls = len(_events(detail, "agent_completed"))
    while calls < count:
        if time.monotonic() > deadline:
            raise AssertionError(f"单步推进到第 {count} 次调用超时（当前 {calls} 次）")
        step = await client.post(f"/api/v1/pipelines/{run_id}/step")
        assert step.status_code == 200, step.text
        detail = await _wait_calls(client, run_id, calls + 1)
        calls = len(_events(detail, "agent_completed"))
    return detail

async def _run_to(
    client: Any, project_id: str, targets: Iterable[str], **payload: Any
) -> dict[str, Any]:
    run = await _create_run(client, project_id, **payload)
    response = await client.post(f"/api/v1/pipelines/{run['id']}/start")
    assert response.status_code == 200, response.text
    return await _wait_status(client, run["id"], targets)


def _events(detail: dict[str, Any], event_type: str) -> list[dict[str, Any]]:
    return [event for event in detail["events"] if event["event_type"] == event_type]


def _roles_called(detail: dict[str, Any]) -> list[str]:
    return [event["payload"]["role_id"] for event in _events(detail, "agent_completed")]


# ---------------------------------------------------------------------------
# 角色注册表 / 全局模型映射
# ---------------------------------------------------------------------------
async def test_agent_roles_returns_all_roles_with_groups_and_stages(app_bundle: Any) -> None:
    client = await authed_client(app_bundle)
    try:
        response = await client.get("/api/v1/agent/roles")
        assert response.status_code == 200, response.text
        body = response.json()

        # §3.1–§3.6 逐一点名的子 Agent：4+8+2+4+5+3 = 26
        assert body["count"] == 26
        assert len(body["items"]) == 26
        stage_counts = {stage["stage"]: len(stage["role_ids"]) for stage in body["stages"]}
        assert stage_counts == {1: 4, 2: 8, 3: 2, 4: 4, 5: 5, 6: 3}
        assert [group["key"] for group in body["groups"]] == list(ALL_GROUPS)
        assert {group["label"] for group in body["groups"]} == {
            "调研与构思组",
            "编程与实验组",
            "评审组",
            "写作与终审组",
        }

        role_ids = {item["role_id"] for item in body["items"]}
        for required in (
            "limitation_extractor",
            "limitation_verifier",
            "idea_generator",
            "novelty_checker",
            "baseline_coder",
            "subset_coder",
            "subset_critic",
            "subset_engineer",
            "fullset_coder",
            "fullset_critic",
            "fullset_engineer",
            "spec_auditor",
            "idea_evolver",
            "idea_selector",
            "ablation_planner",
            "ablation_coder",
            "ablation_critic",
            "result_comparator",
            "initial_drafter",
            "peer_reviewer",
            "rebuttal_planner",
            "rebuttal_coder",
            "paper_enhancer",
            "meta_reviewer",
            "ref_verifier",
            "method_code_auditor",
        ):
            assert required in role_ids

        # 每条元数据都带分组 / 阶段 / 工作区归属
        for item in body["items"]:
            assert item["group"] in ALL_GROUPS
            assert 1 <= item["stage"] <= 6
            assert item["workspace_scope"] in ("research", "experiment", "both")
            assert item["stage_label"].startswith(f"Stage {item['stage']}")
        assert body["bindings"] == {}
        assert body["profiles"] == []
    finally:
        await client.aclose()


async def test_global_agent_model_bindings_support_group_batch_and_validation(
    app_bundle: Any,
) -> None:
    client = await authed_client(app_bundle)
    try:
        await _save_profile(client, "qwen-a", PROFILE_A)
        await _save_profile(client, "qwen-b", PROFILE_B)

        response = await client.put(
            "/api/v1/config/agent-models",
            json={
                "group_bindings": {"review": "qwen-a"},
                "bindings": {"__default__": "qwen-b", "subset_coder": None},
            },
        )
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["default_binding"] == "qwen-b"
        assert body["profiles"] == ["qwen-a", "qwen-b"]

        by_role = {item["role_id"]: item for item in body["items"]}
        # 评审组整体落到 qwen-a，来源标记为 global_default
        assert by_role["subset_critic"]["llm_profile_name"] == "qwen-a"
        assert by_role["subset_critic"]["source"] == "global_default"
        assert by_role["subset_critic"]["model"] == PROFILE_A["model"]
        # 未单独配置的角色回退到全局兜底 qwen-b
        assert by_role["subset_coder"]["llm_profile_name"] == "qwen-b"
        assert by_role["subset_coder"]["source"] == "global_default"

        # 映射确实落盘到 {data_dir}/config/agent_model_bindings.json
        store = app_bundle.settings.config_store_dir / "agent_model_bindings.json"
        assert store.is_file()
        persisted = json.loads(store.read_text(encoding="utf-8"))["bindings"]
        assert persisted["__default__"] == "qwen-b"
        assert persisted["subset_critic"] == "qwen-a"

        # 未知 Profile → 422；未知角色 → 422；未知分组 → 422
        assert (
            await client.put(
                "/api/v1/config/agent-models", json={"bindings": {"subset_coder": "nope"}}
            )
        ).status_code == 422
        assert (
            await client.put(
                "/api/v1/config/agent-models",
                json={"bindings": {"not_a_role": "qwen-a"}},
            )
        ).status_code == 422
        assert (
            await client.put(
                "/api/v1/config/agent-models", json={"group_bindings": {"nope": "qwen-a"}}
            )
        ).status_code == 422

        # 角色列表接口同步返回全局绑定
        roles = (await client.get("/api/v1/agent/roles")).json()
        assert roles["default_binding"] == "qwen-b"
        assert roles["bindings"]["subset_critic"] == "qwen-a"
    finally:
        await client.aclose()


# ---------------------------------------------------------------------------
# 全流程（默认 Stub 顺利路径）
# ---------------------------------------------------------------------------
async def test_default_stub_runs_all_six_stages_to_completed(app_bundle: Any) -> None:
    client = await authed_client(app_bundle)
    try:
        project_id = await _create_project(client)
        detail = await _run_to(client, project_id, {"completed"})
        run_id = detail["id"]

        # 1) 6 个阶段全部进入并完成
        assert detail["status"] == "completed"
        assert {stage["stage"]: stage["status"] for stage in detail["progress"]["stages"]} == {
            1: "completed",
            2: "completed",
            3: "completed",
            4: "completed",
            5: "completed",
            6: "completed",
        }
        entered = {event["payload"]["stage"] for event in _events(detail, "stage_entered")}
        assert entered == {1, 2, 3, 4, 5, 6}

        # 2) 状态机关键产物
        state = detail["state"]
        assert state["limitations"]["verified"] is True
        assert len(state["seed_ideas"]) == BUDGET["n_seed"]
        assert len(state["good_ideas"]) >= BUDGET["target_good_ideas"]
        assert state["h_best"]["idea_id"] == state["good_ideas"][0]["idea_id"]
        assert state["best_artifact"]["scope"] == "fullset"
        assert state["ablation_verdict"]["verdict"] == "Good"
        assert state["peer_reviews"][-1]["score"] >= BUDGET["review_accept_threshold"]
        assert state["meta_reviews"][-1]["decision"] == "Accept"
        assert state["integrity"]["passed"] is True
        assert detail["progress"]["good_ideas"] >= 1
        assert detail["progress"]["best_review_score"] >= 8.0
        assert detail["progress"]["limitations"] >= 1

        # 3) 时间线事件齐全，且每条 agent_completed 都带审计字段
        event_types = {event["event_type"] for event in detail["events"]}
        assert {
            "pipeline_started",
            "stage_entered",
            "agent_invoked",
            "agent_completed",
            "critic_verdict",
            "pipeline_finished",
        } <= event_types
        completions = _events(detail, "agent_completed")
        assert len(completions) >= 10
        for event in completions:
            payload = event["payload"]
            assert payload["role_id"]
            assert "llm_profile_name" in payload
            assert "model" in payload
            assert "provider" in payload
            assert isinstance(payload["duration_ms"], (int, float))
            assert payload["output_summary"]
            assert payload["output"]
        assert _events(detail, "pipeline_started")[0]["payload"]["title"]
        assert _events(detail, "pipeline_finished")[-1]["payload"]["status"] == "completed"

        # 4) 断点持久化：pipeline_runs.state_json 里就是完整状态快照
        async with app_bundle.db.session() as session:
            from backend.app.core.models import PipelineRun

            row = await session.get(PipelineRun, run_id)
            assert row is not None
            assert row.status == "completed"
            snapshot = json.loads(row.state_json)
        assert snapshot["run_id"] == run_id
        assert snapshot["status"] == "completed"
        assert snapshot["current_stage"] == 6
        assert snapshot["budget"]["target_good_ideas"] == BUDGET["target_good_ideas"]

        # 5) 会话已终结：不能再启动
        again = await client.post(f"/api/v1/pipelines/{run_id}/start")
        assert again.status_code == 409

        # 6) 会话列表能查到
        listing = await client.get(f"/api/v1/projects/{project_id}/pipelines")
        assert listing.status_code == 200
        assert [item["id"] for item in listing.json()["items"]] == [run_id]
    finally:
        await client.aclose()


# ---------------------------------------------------------------------------
# 分支：Stage 2 Engineer 精炼
# ---------------------------------------------------------------------------
async def test_stage2_engineer_loop_refines_and_passes(app_bundle: Any) -> None:
    client = await authed_client(app_bundle)
    try:
        project_id = await _create_project(client)
        detail = await _run_to(
            client,
            project_id,
            {"completed"},
            stub_script={
                "subset_critic": [{"verdict": "Engineer"}, {"verdict": "Good", "sticky": True}]
            },
        )
        assert detail["status"] == "completed"
        assert detail["state"]["loops"]["subset_engineer"] == 1
        called = _roles_called(detail)
        assert called.count("subset_engineer") == 1
        assert called.count("subset_critic") >= 2
        # Engineer 判决进入 critic_verdict 事件
        verdicts = [
            event["payload"]["verdict"]
            for event in _events(detail, "critic_verdict")
            if event["payload"].get("kind") == "critic"
        ]
        assert "Engineer" in verdicts
        assert verdicts[-1] == "Good"
    finally:
        await client.aclose()


# ---------------------------------------------------------------------------
# 分支：Stage 3 全部 Bad → no_improvement
# ---------------------------------------------------------------------------
async def test_stage3_all_bad_ideas_terminate_no_improvement(app_bundle: Any) -> None:
    client = await authed_client(app_bundle)
    try:
        project_id = await _create_project(client)
        detail = await _run_to(
            client,
            project_id,
            {"no_improvement"},
            stub_script={"subset_critic": [{"verdict": "Bad", "sticky": True}]},
        )
        assert detail["status"] == "no_improvement"
        assert detail["progress"]["good_ideas"] == 0
        assert detail["state"]["eliminated_ideas"]
        assert detail["state"]["h_best"] is None
        assert detail["progress"]["stages"][2]["status"] == "failed"
        # 没进入下游阶段
        assert _events(detail, "stage_entered")[-1]["payload"]["stage"] == 2
        assert not any(
            event["payload"].get("role_id") in ("ablation_planner", "initial_drafter")
            for event in _events(detail, "agent_completed")
        )
        assert _events(detail, "pipeline_finished")[-1]["payload"]["status"] == "no_improvement"
    finally:
        await client.aclose()


# ---------------------------------------------------------------------------
# 分支：Stage 4 Refine 严格更优 vs 非更优
# ---------------------------------------------------------------------------
async def test_stage4_refine_strictly_better_updates_and_reruns_ablation(app_bundle: Any) -> None:
    client = await authed_client(app_bundle)
    try:
        project_id = await _create_project(client)
        detail = await _run_to(
            client,
            project_id,
            {"completed"},
            stub_script={
                "ablation_critic": [{"verdict": "Refine"}, {"verdict": "Good", "sticky": True}],
                "result_comparator": [{"strictly_better": True}],
            },
        )
        assert detail["status"] == "completed"
        state = detail["state"]
        assert state["comparison"]["strictly_better"] is True
        # 严格更优 → 采纳精修产物并重跑消融（第二轮 Good）
        assert state["loops"]["ablation"] == 2
        assert state["best_artifact"]["artifact_id"].endswith("-eng1")
        assert state["ablation_verdict"]["verdict"] == "Good"
        assert _roles_called(detail).count("result_comparator") == 1
    finally:
        await client.aclose()


async def test_stage4_refine_not_better_discards_engineered_result(app_bundle: Any) -> None:
    client = await authed_client(app_bundle)
    try:
        project_id = await _create_project(client)
        detail = await _run_to(
            client,
            project_id,
            {"completed"},
            stub_script={
                "ablation_critic": [{"verdict": "Refine"}],
                "result_comparator": [{"strictly_better": False}],
            },
        )
        assert detail["status"] == "completed"
        state = detail["state"]
        assert state["comparison"]["strictly_better"] is False
        # 丢弃回滚：只跑了一轮消融，最优产物仍是原始全量实现
        assert state["loops"]["ablation"] == 1
        assert not state["best_artifact"]["artifact_id"].endswith("-eng1")
        assert state["best_artifact"]["primary_metric_value"] == 0.68
    finally:
        await client.aclose()


# ---------------------------------------------------------------------------
# 分支：Stage 5 审稿分不足触发 Rebuttal 循环
# ---------------------------------------------------------------------------
async def test_stage5_low_score_triggers_rebuttal_loop(app_bundle: Any) -> None:
    client = await authed_client(app_bundle)
    try:
        project_id = await _create_project(client)
        detail = await _run_to(
            client,
            project_id,
            {"completed"},
            stub_script={"peer_reviewer": [{"score": 6.0}, {"score": 8.6, "sticky": True}]},
        )
        assert detail["status"] == "completed"
        state = detail["state"]
        assert state["loops"]["peer"] == 1
        assert len(state["peer_reviews"]) == 2
        assert state["peer_reviews"][0]["score"] == 6.0
        assert state["peer_reviews"][-1]["score"] == 8.6
        called = _roles_called(detail)
        for role in ("rebuttal_planner", "rebuttal_coder", "paper_enhancer"):
            assert role in called
        assert called.index("rebuttal_planner") < called.index("rebuttal_coder")
        assert called.index("rebuttal_coder") < called.index("paper_enhancer")
        # 修订稿被采纳
        assert state["draft"]["revision_index"] >= 1
    finally:
        await client.aclose()


# ---------------------------------------------------------------------------
# 分支：Stage 6 Refine 严格更优 → 回跳 Stage 4 → 5 → 6
# ---------------------------------------------------------------------------
async def test_stage6_refine_strictly_better_reenters_stage_four(app_bundle: Any) -> None:
    client = await authed_client(app_bundle)
    try:
        project_id = await _create_project(client)
        detail = await _run_to(
            client,
            project_id,
            {"completed"},
            stub_script={
                "meta_reviewer": [{"decision": "Refine"}, {"decision": "Accept", "sticky": True}],
                "result_comparator": [{"strictly_better": True}],
            },
        )
        assert detail["status"] == "completed"
        state = detail["state"]
        assert state["stage6_reentries"] == 1
        assert state["comparison"]["strictly_better"] is True
        assert [item["decision"] for item in state["meta_reviews"]] == ["Refine", "Accept"]
        # Stage 4 / 5 / 6 各进入两次（首轮 + 回跳）
        entered = [event["payload"]["stage"] for event in _events(detail, "stage_entered")]
        assert entered.count(4) == 2
        assert entered.count(5) == 2
        assert entered.count(6) == 2
        assert detail["progress"]["stages"][5]["status"] == "completed"
        assert state["integrity"]["passed"] is True
    finally:
        await client.aclose()


async def test_stage6_refine_not_better_keeps_best_and_completes(app_bundle: Any) -> None:
    client = await authed_client(app_bundle)
    try:
        project_id = await _create_project(client)
        detail = await _run_to(
            client,
            project_id,
            {"completed"},
            stub_script={
                "meta_reviewer": [{"decision": "Refine"}, {"decision": "Accept", "sticky": True}],
                "result_comparator": [{"strictly_better": False}],
            },
        )
        assert detail["status"] == "completed"
        state = detail["state"]
        assert state["stage6_reentries"] == 0
        entered = [event["payload"]["stage"] for event in _events(detail, "stage_entered")]
        assert entered.count(4) == 1
        assert "保留原最优产出" in (state["finished_reason"] or "")
        assert [item["decision"] for item in state["meta_reviews"]] == ["Refine"]
    finally:
        await client.aclose()


# ---------------------------------------------------------------------------
# 单步暂停 + 会话内模型热切换（核心用例）
# ---------------------------------------------------------------------------
async def test_step_mode_pause_hot_switch_and_resume(app_bundle: Any) -> None:
    client = await authed_client(app_bundle)
    try:
        await _save_profile(client, "qwen-a", PROFILE_A)
        await _save_profile(client, "qwen-b", PROFILE_B)
        project_id = await _create_project(client)

        run = await _create_run(client, project_id, step_mode=True)
        other = await _create_run(client, project_id, title="隔离验证用会话")
        run_id = run["id"]
        start = await client.post(f"/api/v1/pipelines/{run_id}/start")
        assert start.status_code == 200, start.text
        paused = await _wait_calls(client, run_id, 1)
        first_call = _events(paused, "agent_completed")
        assert len(first_call) == 1
        assert first_call[0]["payload"]["role_id"] == "limitation_extractor"
        # 尚未做任何会话覆盖 → 走「首个可用 Profile」兜底
        assert first_call[0]["payload"]["llm_profile_name"] == "qwen-a"
        assert first_call[0]["payload"]["model_source"] == "fallback"
        assert _events(paused, "pipeline_paused")

        # 会话内热切换：4 个能力分组一次性切到 qwen-b
        switched = await client.patch(
            f"/api/v1/pipelines/{run_id}/agent-models",
            json={"group_overrides": {group: "qwen-b" for group in ALL_GROUPS}},
        )
        assert switched.status_code == 200, switched.text
        body = switched.json()
        assert len(body["items"]) == 26
        assert set(body["overrides"].values()) == {"qwen-b"}
        assert len(body["overrides"]) == 26
        assert all(item["source"] == "session_override" for item in body["items"])
        assert all(item["llm_profile_name"] == "qwen-b" for item in body["items"])

        # 单步推进：只放行一个子 Agent，随后自动回到 paused，且新模型已生效
        step = await client.post(f"/api/v1/pipelines/{run_id}/step")
        assert step.status_code == 200, step.text
        paused2 = await _wait_calls(client, run_id, 2)
        calls = _events(paused2, "agent_completed")
        assert len(calls) == 2
        assert calls[-1]["payload"]["role_id"] == "limitation_verifier"
        assert calls[-1]["payload"]["llm_profile_name"] == "qwen-b"
        assert calls[-1]["payload"]["model"] == PROFILE_B["model"]
        assert calls[-1]["payload"]["provider"] == "openai"

        # 继续自动跑完
        resume = await client.post(f"/api/v1/pipelines/{run_id}/resume")
        assert resume.status_code == 200, resume.text
        done = await _wait_status(client, run_id, {"completed"})
        assert done["step_mode"] is False

        events = done["events"]
        switch_index = next(
            index for index, event in enumerate(events) if event["event_type"] == "model_switched"
        )
        assert switch_index > 0
        after = [
            event["payload"]
            for event in events[switch_index:]
            if event["event_type"] == "agent_completed"
        ]
        assert len(after) >= 8
        assert {payload["llm_profile_name"] for payload in after} == {"qwen-b"}
        assert {payload["model"] for payload in after} == {PROFILE_B["model"]}
        # 热切换审计事件记录了受影响角色与实际生效模型
        switch_payload = events[switch_index]["payload"]
        assert switch_payload["affected_roles"]
        assert switch_payload["overrides"]
        assert switch_payload["switched_by"]

        # ---- 隔离性：另一个会话完全不受影响（无会话覆盖、走全局兜底）
        other_detail = await _detail(client, other["id"])
        assert other_detail["overrides"] == {}
        assert {item["source"] for item in other_detail["agent_models"]} == {"fallback"}
        # 全局映射也没有被污染
        roles = (await client.get("/api/v1/agent/roles")).json()
        assert roles["bindings"] == {}

        # ---- 一键重置回全局默认
        reset = await client.patch(
            f"/api/v1/pipelines/{run_id}/agent-models", json={"reset": True}
        )
        assert reset.status_code == 200, reset.text
        assert reset.json()["overrides"] == {}
        assert {item["source"] for item in reset.json()["items"]} == {"fallback"}
    finally:
        await client.aclose()


async def test_single_role_hot_switch_and_clear_falls_back_to_global(app_bundle: Any) -> None:
    client = await authed_client(app_bundle)
    try:
        await _save_profile(client, "qwen-a", PROFILE_A)
        await _save_profile(client, "qwen-b", PROFILE_B)
        # 全局默认：评审组 qwen-a
        assert (
            await client.put(
                "/api/v1/config/agent-models",
                json={"group_bindings": {"review": "qwen-a"}, "bindings": {"__default__": "qwen-a"}},
            )
        ).status_code == 200

        project_id = await _create_project(client)
        run = await _create_run(client, project_id, step_mode=True)
        assert (await client.post(f"/api/v1/pipelines/{run['id']}/start")).status_code == 200
        await _wait_status(client, run["id"], {"paused"})

        # 只覆盖一个角色
        switched = await client.patch(
            f"/api/v1/pipelines/{run['id']}/agent-models",
            json={"overrides": {"subset_coder": "qwen-b"}},
        )
        assert switched.status_code == 200
        by_role = {item["role_id"]: item for item in switched.json()["items"]}
        assert by_role["subset_coder"]["llm_profile_name"] == "qwen-b"
        assert by_role["subset_coder"]["source"] == "session_override"
        assert by_role["subset_critic"]["llm_profile_name"] == "qwen-a"
        assert by_role["subset_critic"]["source"] == "global_default"

        # 传 null 清除该角色的会话覆盖 → 回退全局默认
        cleared = await client.patch(
            f"/api/v1/pipelines/{run['id']}/agent-models",
            json={"overrides": {"subset_coder": None}},
        )
        assert cleared.status_code == 200
        by_role = {item["role_id"]: item for item in cleared.json()["items"]}
        assert by_role["subset_coder"]["source"] == "global_default"
        assert cleared.json()["overrides"] == {}

        # 收尾：取消会话
        cancelled = await client.post(f"/api/v1/pipelines/{run['id']}/cancel")
        assert cancelled.status_code == 200
        await _wait_status(client, run["id"], {"cancelled"})
    finally:
        await client.aclose()


# ---------------------------------------------------------------------------
# 错误码
# ---------------------------------------------------------------------------
async def test_unauthenticated_requests_return_401(app_bundle: Any) -> None:
    async with app_bundle.client() as anon:
        assert (await anon.get("/api/v1/agent/roles")).status_code == 401
        assert (await anon.get("/api/v1/pipelines/whatever")).status_code == 401
        assert (
            await anon.patch("/api/v1/pipelines/whatever/agent-models", json={"reset": True})
        ).status_code == 401
        assert (
            await anon.post("/api/v1/projects/whatever/pipelines", json={"title": "x"})
        ).status_code == 401
        assert (
            await anon.put("/api/v1/config/agent-models", json={"bindings": {}})
        ).status_code == 401


async def test_invalid_model_references_return_422(app_bundle: Any) -> None:
    client = await authed_client(app_bundle)
    try:
        await _save_profile(client, "qwen-a", PROFILE_A)
        project_id = await _create_project(client)

        # 创建时覆盖了不存在的 Profile
        created = await client.post(
            f"/api/v1/projects/{project_id}/pipelines",
            json={
                "title": "非法覆盖",
                "agent_model_overrides": {"subset_coder": "does-not-exist"},
            },
        )
        assert created.status_code == 422, created.text

        # 创建时引用未注册角色
        bad_role = await client.post(
            f"/api/v1/projects/{project_id}/pipelines",
            json={"title": "非法角色", "agent_model_overrides": {"nope": "qwen-a"}},
        )
        assert bad_role.status_code == 422, bad_role.text

        # stub_script 引用未注册角色
        bad_script = await client.post(
            f"/api/v1/projects/{project_id}/pipelines",
            json={"title": "非法脚本", "stub_script": {"nope": [{"verdict": "Good"}]}},
        )
        assert bad_script.status_code == 422, bad_script.text

        # 会话内热切换引用不存在的 Profile
        run = await _create_run(client, project_id)
        patch = await client.patch(
            f"/api/v1/pipelines/{run['id']}/agent-models",
            json={"overrides": {"peer_reviewer": "does-not-exist"}},
        )
        assert patch.status_code == 422, patch.text

        # 会话内热切换引用未注册角色 / 未知分组
        assert (
            await client.patch(
                f"/api/v1/pipelines/{run['id']}/agent-models",
                json={"overrides": {"nope": "qwen-a"}},
            )
        ).status_code == 422
        assert (
            await client.patch(
                f"/api/v1/pipelines/{run['id']}/agent-models",
                json={"group_overrides": {"nope": "qwen-a"}},
            )
        ).status_code == 422

        # 不存在的项目 / 会话
        assert (
            await client.post(
                "/api/v1/projects/00000000-0000-0000-0000-000000000000/pipelines",
                json={"title": "x"},
            )
        ).status_code == 404
        assert (await client.get("/api/v1/pipelines/00000000-0000-0000-0000-000000000000")).status_code == 404
    finally:
        await client.aclose()


# ---------------------------------------------------------------------------
# 断点续跑（进程重启后从 state_json 继续）
# ---------------------------------------------------------------------------
async def test_resume_from_checkpoint_after_worker_loss(app_bundle: Any) -> None:
    """模拟进程崩溃后从 ``pipeline_runs.state_json`` 断点续跑（阶段级恢复）。"""
    client = await authed_client(app_bundle)
    try:
        await _save_profile(client, "qwen-a", PROFILE_A)
        project_id = await _create_project(client)
        run = await _create_run(client, project_id, step_mode=True)
        run_id = run["id"]
        assert (await client.post(f"/api/v1/pipelines/{run_id}/start")).status_code == 200

        # 单步推进到 Stage 1 结束（6 次调用：extractor/verifier + 2×(generator/novelty)）
        stage1_calls = 2 + 2 * BUDGET["n_seed"]
        paused = await _step_until(client, run_id, stage1_calls)
        assert paused["state"]["stage_status"]["1"] == "completed"
        before = _roles_called(paused)
        assert before.count("limitation_extractor") == 1

        # 杀掉内存里的后台任务，并把库里的状态改回 paused：
        # 真实进程崩溃时 pipeline_runs 里留下的正是 paused + 完整 state_json
        hub = app_bundle.app.state.pipelines
        task = hub.runtime(run_id).task
        assert task is not None
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task
        hub._runtimes.clear()
        async with app_bundle.db.session() as session:
            row = await session.get(PipelineRun, run_id)
            assert row is not None
            row.status = "paused"
            row.current_role = None

        resumed = await client.post(f"/api/v1/pipelines/{run_id}/resume")
        assert resumed.status_code == 200, resumed.text
        done = await _wait_status(client, run_id, {"completed"})

        # Stage 1 已完成 → 断点续跑不重复提取局限；后续阶段继续推进到 Stage 6
        called = _roles_called(done)
        assert called.count("limitation_extractor") == 1
        assert called.count("limitation_verifier") == 1
        assert called.count("idea_generator") == BUDGET["n_seed"]
        assert done["progress"]["stages"][5]["status"] == "completed"
        assert done["state"]["limitations"]["verified"] is True
        assert done["state"]["seed_ideas"]
    finally:
        await client.aclose()
