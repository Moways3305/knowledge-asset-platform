"""Recover interrupted harness runs through the existing worker infrastructure."""

from app.worker.celery_app import celery_app
from app.worker.runtime import run_task


async def recover_and_schedule(maker):
    from app.services.ai_workspace import recover
    from app.services.workspace_schedules import enqueue_due

    try:
        await enqueue_due(maker)
    finally:
        # A malformed schedule must never block recovery of regular interactive work.
        await recover(maker)


@celery_app.task(name="ai_workspace.recover")
def recover_workspace():
    run_task(recover_and_schedule, label="ai_workspace.recover", trace_id=None)
