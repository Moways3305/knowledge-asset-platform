import uuid
from datetime import timedelta

import pytest
from sqlalchemy import select
from test_ai_workspace import CONSULTANT, URL, create, send
from test_maintenance_agent import headers

from app.db.utils import utc_now
from app.models.ai_workspace import WorkspaceSchedule, WorkspaceSession
from app.seed.dev_seed import USER_BOSS
from app.services import ai_workspace as service
from app.services import workspace_planning, workspace_tools


def test_expanded_transcript_keeps_bounded_hints_and_invalidates_old_references():
    ids = [uuid.UUID(int=i) for i in range(1000)]
    state = {key: [key, True] for key in ids}
    hints, initial = service._transcript_delta(state, "")
    assert set(initial) == set(ids)
    known = ".".join(hints)
    assert len(known) < 5000
    assert service._transcript_delta(state, known)[1] == []
    state[ids[0]][1] = False
    _, changed = service._transcript_delta(state, known)
    assert ids[0] in changed and len(changed) < 10
    state[ids[-1]][1] = False
    assert ids[-1] in service._transcript_delta(state, known)[1]


def test_dependencies():
    with pytest.raises(ValueError):
        workspace_planning.validate_plan(
            [
                {"title": "a", "status": "pending", "depends_on": [2]},
                {"title": "b", "status": "pending", "depends_on": [1]},
            ]
        )
    with pytest.raises(ValueError):
        workspace_planning.validate_plan(
            [
                {"title": "a", "status": "pending"},
                {"title": "b", "status": "completed", "depends_on": [1]},
            ]
        )


async def test_review_and_revision_are_bounded(client, workspace_model):
    p = await create(client)
    workspace_model.steps = [
        {"action": "update_plan", "steps": [{"title": "核实资料", "status": "in_progress"}]},
        {"action": "load_skill", "skill": "compare_sources"},
        {"action": "answer", "content": "已完成"},
        {"action": "answer", "content": "证据不足"},
        {"action": "answer", "content": "仍需核实"},
    ]
    await send(client, p)
    data = (await client.get(p, headers=CONSULTANT)).json()
    assert "仍需核实" in data["messages"][-1]["content"]
    assert "阶段性结果" in data["messages"][-1]["content"]
    assert "证据不足" in str(workspace_model.prompts[-1])
    assert len(workspace_model.prompts) == 5 and data["runs"][0]["usage"]["calls"] == 5


async def test_read_only_fanout_and_independent_review(client, workspace_model, monkeypatch):
    p = await create(client)

    async def search(*args):
        return [
            {
                "title": "资料标题",
                "url": "/knowledge/example",
                "version_id": "v1",
                "summary": "资料摘要",
            }
        ]

    async def allowed(session, caller, refs):
        return True

    monkeypatch.setattr(workspace_tools, "search_context", search)
    monkeypatch.setattr(service.registry, "sources_available", allowed)
    workspace_model.steps = [
        {
            "action": "parallel_research",
            "tasks": [
                {"query": "查找甲", "role": "researcher"},
                {"query": "分析乙", "role": "analyst"},
            ],
        },
        {"action": "answer", "content": "甲方证据"},
        {"action": "answer", "content": "乙方分析"},
        {"action": "answer", "content": "两份资料"},
        {"action": "answer", "content": "PASS"},
    ]
    await send(client, p, context_key="company")
    data = (await client.get(p, headers=CONSULTANT)).json()
    assert data["runs"][0]["status"] == "completed", data
    assert len(data["actions"][0]["observation"]["reports"]) == 2
    assert "甲方证据" in str(workspace_model.prompts[-2])
    assert "乙方分析" in str(workspace_model.prompts[-2])
    assert data["runs"][0]["usage"]["calls"] == 5


async def test_due_schedule_enqueues_once_and_rejects_mutations(
    client, workspace_model, sessionmaker_fixture
):
    url = URL + "/schedules"
    command = {
        "request_id": str(uuid.uuid4()),
        "content": "巡检",
        "context_key": "company",
        "agent_key": "knowledge-maintenance",
        "model_ref": "system_default",
        "interval_days": 1,
        "next_at": (utc_now() + timedelta(days=1)).isoformat(),
    }
    job = await client.post(url, json=command, headers=CONSULTANT)
    assert job.status_code == 201, job.text
    assert (await client.post(url, json=command, headers=CONSULTANT)).json() == job.json()
    assert (await client.get(url, headers=headers(USER_BOSS))).json() == []
    item = url + "/" + job.json()["id"]
    assert (await client.delete(item, headers=headers(USER_BOSS))).status_code == 404
    async with sessionmaker_fixture() as db:
        row = await db.get(WorkspaceSchedule, uuid.UUID(command["request_id"]))
        row.next_at = utc_now() - timedelta(days=4)
        await db.commit()
    workspace_model.steps = [{"action": "start_maintenance_scan"}]
    from app.worker.tasks.ai_workspace import recover_and_schedule

    await recover_and_schedule(sessionmaker_fixture)
    await recover_and_schedule(sessionmaker_fixture)
    async with sessionmaker_fixture() as db:
        sessions = list(await db.scalars(select(WorkspaceSession)))
        assert len(sessions) == 1
        data = (
            await client.get(URL + "/sessions/" + str(sessions[0].id), headers=CONSULTANT)
        ).json()
        assert data["runs"][0]["status"] == "failed" and not data["actions"]
    assert (await client.delete(item, headers=CONSULTANT)).status_code == 204


async def test_api_transcript_window(client, workspace_model):
    path = await create(client)
    await send(client, path)
    res = await client.get(path, params={"turns": 20}, headers=CONSULTANT)
    assert res.status_code == 200
    state = res.json()
    assert len(state["messages"]) == 2
    window = state["window"]
    response = await client.get(
        path,
        params={
            "turns": 20,
            "known": ".".join(window["revisions"]),
            "first_run": window["run_ids"][0],
        },
        headers=CONSULTANT,
    )
    assert response.status_code == 200
    assert response.json()["messages"] == []
    assert (await client.get(path, headers=CONSULTANT)).json()["messages"] == state["messages"]
