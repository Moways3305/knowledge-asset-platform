"""Independent transactions at the durable boundaries of project approval."""

import asyncio
import uuid
from datetime import timedelta

import pytest
from conftest import patch_default_model
from fastapi import HTTPException
from sqlalchemy import func, select, update
from test_job_execution_postgres import job_db as job_db
from test_project_ingest_approval import REVIEWS, _ApprovalWeKnora, _hdr, _submit

from app.db.session import get_db
from app.db.utils import utc_now
from app.main import app
from app.models.audit import AuditEvent
from app.models.ingest import IngestTask, UploadSession, UploadSessionItem
from app.models.knowledge import KnowledgeAsset, KnowledgeAssetVersion
from app.models.review import ReviewTask
from app.seed.dev_seed import USER_CONSULTANT, USER_PROJECT_MANAGER
from app.services import ingest, ingest_indexing, project_approval_recovery
from app.services import review_decision_workflow as decisions
from app.services import upload_session_recovery as uploads
from app.services.job_execution import exclusive_execution
from app.services.maintenance_access import actor_context
from app.services.project_approval_recovery import recover_interrupted_approvals
from app.services.weknora_client import get_weknora_client


@pytest.fixture
async def submission(client, job_db):
    maker, _ = job_db

    async def get_session():
        async with maker() as session:
            yield session

    app.dependency_overrides[get_db] = get_session
    tid, rid = await _submit(client)
    return uuid.UUID(tid), uuid.UUID(rid)


async def approve(maker, client, rid, provider):
    async with maker() as session:
        manager = await actor_context(session, USER_PROJECT_MANAGER, "consultant")
        return await decisions.approve(
            session, manager, rid, "确认", "approve", storage=client._kap_storage, weknora=provider
        )


@pytest.mark.parametrize("stage", ["before_asset", "before_index", "after_index"])
async def test_interrupted_approval_reuses_materialized_work(
    client, job_db, submission, monkeypatch, stage
):
    maker, _ = job_db
    tid, rid = submission
    provider = _ApprovalWeKnora(fail=False)
    monkeypatch.setattr(ingest, "weknora_enabled", lambda: True)
    patch_default_model(monkeypatch)
    app.dependency_overrides[get_weknora_client] = lambda: provider
    index = ingest_indexing.index_confirmed_asset

    async def interrupt(*args, **kwargs):
        if stage == "after_index":
            await index(*args, **kwargs)
        raise asyncio.CancelledError()

    with monkeypatch.context() as patch:
        if stage == "before_asset":
            patch.setattr(ingest, "_approve_project_ingest_review", interrupt)
        else:
            patch.setattr(ingest_indexing, "index_confirmed_asset", interrupt)
        with pytest.raises(asyncio.CancelledError):
            await approve(maker, client, rid, provider)

    async with maker() as session:
        review = await session.get(ReviewTask, rid)
        assert review.status == "approval_failed"
        task = await session.get(IngestTask, tid)
        assert task.status == "waiting_review"
        original_asset, original_version = task.result_asset_id, task.result_version_id
        if stage != "before_asset":
            assert (await session.get(KnowledgeAsset, original_asset)).asset_status == "processing"
    headers = _hdr(USER_PROJECT_MANAGER)
    detail = await client.get(f"{REVIEWS}/{rid}", headers=headers)
    assert detail.json()["can_decide"]
    retry = await client.post(f"{REVIEWS}/{rid}/approve", headers=headers, json={})
    assert retry.json()["status"] == "approved", retry.text
    assert provider.upload_count == 1
    async with maker() as session:
        task = await session.get(IngestTask, tid)
        assert task.status == "completed"
        if original_asset:
            assert (task.result_asset_id, task.result_version_id) == (
                original_asset,
                original_version,
            )
        assert (
            await session.scalar(
                select(func.count())
                .select_from(KnowledgeAssetVersion)
                .where(KnowledgeAssetVersion.asset_id == task.result_asset_id)
            )
            == 1
        )
        assert (
            await session.scalar(
                select(func.count())
                .select_from(AuditEvent)
                .where(AuditEvent.target_id == rid, AuditEvent.action == "review.approved")
            )
            == 1
        )
    assert maker.kw["bind"].pool.checkedout() == 0


@pytest.mark.parametrize("action", ["scan", "approve", "reject"])
async def test_abandoned_claim_can_be_recovered_without_worker_cleanup(
    client, job_db, submission, action
):
    maker, _ = job_db
    tid, rid = submission
    async with maker() as session:
        review = await session.get(ReviewTask, rid)
        review.status = "approving"
        review.updated_at = utc_now() - timedelta(days=7)
        await session.commit()
    headers = _hdr(USER_PROJECT_MANAGER)
    if action == "scan":
        async with maker() as session:
            assert await recover_interrupted_approvals(session) == 1
            assert await recover_interrupted_approvals(session) == 0
        detail = (await client.get(f"{REVIEWS}/{rid}", headers=headers)).json()
        assert detail["status"] == "approval_failed" and detail["can_decide"]
        action = "approve"
    response = await client.post(
        f"{REVIEWS}/{rid}/{action}", headers=headers, json={"review_comment": "复核"}
    )
    assert response.status_code == 200, response.text
    assert response.json()["status"] == ("approved" if action == "approve" else "rejected")
    async with maker() as session:
        assert (await session.get(IngestTask, tid)).status == (
            "completed" if action == "approve" else "rejected"
        )


