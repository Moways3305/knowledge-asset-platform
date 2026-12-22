"""Late upload polls and broker responses must respect a committed cancellation."""

import pytest
from test_job_execution_postgres import job_db as job_db

from app.models.ingest import IngestTask, UploadSession, UploadSessionItem
from app.seed.dev_seed import USER_CONSULTANT
from app.services import ingest_status, processing_timeout_recovery
from app.services import upload_session_recovery as uploads
from app.services.maintenance_access import actor_context


@pytest.fixture
async def upload(job_db):
    maker, storage = job_db
    async with maker() as session:
        caller = await actor_context(session, USER_CONSULTANT, "consultant")
        batch = UploadSession(
            created_by=caller.user_id, total_files=1, total_batches=1, upload_completed=True
        )
        task = IngestTask(
            source="path_b_upload",
            source_file_ref=storage.save(b"sample", original_name="test.txt"),
            source_file_name="test.txt",
            status="pending",
            processing_stage="upload_waiting",
            created_by=caller.user_id,
        )
        session.add_all([batch, task])
        await session.flush()
        item = UploadSessionItem(
            session_id=batch.id,
            ingest_task_id=task.id,
            ordinal=0,
            batch_index=0,
            file_name="test.txt",
            file_size=6,
        )
        session.add(item)
        await session.commit()
        return caller, batch.id, task.id, item.id


@pytest.mark.parametrize("boundary", ["read", "expiry", "publish", "publish_error", "retry_error"])
async def test_cancel_wins_over_stale_reader_and_broker(job_db, upload, monkeypatch, boundary):
    maker, storage = job_db
    caller, bid, tid, iid = upload
    cancellations = []

    async def cancel():
        async with maker() as session:
            result = await uploads.cancel_session(
                session, caller, bid, storage=storage, trace_id="cancel"
            )
            cancellations.append(result.status)

    load = uploads._load_owned_session
    first_read = True

    async def read(*args, **kwargs):
        nonlocal first_read
        value = await load(*args, **kwargs)
        if boundary == "read" and first_read:
            first_read = False
            await cancel()
        return value

    async def expiry(session, *args, **kwargs):
        await session.commit()
        await cancel()
        return 1

    async def publish(*args, **kwargs):
        await cancel()
        if boundary.endswith("error"):
            raise RuntimeError("broker unavailable")
        return "pending_confirmation"

    if boundary == "expiry":
        monkeypatch.setattr(uploads, "expire_stale_tasks", expiry)
    monkeypatch.setattr(uploads, "_load_owned_session", read)
    monkeypatch.setattr(uploads, "enqueue_ingest_processing", publish)
    options = dict(storage=storage, llm=None, desensitizer=None, trace_id="upload")
    async with maker() as session:
        if boundary == "retry_error":
            task = await session.get(IngestTask, tid)
            task.status, task.error_type = "failed", "processing_timeout"
            (await session.get(UploadSessionItem, iid)).status = "failed"
            await session.commit()
            result = await uploads.retry_item(session, caller, bid, iid, **options)
        else:
            result = await uploads.get_session(session, caller, bid, **options)
    assert cancellations == ["cancelled"]
    assert result.status == "cancelled" and result.cancelled_files == 1 and not result.items
    async with maker() as session:
        assert (await session.get(UploadSession, bid)).status == "cancelled"
        item = await session.get(UploadSessionItem, iid)
        assert item.status == "cancelled" and not item.safe_error_code
        task = await session.get(IngestTask, tid)
        assert task.cancel_requested and task.status in {"processing", "cancelled"}
        assert task.error_type is None


@pytest.mark.parametrize("advance", ["none", "worker", "retry"])
async def test_broker_failure_only_affects_its_own_attempt(job_db, upload, monkeypatch, advance):
    maker, storage = job_db
    caller, bid, tid, iid = upload

    async def fail(*args, **kwargs):
        async with maker() as other:
            task = await other.get(IngestTask, tid)
            if advance == "worker":
                task.processing_attempt += 1
            if advance == "retry":
                task.retry_count += 1
            await other.commit()
        raise RuntimeError("broker unavailable")

    monkeypatch.setattr(uploads, "enqueue_ingest_processing", fail)
    async with maker() as session:
        result = await uploads.get_session(
            session, caller, bid, storage=storage, llm=None, desensitizer=None, trace_id="upload"
        )
    expected = "failed" if advance == "none" else "processing"
    assert result.items[0].status == expected
    async with maker() as session:
        task = await session.get(IngestTask, tid)
        assert task.status == expected
        assert task.error_type == ("queue_unavailable" if advance == "none" else None)
        assert (await session.get(UploadSessionItem, iid)).status == expected


