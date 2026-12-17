"""Bounded model-only attempts. Never put a business tool inside this boundary."""

import asyncio
import json
import math
import random
import time
from collections import OrderedDict

from app.core.config import get_settings
from app.services.llm_client import LLMError, safe_llm_diagnostic

MAX_ATTEMPTS = 3
MAX_DELAY = 10
TRANSIENT = {"timeout", "rate_limited", "connection_error", "server_error"}
# Per-process fail-fast protection. Durable task state is still owned by WorkspaceRun.
_failures: OrderedDict[tuple[str, str, str], tuple[int, float]] = OrderedDict()


def failure_key(client):
    return (
        getattr(client, "provider", ""),
        getattr(client, "model", ""),
        getattr(client, "_base", ""),
    )


def circuit(client, *, failed=None):
    key = failure_key(client)
    if not key[0]:
        return False
    now = time.monotonic()
    count, last = _failures.get(key, (0, 0))
    if failed is None:
        return count >= 6 and now - last < 30
    if not failed:
        _failures.pop(key, None)
    else:
        _failures[key] = (count + 1 if now - last < 30 else 1, now)
        _failures.move_to_end(key)
        if len(_failures) > 128:
            _failures.popitem(last=False)
    return False


def metrics(client, elapsed, is_retry):
    values = {"calls": 1, "retries": int(is_retry), "duration_ms": round(elapsed * 1000)}
    usage = getattr(client, "last_usage", None)
    if usage and usage.prompt_tokens is not None and usage.completion_tokens is not None:
        values.update(
            prompt_tokens=usage.prompt_tokens,
            completion_tokens=usage.completion_tokens,
            metered_calls=1,
        )
        prices = get_settings().workspace_prices.get(
            f"{getattr(client, 'provider', '')}/{getattr(client, 'model', '')}"
        )
        if prices and all(math.isfinite(x) and x >= 0 for x in prices):
            values.update(
                priced_calls=1,
                cost_cny=(usage.prompt_tokens * prices[0] + usage.completion_tokens * prices[1])
                / 1_000_000,
            )
    return values


def parse_decision(raw):
    if not isinstance(raw, str):
        raise LLMError("llm_bad_response", "模型输出格式无效")
    text = raw.strip()
    if text.startswith("```") and text.endswith("```"):
        text = text[3:-3].strip().removeprefix("json").strip()
    try:
        result = json.loads(text)
    except (ValueError, RecursionError):
        result = None
    if (
        not isinstance(result, dict)
        or not isinstance(result.get("action"), str)
        or (
            result["action"] == "answer"
            and (
                not isinstance(result.get("content"), str)
                or not result["content"].strip()
                or len(result["content"]) > 60000
            )
        )
    ):
        raise LLMError("llm_bad_response", "模型输出格式无效")
    return result


async def decide(client, messages, *, record, refresh, allow_fallback=False):
    """Recheck claim, input version, sources and credentials before every retry."""
    malformed = False
    fallback = False
    for index in range(MAX_ATTEMPTS):
        if circuit(client):
            if not allow_fallback or fallback:
                raise LLMError("model_unavailable", "模型暂时不可用")
            fallback = True
            client = await refresh(True)
            if client is None:
                return None
            if circuit(client):
                raise LLMError("model_unavailable", "模型暂时不可用")
        start = time.monotonic()
        try:
            raw = await asyncio.wait_for(
                client.chat_completion(
                    messages, json_object=True, temperature=0.3, max_tokens=8000, trace_id=None
                ),
                timeout=120,
            )
            result = parse_decision(raw)
        except (LLMError, asyncio.TimeoutError, TimeoutError) as exc:
            failure = exc if isinstance(exc, LLMError) else LLMError("llm_timeout", "请求超时")
        else:
            circuit(client, failed=False)
            if not await record(
                metrics(client, time.monotonic() - start, index > 0), None, fallback
            ):
                return None
            return result

        category = safe_llm_diagnostic(failure.code).category
        repair = category == "response_error" and not malformed
        temporary = category in TRANSIENT and (
            category != "server_error"
            or failure.code in {"server_error", "llm_server_error"}
            or failure.code.startswith("http_5")
        )
        if temporary:
            circuit(client, failed=True)
        delay = failure.retry_after
        if delay is None:
            delay = 0 if repair else min(MAX_DELAY, 0.5 * 2**index * random.uniform(0.8, 1.2))
        retry = (repair or temporary) and index + 1 < MAX_ATTEMPTS and 0 <= delay <= MAX_DELAY
        if not await record(
            metrics(client, time.monotonic() - start, index > 0), delay if retry else None, fallback
        ):
            return None
        if not retry:
            raise failure
        if repair:
            malformed = True
            messages = [
                *messages,
                {
                    "role": "user",
                    "content": "上次输出格式错误。请只返回一个带 action 的有效 JSON 对象，勿附加说明或代码围栏。",
                },
            ]
        if delay:
            await asyncio.sleep(delay)
        fallback = fallback or (allow_fallback and temporary and index + 2 == MAX_ATTEMPTS)
        client = await refresh(fallback)
        if client is None:
            return None
    raise AssertionError("attempt budget")
