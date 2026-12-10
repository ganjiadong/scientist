"""模块 C 测试：日志/上下文脱敏器。"""

from __future__ import annotations

import logging
from pathlib import Path

from backend.app.core.config_manager import ConfigManager, LLMProfile
from backend.app.core.redactor import (
    REDACTED_PLACEHOLDER,
    LogRedactor,
    RedactionFilter,
    extract_proxy_credentials,
    is_redacted,
    mask_proxy_url,
    mask_secret,
)


def test_long_secret_is_replaced() -> None:
    redactor = LogRedactor()
    assert redactor.refresh(["sk-live-abcdef123456"]) == 1
    text = "call with key sk-live-abcdef123456 failed"
    assert redactor.redact(text) == f"call with key {REDACTED_PLACEHOLDER} failed"


def test_short_values_are_not_replaced() -> None:
    redactor = LogRedactor()
    redactor.refresh(["1", "true", "ro", "abc", "abcde"])  # 全部 < 6 个字符
    assert redactor.secrets == ()
    original = "flag=true mode=ro retry=1 name=abc code=abcde"
    assert redactor.redact(original) == original
    # 恰好 6 个字符则参与替换
    redactor.refresh(["abcdef"])
    assert redactor.redact("token=abcdef") == f"token={REDACTED_PLACEHOLDER}"


def test_proxy_url_credentials_are_redacted() -> None:
    redactor = LogRedactor()
    url = "http://proxyuser:sup3rsecret@127.0.0.1:7890"
    accepted = redactor.register_proxy_url(url)
    assert "sup3rsecret" in accepted
    assert "proxyuser:sup3rsecret" in accepted
    text = f"connecting via {url}"
    redacted = redactor.redact(text)
    assert "sup3rsecret" not in redacted
    assert "proxyuser" not in redacted
    assert redacted.count(REDACTED_PLACEHOLDER) >= 1
    assert extract_proxy_credentials("http://host:8080") == []


def test_refresh_drops_previous_secrets() -> None:
    redactor = LogRedactor()
    redactor.refresh(["first-secret-111"])
    assert "first-secret-111" not in redactor.redact("first-secret-111")
    redactor.refresh(["second-secret-222"])
    assert redactor.redact("first-secret-111") == "first-secret-111"
    assert redactor.redact("second-secret-222") == REDACTED_PLACEHOLDER


def test_redact_obj_handles_nested_structures() -> None:
    redactor = LogRedactor()
    redactor.refresh(["nested-secret-999"])
    payload = {
        "cmd": "curl -H 'x: nested-secret-999'",
        "env": {"TOKEN": "nested-secret-999", "MODE": "ro"},
        "list": ["nested-secret-999", 42, None],
        "flag": True,
    }
    redacted = redactor.redact_obj(payload)
    assert redacted["cmd"] == f"curl -H 'x: {REDACTED_PLACEHOLDER}'"
    assert redacted["env"] == {"TOKEN": REDACTED_PLACEHOLDER, "MODE": "ro"}
    assert redacted["list"] == [REDACTED_PLACEHOLDER, 42, None]
    assert redacted["flag"] is True


def test_redaction_filter_scrubs_log_records() -> None:
    redactor = LogRedactor()
    redactor.refresh(["filter-secret-777"])
    record = logging.LogRecord(
        name="app.test",
        level=logging.INFO,
        pathname=__file__,
        lineno=1,
        msg="leaking %s here",
        args=("filter-secret-777",),
        exc_info=None,
    )
    assert RedactionFilter(redactor).filter(record) is True
    assert record.getMessage() == f"leaking {REDACTED_PLACEHOLDER} here"


def test_mask_helpers() -> None:
    assert mask_secret("sk-live-abcdef123456").startswith(REDACTED_PLACEHOLDER)
    assert mask_secret("sk-live-abcdef123456").endswith("3456")
    assert mask_secret("short") == REDACTED_PLACEHOLDER
    assert mask_secret("") == ""
    assert is_redacted(mask_secret("sk-live-abcdef123456")) is True
    assert is_redacted("sk-live-abcdef123456") is False
    assert mask_proxy_url("http://u:p4ss@host:8080/x") == (
        f"http://{REDACTED_PLACEHOLDER}@host:8080/x"
    )
    assert mask_proxy_url("http://host:8080") == "http://host:8080"


def test_config_manager_syncs_secrets_into_redactor(
    config_manager: ConfigManager, settings
) -> None:
    config_manager.save_llm_profiles(
        [
            LLMProfile(
                name="prod",
                api_key="sk-real-key-0987654321",
                http_proxy="http://puser:ppass123@10.0.0.1:3128",
            )
        ]
    )
    redactor = config_manager.redactor
    assert "sk-real-key-0987654321" in redactor.secrets
    assert "ppass123" in redactor.secrets
    log_line = "auth with sk-real-key-0987654321 via http://puser:ppass123@10.0.0.1:3128"
    scrubbed = redactor.redact(log_line)
    assert "sk-real-key-0987654321" not in scrubbed
    assert "ppass123" not in scrubbed
    assert Path(settings.config_store_dir / "llm_profiles.json").exists()