@pytest.mark.parametrize("error", ["processing_timeout", "processing_error"])
async def test_single_task_retry_cannot_overwrite_batch_cancel(job_db, upload, monkeypatch, error):
    maker, storage = job_db
    caller, bid, tid, iid = upload
    async with maker() as session:
        task = await session.get(IngestTask, tid)
        task.status, task.error_type = "failed", error
        (await session.get(UploadSessionItem, iid)).status = "failed"
        await session.commit()

    async def fail(*args, **kwargs):
        async with maker() as other:
            await uploads.cancel_session(other, caller, bid, storage=storage, trace_id="cancel")
        raise RuntimeError("broker unavailable")

    monkeypatch.setattr(ingest_status, "enqueue_ingest_processing", fail)
    async with maker() as session:
        result = await ingest_status.retry_task(
            session,
            caller,
            tid,
            storage=storage,
            llm=None,
            weknora=None,
            desensitizer=None,
            trace_id="retry",
        )
        assert result.stage == "cancelled"
    async with maker() as session:
        task = await session.get(IngestTask, tid)
        assert task.cancel_requested and task.status != "failed" and not task.error_type
        assert (await session.get(UploadSessionItem, iid)).status == "cancelled"


async def test_queued_dispatch_reloads_before_publishing(job_db, upload, monkeypatch):
    from app.core.config import get_settings
    from app.worker import enqueue
    from app.worker.tasks.ingest import process_ingest_upload

    maker, storage = job_db
    caller, bid, tid, _ = upload
    settings = get_settings().model_copy(update={"celery_task_always_eager": False})
    monkeypatch.setattr(enqueue, "get_settings", lambda: settings)
    calls = []
    monkeypatch.setattr(process_ingest_upload, "apply_async", lambda **kwargs: calls.append(kwargs))
    async with maker() as session:
        task = await session.get(IngestTask, tid)
        task.status = "processing"
        await session.commit()
        async with maker() as other:
            await uploads.cancel_session(other, caller, bid, storage=storage, trace_id="cancel")
        status = await enqueue.enqueue_ingest_processing(
            session, tid, storage=storage, llm=None, desensitizer=None, trace_id="dispatch"
        )
        assert status == "cancelled" and not calls


async def test_stale_missing_file_scan_cannot_restore_cancelled_item(job_db, upload):
    maker, storage = job_db
    caller, bid, tid, iid = upload
    async with maker() as session:
        task = await session.get(IngestTask, tid)
        task.status, task.error_type = "failed", "processing_timeout"
        (await session.get(UploadSessionItem, iid)).status = "failed"
        await session.commit()
        async with maker() as other:
            await uploads.cancel_session(other, caller, bid, storage=storage, trace_id="cancel")
        await processing_timeout_recovery._mark_unavailable(session, [tid])
        await session.commit()
    async with maker() as session:
        item = await session.get(UploadSessionItem, iid)
        assert item.status == "cancelled" and item.safe_error_code is None


async def test_single_task_broker_error_after_worker_claim(job_db, upload, monkeypatch):
    maker, storage = job_db
    caller, _, tid, _ = upload
    async with maker() as session:
        task = await session.get(IngestTask, tid)
        task.status, task.error_type = "failed", "processing_timeout"
        await session.commit()

    async def late_error(*args, **kwargs):
        async with maker() as other:
            task = await other.get(IngestTask, tid)
            task.processing_attempt += 1
            await other.commit()
        raise RuntimeError("broker acknowledgement lost")

    monkeypatch.setattr(ingest_status, "enqueue_ingest_processing", late_error)
    async with maker() as session:
        await ingest_status.retry_task(
            session,
            caller,
            tid,
            storage=storage,
            llm=None,
            weknora=None,
            desensitizer=None,
            trace_id="retry",
        )
    async with maker() as session:
        task = await session.get(IngestTask, tid)
        assert task.status == "processing" and not task.error_type
