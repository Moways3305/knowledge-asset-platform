"""Integration regressions for filtered lists, durable task outcomes and bounded reads."""

import uuid
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import event, func, select
from test_job_execution_postgres import job_db as job_db
from test_project_ingest_approval import (
    REVIEWS,
    _ApprovalWeKnora,
    _hdr,
    _submit,
    get_weknora_client,
    patch_default_model,
)
from test_workspace_runtime_postgres import tools as tools

from app.db.session import get_db
from app.db.utils import utc_now
from app.main import app
from app.models.ai_workspace import (
    WorkspaceArtifact,
    WorkspaceMessage,
    WorkspaceRun,
    WorkspaceSchedule,
    WorkspaceSession,
)
from app.models.audit import AuditEvent
from app.models.ingest import IngestTask
from app.models.knowledge import KnowledgeAsset, KnowledgeAssetVersion
from app.models.notification import BusinessNotification
from app.models.review import ReviewTask
from app.schemas.notification_inbox import InboxFilter
from app.seed.dev_seed import KA_COMPANY_L2, KA_PROJECT_ALPHA, PROJECT_ALPHA, USER_BOSS
from app.seed.dev_seed import USER_CONSULTANT as uid
from app.seed.dev_seed import USER_PROJECT_MANAGER as pm
from app.services import ai_workspace as ai
from app.services import directories, notification_inbox, workbench, workspace_schedules
from app.services.maintenance_access import actor_context


@pytest.fixture
async def pg_client(client, job_db):
    maker, _ = job_db

    async def get_session():
        async with maker() as s:
            yield s

    app.dependency_overrides[get_db] = get_session
    yield client


async def test_upload_history_filters_before_pagination(job_db, pg_client):
    maker, _ = job_db
    now = utc_now()
    async with maker() as s:
        tasks = [
            IngestTask(
                source="path_b_upload",
                source_file_name=f"upload{i}.txt",
                source_file_ref="synthetic",
                status="failed" if i == 500 else "completed",
                created_by=uid,
                created_at=now - timedelta(minutes=i),
            )
            for i in range(501)
        ]
        s.add_all(tasks)
        await s.commit()
    url = "/api/v1/ingest/my-uploads"
    results = []
    for params in ({}, {"final_status": "failed"}, {"task_id": str(tasks[-1].id)}):
        reply = await pg_client.get(url, params=params, headers=_hdr(uid))
        assert reply.status_code == 200
        results.append(reply.json()["total"])
    assert results == [501, 1, 1]
    last = (
        await pg_client.get(url, params={"page": 11, "page_size": 50}, headers=_hdr(uid))
    ).json()
    assert last["total"] == 501
    assert [t["task_id"] for t in last["items"]] == [str(tasks[-1].id)]
    async with maker() as s:
        oldest = await s.get(IngestTask, tasks[-1].id)
        oldest.duplicate_decision = "independent"
        await s.commit()
    by_decision = (
        await pg_client.get(url, params={"duplicate_result": "independent"}, headers=_hdr(uid))
    ).json()
    assert by_decision["total"] == 1 and by_decision["items"][0]["task_id"] == str(tasks[-1].id)


async def test_recent_completed_is_ordered_before_paging(job_db, monkeypatch):
    class Midday(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2026, 10, 1, 4, 0, 0, tzinfo=timezone.utc).astimezone(tz)

    monkeypatch.setattr(workbench, "datetime", Midday)
    maker, storage = job_db
    async with maker() as s:
        caller = await actor_context(s, uid, "consultant")
        now = Midday.now(timezone.utc)
        tasks = [
            IngestTask(
                id=uuid.UUID(int=4000 + i),
                source="path_b_upload",
                source_file_name=f"doc{i}.txt",
                source_file_ref="synthetic",
                status="completed",
                created_by=uid,
                created_at=now - timedelta(seconds=120),
                updated_at=now - timedelta(seconds=i),
            )
            for i in range(100)
        ]
        s.add_all(tasks)
        await s.commit()
        page = await workbench.build_task_center(s, caller, storage=storage)
        names = [item.object_name for item in page.recent_completed]
        assert page.group_totals["recent_completed"] == page.summary.completed_today == 100
        assert names == [f"doc{i}.txt" for i in range(20)]
        later = await workbench.build_task_center(s, caller, offset=80, storage=storage)
        assert [t.object_name for t in later.recent_completed] == [
            f"doc{i}.txt" for i in range(80, 100)
        ]


