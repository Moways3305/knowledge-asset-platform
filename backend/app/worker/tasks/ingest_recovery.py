"""Periodic orphan scanner runs on the ordinary queue, never on the OCR worker."""

from __future__ import annotations

import logging

from app.core.logging import safe_log_exception
from app.services.storage import get_storage
from app.worker.celery_app import celery_app
from app.worker.runtime import run_task


async def _scan(maker):
    from app.services.jobs.ingest_recovery import recover_stale_tasks
    from app.services.project_approval_recovery import recover_interrupted_approvals

    async with maker() as session:
        summary = await recover_stale_tasks(session, get_storage())
    # A separate scan must never prevent dispatch of already-claimed uploads.
    try:
        async with maker() as session:
            await recover_interrupted_approvals(session)
    except Exception as exc:
        safe_log_exception(
            logging.getLogger(__name__),
            "project_approval_recovery_failed",
            exc,
            include_summary=False,
        )
    return summary


@celery_app.task(name="ingest.recover_orphans")
def recover_orphaned_ingest_tasks() -> dict[str, int]:
    from app.worker.tasks.ingest import process_ingest_upload

    summary = run_task(_scan, label="ingest.recover_orphans")
    for item in summary.scheduled:
        process_ingest_upload.apply_async(
            args=[str(item.task_id), f"ingest-recovery-{item.task_id}"],
            queue=item.queue,
            countdown=item.countdown,
        )
    return {
        "scanned": summary.scanned,
        "scheduled": len(summary.scheduled),
        "source_unavailable": summary.source_unavailable,
        "exhausted": summary.exhausted,
        "redispatched": summary.redispatched,
        "cancellation_cleaned": summary.cancellation_cleaned,
    }


@celery_app.task(name="ingest.recover_stale_uploads")
def refill_waiting_uploads():
    from app.services.upload_window import refill_upload_window

    return run_task(refill_upload_window, label="ingest.recover_stale_uploads")
