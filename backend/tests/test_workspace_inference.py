import json

import pytest
from test_ai_workspace import CONSULTANT, create, send

from app.services import workspace_inference as inference
from app.services.llm_client import LLMError, retry_delay


async def test_retry_only_model(client, workspace_model, monkeypatch):
    sleeps = []

    async def sleep(delay):
        sleeps.append(delay)

    monkeypatch.setattr(inference.asyncio, "sleep", sleep)
    workspace_model.steps = [
        {"action": "write_document", "title": "报告", "content": "草稿"},
        LLMError("http_429", "private", retry_after=2),
        LLMError("llm_timeout", "private"),
    ]
    path = await create(client)
    await send(client, path)
    data = (await client.get(path, headers=CONSULTANT)).json()
    assert data["runs"][0]["status"] == "completed"
    assert data["runs"][0]["usage"]["retries"] == 2
    assert len(data["artifacts"]) == 1 and "private" not in json.dumps(data)
    assert sleeps[0] == 2 and 0.8 <= sleeps[1] <= 1.2


@pytest.mark.parametrize(
    "error",
    [
        LLMError("llm_authentication_error", "secret"),
        LLMError("http_402", "secret"),
        LLMError("http_429", "secret", retry_after=300),
    ],
)
async def test_permanent_or_long_wait_fails_closed(client, workspace_model, error):
    path = await create(client)
    workspace_model.steps = [error]
    await send(client, path)
    assert len(workspace_model.prompts) == 1
    assert (await client.get(path, headers=CONSULTANT)).json()["runs"][0]["status"] == "failed"


async def test_repair_and_loop_pause(client, workspace_model):
    path = await create(client)
    workspace_model.steps = [{}, *([{"action": "read_document", "id": "absent"}] * 3)]
    await send(client, path)
    data = (await client.get(path, headers=CONSULTANT)).json()
    assert data["runs"][0]["waiting_reason"] == "tool_loop"
    assert len(data["actions"]) == 2 and len(workspace_model.prompts) == 4
    assert retry_delay("3") == 3 and retry_delay("unparseable") is None


async def test_repeated_write_does_not_create_two_artifacts(client, workspace_model):
    path = await create(client)
    draft = {"action": "write_document", "title": "报告", "content": "相同内容"}
    workspace_model.steps = [draft, draft]
    await send(client, path)
    data = (await client.get(path, headers=CONSULTANT)).json()
    assert len(data["artifacts"]) == 1
    assert data["runs"][0]["waiting_reason"] == "tool_loop"


async def test_rate_limit_wait_rechecks_stop_before_provider_call(
    client, workspace_model, monkeypatch
):
    import uuid

    # Send stop during the retry delay, before the second call.
    path = await create(client)
    task_id = uuid.uuid4()

    async def interrupt(delay):
        response = await client.post(f"{path}/runs/{task_id}/stop", headers=CONSULTANT)
        assert response.status_code == 200

    monkeypatch.setattr(inference.asyncio, "sleep", interrupt)
    workspace_model.steps = [LLMError("http_429", "temporary", retry_after=1)]
    await send(client, path, request_id=task_id)
    data = (await client.get(path, headers=CONSULTANT)).json()
    assert len(workspace_model.prompts) == 1 and data["runs"][0]["status"] == "stopped"


def test_circuit_and_estimated_cost_are_per_route(monkeypatch):
    from types import SimpleNamespace

    from app.services.llm_client import LLMUsage

    client = SimpleNamespace(
        provider="synthetic",
        model="test",
        _base="local",
        last_usage=LLMUsage(prompt_tokens=1000, completion_tokens=500),
    )
    monkeypatch.setattr(inference, "_failures", inference.OrderedDict())
    monkeypatch.setattr(
        inference,
        "get_settings",
        lambda: SimpleNamespace(workspace_prices={"synthetic/test": (2, 4)}),
    )
    assert inference.metrics(client, 1, False)["cost_cny"] == 0.004
    for _ in range(6):
        inference.circuit(client, failed=True)
    assert inference.circuit(client)
    client.model = "other"
    assert not inference.circuit(client)
    assert "cost_cny" not in inference.metrics(client, 1, False)


@pytest.mark.parametrize("selected", ["system_default", "custom"])
async def test_only_default_uses_configured_fallback(client, monkeypatch, selected):
    import uuid

    from test_ai_workspace import Model

    from app.services import ai_workspace as service

    primary = Model(*[LLMError("http_503", "temporary", retry_after=0) for _ in range(2)])
    backup = Model()

    async def resolve(session, *, model_ref):
        return backup if model_ref == "backup" else primary

    monkeypatch.setattr(service, "resolve_generation_llm_client", resolve)
    monkeypatch.setattr(service.get_settings(), "workspace_fallback_model_ref", "backup")
    path = await create(client)
    response = await client.post(
        path + "/messages",
        headers=CONSULTANT,
        json={"request_id": str(uuid.uuid4()), "content": "分析项目进展", "model_ref": selected},
    )
    assert response.status_code == 202
    detail = (await client.get(path, headers=CONSULTANT)).json()
    assert detail["runs"][0]["status"] == "completed", detail
    assert len(backup.prompts) == int(selected == "system_default")
    assert len(primary.prompts) + len(backup.prompts) == 3