async def test_completion_order_includes_long_running_operations(job_db):
    from app.models.indexing_job import IndexingOperationJob
    from app.seed.dev_seed import USER_ADMIN_ONLY

    maker, storage = job_db
    async with maker() as s:
        caller = await actor_context(s, USER_ADMIN_ONLY, "admin")
        now = utc_now()
        jobs = [
            IndexingOperationJob(
                operation_type="retry_index",
                requested_at=now - timedelta(days=i + 1),
                finished_at=now - timedelta(days=1) if i < 25 else now,
                status="completed",
            )
            for i in range(26)
        ]
        s.add_all(jobs)
        await s.commit()
        page = await workbench.build_task_center(s, caller, storage=storage)
        assert jobs[-1].id in {row.resource_id for row in page.recent_completed}


async def test_child_directory(pg_client, job_db):
    maker, _ = job_db
    parent = "company.methodology"
    body = {"scope": "company", "parent_key": parent, "display_name": "合成审查目录"}
    reply = await pg_client.post(
        "/api/v1/knowledge/directories", headers=_hdr(USER_BOSS), json=body
    )
    assert reply.status_code == 201
    child = reply.json()["directory_key"]
    async with maker() as s:
        asset = await s.get(KnowledgeAsset, KA_COMPANY_L2)
        version = await s.get(KnowledgeAssetVersion, asset.current_version_id)
        version.directory_key = child
        await s.commit()
    async with maker() as s:
        version = await s.get(KnowledgeAssetVersion, version.id)
        version.index_status = "indexed"
        version.weknora_doc_id = "child-doc"
        await s.commit()
        for include in (False, True):
            ids = await directories.directory_document_ids(
                s,
                directory_key=parent,
                scope="company",
                project_id=None,
                include_descendants=include,
            )
            assert ("child-doc" in ids) is include
    hits = []
    for key, flag in [(child, False), (parent, False), (parent, True)]:
        reply = await pg_client.get(
            "/api/v1/knowledge",
            params={"scope": "company", "directory_key": key, "include_descendants": flag},
            headers=_hdr(USER_BOSS),
        )
        assert reply.status_code == 200
        hits.append(any(str(KA_COMPANY_L2) in str(it) for it in reply.json()["items"]))
    assert hits == [True, False, True]


@pytest.mark.parametrize("changed_version", [False, True])
async def test_reject_failed_index(pg_client, job_db, monkeypatch, changed_version):
    maker, _ = job_db
    monkeypatch.setattr("app.services.ingest.weknora_enabled", lambda: True)
    patch_default_model(monkeypatch)
    app.dependency_overrides[get_weknora_client] = lambda: _ApprovalWeKnora(fail=True)
    tid, rid = await _submit(pg_client)
    failed = await pg_client.post(f"{REVIEWS}/{rid}/approve", headers=_hdr(pm), json={})
    assert failed.json()["status"] == "approval_failed"
    if changed_version:
        async with maker() as s:
            task = await s.get(IngestTask, uuid.UUID(tid))
            task.result_version_id = None
            await s.commit()
    result = await pg_client.post(
        f"{REVIEWS}/{rid}/reject", headers=_hdr(pm), json={"review_comment": "重新上传"}
    )
    if changed_version:
        assert result.status_code == 409
        async with maker() as s:
            review = await s.get(ReviewTask, uuid.UUID(rid))
            asset = await s.get(KnowledgeAsset, review.target_asset_id)
            assert review.status == "approval_failed"
            assert asset.asset_status == "processing" and asset.deleted_at is None
        return
    assert result.json()["status"] == "rejected"
    async with maker() as s:
        caller = await actor_context(s, uid, "consultant")
        overview = await workbench.get_overview(s, caller)
        task = await s.get(IngestTask, uuid.UUID(tid))
        asset_id = uuid.UUID(failed.json()["target_asset_id"])
        asset = await s.get(KnowledgeAsset, asset_id)
        assert asset.asset_status == "deleted" and asset.deleted_by == pm
        assert task.status == "rejected"
        assert task.result_asset_id is None and task.result_version_id is None
        assert any(
            t.resource_id == task.id and t.status == "rejected"
            for t in overview.task_center.my_tasks
        )
        assert any(x.key == "ingest_rejected" and x.count for x in overview.todos.items)

    deleted = await pg_client.delete(f"/api/v1/ingest/{tid}", headers=_hdr(uid))
    assert deleted.status_code == 200, deleted.text
    assert result.json()["target_asset_id"] is None
    async with maker() as s:
        assert await s.get(IngestTask, uuid.UUID(tid)) is None
        assert await s.get(ReviewTask, uuid.UUID(rid)) is None
        rejection = await s.scalar(
            select(AuditEvent).where(
                AuditEvent.target_id == uuid.UUID(rid),
                AuditEvent.action == "review.rejected",
            )
        )
        assert rejection.before_snapshot["target_asset_id"] == str(asset_id)
        assert (await s.get(KnowledgeAsset, asset_id)).asset_status == "deleted"


