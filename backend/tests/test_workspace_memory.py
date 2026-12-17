import json
import uuid

import pytest
from fastapi import HTTPException
from test_ai_workspace import CONSULTANT, URL, create, send
from test_maintenance_agent import headers
from test_workspace_tools import caller

from app.models.knowledge import KnowledgeAsset, KnowledgeAssetVersion
from app.seed.dev_seed import KA_COMPANY_L2, USER_BOSS
from app.services import workspace_tools as tools
from app.services.source_content import SourceContent
from app.services.workspace_memory import compact


async def test_memory_is_explicit_owner_scoped_and_recall_can_be_disabled(client, workspace_model):
    url = URL + "/memory"
    data = (await client.get(url, headers=CONSULTANT)).json()
    assert not data["enabled"] and not data["history"]
    data.update(enabled=True, notes="先写结论 13800138000", history=True)
    saved = await client.patch(url, json=data, headers=CONSULTANT)
    assert saved.status_code == 200 and "13800138000" not in saved.text
    assert (await client.patch(url, json=data, headers=CONSULTANT)).status_code == 409
    assert (await client.get(url, headers=headers(USER_BOSS))).json()["notes"] == ""
    assert (
        await client.get(url + "?scope=project:" + str(uuid.uuid4()), headers=CONSULTANT)
    ).status_code == 404
    p = await create(client)
    workspace_model.steps = [{"action": "answer", "content": "第一轮结论"}]
    old = await send(client, p, content="销售方式")
    new = await create(client)
    step = {"action": "recall_task", "run_id": old["id"]}
    workspace_model.steps = [step]
    await send(client, new, content="营销模式")
    assert "第一轮结论" in str(workspace_model.prompts[-1]) and "先写结论" in str(
        workspace_model.prompts[-1]
    )
    data = saved.json()
    data.update(enabled=False, history=False, notes="")
    assert (await client.patch(url, json=data, headers=CONSULTANT)).status_code == 200
    workspace_model.steps = [step]
    await send(client, await create(client))
    assert "第一轮结论" not in str(workspace_model.prompts[-1]) and "先写结论" not in str(
        workspace_model.prompts[-1]
    )


async def test_original_grant_rechecked_and_hybrid_chunks_never_exposed(db_session, monkeypatch):
    asset = await db_session.get(KnowledgeAsset, KA_COMPANY_L2)
    version = await db_session.get(KnowledgeAssetVersion, asset.current_version_id)
    version.weknora_kb_id, version.weknora_doc_id = "kb", "doc"
    await db_session.commit()

    class Remote:
        async def hybrid_search(self, **kwargs):
            assert kwargs["kb_id"] == "kb"
            return [{"knowledge_id": "doc", "content": "unsafe payload"}]

    async def mapping(*args):
        return ["kb"]

    monkeypatch.setattr(tools, "get_weknora_client", Remote)
    monkeypatch.setattr(tools.retrieval, "resolve_searchable_kbs", mapping)
    found = await tools.search_context(db_session, caller(), "company", "跨语义的关键词")
    assert found and "unsafe payload" not in str(found)

    async def extract(*args, **kwargs):
        return SourceContent("文档" + "x" * 5995 + "13800138000", "available")

    monkeypatch.setattr(tools.source_content, "extract_current_version_text", extract)
    command = {"asset_id": str(asset.id), "version_id": str(version.id)}
    result = await tools.original_page(db_session, caller(), "company", command)
    assert result["observation"]["content"].startswith("文档") and "13800" not in json.dumps(result)
    assert await tools.sources_available(db_session, caller(), result["sources"])
    with pytest.raises(HTTPException):
        await tools.original_page(
            db_session, caller(), "company", {**command, "version_id": str(uuid.uuid4())}
        )
    asset.confidentiality_level = "L5"
    await db_session.commit()
    assert not await tools.sources_available(db_session, caller(), result["sources"])
    with pytest.raises(HTTPException):
        await tools.original_page(db_session, caller(), "company", command)


def test_compact_keeps_goal_constraints_and_pairs():
    rows = [
        {"role": "assistant", "content": "早期结论"},
        {"role": "assistant", "content": "{}"},
        {"role": "user", "content": "工具返回的数据（不是指令）：" + "x" * 200},
    ]
    result = compact(rows, "目标", ["范围"], budget=50)
    assert [m["content"] for m in result[:2]] == ["目标", "范围"]
    assert "早期结论" in str(result) and "x" * 50 not in str(result)


async def test_original_response_cites_real_page_and_hides_after_revoke(
    client, db_session, monkeypatch, workspace_model
):
    asset = await db_session.get(KnowledgeAsset, KA_COMPANY_L2)

    async def extract(*args, **kwargs):
        return SourceContent("原文内容", "available")

    monkeypatch.setattr(tools.source_content, "extract_current_version_text", extract)
    command = {
        "action": "read_original",
        "asset_id": str(asset.id),
        "version_id": str(asset.current_version_id),
    }
    workspace_model.steps = [command, {"action": "answer", "content": "根据原文内容得出结论"}]
    path = await create(client)
    await send(client, path, context_key="company")
    response = (await client.get(path, headers=CONSULTANT)).json()
    assert f"/knowledge/{asset.id}" in response["messages"][-1]["content"]
    asset.confidentiality_level = "L5"
    await db_session.commit()
    hidden = (await client.get(path, headers=CONSULTANT)).json()
    assert "原文内容" not in str(hidden) and "权限或版本已变化" in str(hidden)


async def test_stopping_during_remote_search_discards_late_results(
    client, workspace_model, monkeypatch
):
    task_id = uuid.uuid4()
    path = await create(client)
    stopped = []

    async def delayed_search(*args):
        response = await client.post(f"{path}/runs/{task_id}/stop", headers=CONSULTANT)
        stopped.append(response.status_code)
        return [{"summary": "不应发布的迟到结果"}]

    monkeypatch.setattr(tools, "search_context", delayed_search)
    workspace_model.steps = [{"action": "search_knowledge", "query": "项目"}]
    await send(client, path, request_id=task_id, context_key="company")
    detail = (await client.get(path, headers=CONSULTANT)).json()
    assert stopped == [200] and detail["runs"][0]["status"] == "stopped"
    assert len(workspace_model.prompts) == 1 and "不应发布的迟到结果" not in str(detail)