async def test_slow_live_approval_cannot_be_taken_over(client, job_db, submission, monkeypatch):
    maker, _ = job_db
    _, rid = submission
    monkeypatch.setattr(ingest, "weknora_enabled", lambda: True)

    async def slow_index(*args, **kwargs):
        monkeypatch.setattr(
            project_approval_recovery, "utc_now", lambda: utc_now() + timedelta(days=7)
        )
        async with maker() as other:
            assert await recover_interrupted_approvals(other) == 0
        for action in ("approve", "reject"):
            competing = await client.post(
                f"{REVIEWS}/{rid}/{action}",
                headers=_hdr(USER_PROJECT_MANAGER),
                json={"review_comment": "并发决定"},
            )
            assert competing.status_code == 409
        return "indexed", "completed"

    monkeypatch.setattr(ingest_indexing, "index_confirmed_asset", slow_index)
    outcome = await approve(maker, client, rid, _ApprovalWeKnora(fail=False))
    assert outcome.status == "approved"


async def test_busy_owner_cannot_leave_a_fresh_approval_claim(client, job_db, submission):
    maker, _ = job_db
    _, rid = submission
    async with maker() as other:
        review = await other.get(ReviewTask, rid)
        review.status = "approval_failed"
        await other.commit()
        # The previous attempt just committed failure but has not released its lock.
        async with exclusive_execution(
            other, project_approval_recovery.APPROVAL_LOCK, rid
        ) as owned:
            assert owned
            with pytest.raises(HTTPException) as conflict:
                await approve(maker, client, rid, _ApprovalWeKnora(fail=False))
            assert conflict.value.status_code == 409
        await other.refresh(review)
        assert review.status == "approval_failed"
    assert (await approve(maker, client, rid, _ApprovalWeKnora(fail=False))).status == "approved"


@pytest.mark.parametrize("interrupt", [False, True])
async def test_old_index_result_cannot_finish_a_new_claim(
    client, job_db, submission, monkeypatch, interrupt
):
    maker, _ = job_db
    tid, rid = submission
    monkeypatch.setattr(ingest, "weknora_enabled", lambda: True)

    async def takeover(*args, **kwargs):
        # Simulate a lost ownership connection and a new approval of the same version.
        async with maker() as other:
            await other.execute(
                update(ReviewTask)
                .where(ReviewTask.id == rid)
                .values(updated_at=utc_now() + timedelta(minutes=10), review_comment="接续审批")
            )
            await other.commit()
        if interrupt:
            raise asyncio.CancelledError()
        return "indexed", "completed"

    monkeypatch.setattr(ingest_indexing, "index_confirmed_asset", takeover)
    with pytest.raises(asyncio.CancelledError if interrupt else HTTPException):
        await approve(maker, client, rid, _ApprovalWeKnora(fail=False))
    async with maker() as session:
        review = await session.get(ReviewTask, rid)
        assert (review.status, review.review_comment) == ("approving", "接续审批")
        assert (await session.get(IngestTask, tid)).status == "waiting_review"
        assert (
            await session.get(KnowledgeAsset, review.target_asset_id)
        ).asset_status == "processing"


@pytest.mark.parametrize("first", ["reject", "cancel"])
async def test_reject_and_cancel_serialize_on_source(
    job_db, client, submission, monkeypatch, first
):
    maker, _ = job_db
    tid, rid = submission
    async with maker() as session:
        manager = await actor_context(session, USER_PROJECT_MANAGER, "consultant")
        owner = await actor_context(session, USER_CONSULTANT, "consultant")
        batch = UploadSession(
            created_by=USER_CONSULTANT, total_files=1, total_batches=1, upload_completed=True
        )
        session.add(batch)
        await session.flush()
        session.add(
            UploadSessionItem(
                session_id=batch.id,
                ingest_task_id=tid,
                ordinal=0,
                batch_index=0,
                file_name="approval.txt",
                file_size=6,
                status="completed",
            )
        )
        await session.commit()

    locked, release = asyncio.Event(), asyncio.Event()
    module, name = (
        (decisions, "_load_task") if first == "reject" else (uploads, "mark_stopped_task_cancelled")
    )
    original = getattr(module, name)

    async def pause(*args, **kwargs):
        result = await original(*args, **kwargs)
        locked.set()
        await release.wait()
        return result

    monkeypatch.setattr(module, name, pause)

    async def decide(action):
        async with maker() as session:
            if action == "reject":
                return await decisions.reject(session, manager, rid, "退回", "reject")
            return await uploads.cancel_session(
                session, owner, batch.id, storage=client._kap_storage, trace_id="cancel"
            )

    leader = asyncio.create_task(decide(first))
    await asyncio.wait_for(locked.wait(), 5)
    follower = asyncio.create_task(decide("reject" if first == "cancel" else "cancel"))
    try:
        done, _ = await asyncio.wait({follower}, timeout=0.1)
        assert not done
    finally:
        release.set()
    winner, other = await asyncio.wait_for(
        asyncio.gather(leader, follower, return_exceptions=True), 8
    )
    expected = "rejected" if first == "reject" else "cancelled"
    if isinstance(winner, Exception):
        raise winner
    assert winner.status == expected
    if first == "cancel":
        assert isinstance(other, HTTPException) and other.status_code == 409
    else:
        assert other.status == "completed" and other.cancelled_files == 0
    async with maker() as session:
        assert (await session.get(IngestTask, tid)).status == expected
        assert (await session.get(ReviewTask, rid)).status == expected