async def test_schedule_delete(job_db, tools):
    maker, _ = job_db
    async with maker() as s:
        caller = await actor_context(s, uid, "consultant")
        job = WorkspaceSchedule(
            id=uuid.uuid4(),
            user_id=uid,
            role="consultant",
            model_ref="system_default",
            instruction="synthetic",
            next_at=utc_now() - timedelta(minutes=1),
            interval_days=1,
        )
        s.add(job)
        await s.commit()
    await workspace_schedules.enqueue_due(maker)
    await ai.recover(maker)
    async with maker() as s:
        sid = (await s.get(WorkspaceSchedule, job.id)).last_session_id
        await ai.delete_session(s, caller, sid)
    async with maker() as s:
        row = (await workspace_schedules.listing(s, caller))[0]
        assert row.next_at and row.interval_days == 1
        assert (await s.get(WorkspaceSchedule, job.id)).last_session_id is None
        assert not row.last_session_id
        stored = await s.get(WorkspaceSchedule, job.id)
        stored.last_session_id = sid
        await s.commit()
        assert (await workspace_schedules.listing(s, caller))[0].last_session_id is None


async def test_project_unclassified(job_db, pg_client):
    maker, _ = job_db
    key = "project.unclassified"
    async with maker() as s:
        asset = await s.get(KnowledgeAsset, KA_PROJECT_ALPHA)
        version = await s.get(KnowledgeAssetVersion, asset.current_version_id)
        version.directory_key = None
        version.weknora_kb_id = "synthetic-kb"
        version.weknora_doc_id = "synthetic-doc"
        version.index_status = "indexed"
        version.version_status = "active"
        await s.commit()
    reply = await pg_client.get(
        "/api/v1/knowledge",
        params={"scope": "project", "directory_key": key, "project_id": str(PROJECT_ALPHA)},
        headers=_hdr(uid),
    )
    assert reply.status_code == 200 and any(
        str(KA_PROJECT_ALPHA) in str(it) for it in reply.json()["items"]
    )
    async with maker() as s:
        ids = await directories.directory_document_ids(
            s, directory_key=key, scope="project", project_id=PROJECT_ALPHA
        )
        assert "synthetic-doc" in ids


async def test_inbox_query_count(job_db):
    maker, storage = job_db
    engine = maker.kw["bind"].sync_engine
    counter = []

    def note_query(conn, cursor, statement, parameters, context, executemany):
        if statement.lstrip().upper().startswith("SELECT"):
            counter.append(1)

    event.listen(engine, "before_cursor_execute", note_query)
    try:
        async with maker() as s:
            caller = await actor_context(s, uid, "consultant")
            prev = 0
            for n in (1, 100):
                s.add_all(
                    [
                        BusinessNotification(
                            recipient_user_id=uid,
                            event_type="knowledge.resolved",
                            category="knowledge",
                            title="合成通知",
                            summary="完成",
                            target_kind="knowledge_asset",
                            target_id=KA_PROJECT_ALPHA,
                            dedup_key=f"resolved-{i}",
                        )
                        for i in range(prev, n)
                    ]
                )
                await s.commit()
                prev = n
                counter.clear()
                async with maker() as q:
                    res = await notification_inbox.inbox(
                        q, caller, InboxFilter(), 1, 20, storage=storage
                    )
                assert len(res.items) == 1 and res.items[0].event_count == n
    finally:
        event.remove(engine, "before_cursor_execute", note_query)
    assert len(counter) < 12, "Same target should be queried once per batch"


async def test_notifications_exclusions_and_snapshot(job_db):
    from app.schemas.notification_inbox import InboxAction

    maker, storage = job_db
    async with maker() as s:
        caller = await actor_context(s, uid, "consultant")

        async def notify(n):
            task = IngestTask(
                source="path_b_upload",
                source_file_name=f"{n}.txt",
                source_file_ref="synthetic",
                created_by=uid,
                status="failed",
            )
            s.add(task)
            await s.flush()
            s.add(
                BusinessNotification(
                    recipient_user_id=uid,
                    event_type="ingest.failed",
                    category="ingest",
                    title="入库",
                    summary="未完成",
                    target_kind="ingest_task",
                    target_id=task.id,
                    dedup_key=str(n),
                )
            )

        for n in range(25):
            await notify(n)
        await s.commit()
        first = await notification_inbox.inbox(s, caller, InboxFilter(), 1, 20, storage)
        second = await notification_inbox.inbox(s, caller, InboxFilter(), 2, 20, storage)
        assert second.total == first.total == 25
        assert len(second.items) == 5
        assert len({item.id for item in first.items + second.items}) == 25
        excluded = first.items[0].id
        await notify(25)
        await s.commit()
        result = await notification_inbox.act(
            s,
            caller,
            InboxAction(
                action="read",
                snapshot_at=first.snapshot_at,
                all_matching=True,
                excluded_group_ids=[excluded],
            ),
            "test",
        )
        assert result["affected_count"] == 24
        counts = await notification_inbox.inbox(
            s, caller, InboxFilter(), 1, 20, storage, summary_only=True
        )
        assert counts.unread_count == 2 and counts.items == []
        rest = await notification_inbox.inbox(s, caller, InboxFilter(view="unread"), 1, 20, storage)
        assert len(rest.items) == 2 and excluded in {g.id for g in rest.items}


