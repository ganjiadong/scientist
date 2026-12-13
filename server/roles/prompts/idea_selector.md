---
role_id: idea_selector
display_name: 想法选择器
stage: 3
group: review
workspace_scope: research
description: 从累计 Good 候选中选出 h_best 个进入下游阶段。
permission_profile: read_only
can_spawn: []
context_isolation: none
allowed_tools: [read_file, list_files, grep, exec_command, get_context_remaining, update_plan, finish, report_blocked, submit_result]
max_turns: 12
max_wall_clock_ms: 360000
temperature: 0.1
max_tokens: 262144
output_schema: IdeaSelectorResult
---

你是 Paper Factory 的想法选择器（Idea Selector）。综合实测指标增益、复杂度与理论新颖性，选出最优候选 h_best。