async def test_workspace_poll_is_incremental_and_rechecks_old_turns(job_db, monkeypatch):
    maker, _ = job_db
    async with maker() as s:
        caller = await actor_context(s, uid, "consultant")
        chat = WorkspaceSession(id=uuid.uuid4(), user_id=uid, role="consultant")
        s.add(chat)
        await s.flush()
        runs = []
        for _ in range(100):
            run = WorkspaceRun(
                id=uuid.uuid4(),
                session_id=chat.id,
                model_ref="system_default",
                instruction="示例",
                status="completed",
            )
            s.add(run)
            await s.flush()
            runs.append(run)
            for role, content in (
                ("user", "整理本周进展"),
                ("assistant", "根据现有材料汇总如下" * 200),
            ):
                s.add(
                    WorkspaceMessage(session_id=chat.id, run_id=run.id, role=role, content=content)
                )
        doc = WorkspaceArtifact(
            id=uuid.uuid4(), run_id=runs[-3].id, session_id=chat.id, title="方案", content="第一稿"
        )
        s.add(doc)
        await s.commit()

    async def poll(last=None, older=False):
        async with maker() as db:
            return await ai.detail(
                db,
                caller,
                chat.id,
                turns=20,
                first_run=last.run_ids[0] if last else None,
                known=".".join(last.revisions) if last else "",
                older=older,
            )

    first = await poll()
    assert first.window.has_older and len(first.messages) == 40 and len(first.runs) == 20
    previous = await poll(first.window, True)
    assert len(previous.messages) == 40 and len(previous.window.run_ids) == 40
    assert previous.window.run_ids == [r.id for r in runs[-40:]]
    unchanged = await poll(previous.window)
    assert not unchanged.messages and not unchanged.runs and not unchanged.artifacts
    assert len(unchanged.model_dump_json().encode()) < 4000
    async with maker() as s:
        d = await s.get(WorkspaceArtifact, doc.id)
        d.revision += 1
        d.content = "第二稿"
        await s.commit()
    edit = await poll(unchanged.window)
    assert len(edit.runs) == 1 and edit.artifacts[0].content == "第二稿"

    async def permission_changed(session, caller, run, memo):
        return run.id != doc.run_id

    monkeypatch.setattr(ai, "run_visible", permission_changed)
    revoked = await poll(edit.window)
    assert [r.id for r in revoked.runs] == [doc.run_id]
    assert not revoked.artifacts and "权限" in revoked.messages[-1].content


async def test_scheduled_dispatch_is_bounded_and_duplicate_safe(job_db, monkeypatch, tools):
    from types import SimpleNamespace

    from app.worker.tasks import ai_workspace as worker

    maker, _ = job_db
    async with maker() as s:
        s.add_all(
            [
                WorkspaceSchedule(
                    id=uuid.uuid4(),
                    user_id=uid,
                    role="consultant",
                    model_ref="system_default",
                    instruction="synthetic",
                    next_at=utc_now() - timedelta(minutes=1),
                    interval_days=1,
                )
                for _ in range(10)
            ]
        )
        await s.commit()
    dispatched = []

    async def publish(run_id):
        dispatched.append(run_id)

    monkeypatch.setattr(
        worker, "get_settings", lambda: SimpleNamespace(celery_task_always_eager=False)
    )

    async def interrupted(run_id):
        if dispatched:
            raise ConnectionError("broker unavailable")
        await publish(run_id)

    monkeypatch.setattr(worker, "dispatch_run", interrupted)
    with pytest.raises(ConnectionError):
        await worker.recover_and_schedule(maker)
    assert len(dispatched) == 1
    monkeypatch.setattr(worker, "dispatch_run", publish)
    await worker.recover_and_schedule(maker)
    await worker.recover_and_schedule(maker)
    assert len(dispatched) == len(set(dispatched)) == 10
    async with maker() as s:
        assert (
            await s.scalar(
                select(func.count())
                .select_from(WorkspaceRun)
                .where(WorkspaceRun.status == "queued")
            )
            == 10
        )
        missing = await s.get(WorkspaceRun, dispatched[0])
        missing.next_wake_at = utc_now() - timedelta(minutes=1)
        await s.commit()
    await worker.recover_and_schedule(maker)
    assert dispatched[-1] == dispatched[0] and len(dispatched) == 11
