"""Recover interrupted harness runs through the existing worker infrastructure."""

import asyncio
import uuid

from app.core.config import get_settings
from app.worker.celery_app import celery_app
from app.worker.runtime import run_task


@celery_app.task(name="ai_workspace.execute", ignore_result=True)
def execute_workspace(run_id: str):
    from app.services.ai_workspace import execute

    run_task(
        lambda maker: execute(maker, uuid.UUID(run_id)),
        label="ai_workspace.execute",
        retain_idle_connections=False,
    )


async def dispatch_run(run_id):
    await asyncio.to_thread(execute_workspace.apply_async, args=[str(run_id)], expires=300)


async def recover_and_schedule(maker):
    from app.services.ai_workspace import recover
    from app.services.workspace_schedules import enqueue_due

    try:
        await enqueue_due(maker)
    finally:
        # A malformed schedule must never block recovery of regular interactive work.
        await recover(
            maker, dispatch=None if get_settings().celery_task_always_eager else dispatch_run
        )


@celery_app.task(name="ai_workspace.recover")
def recover_workspace():
    run_task(recover_and_schedule, label="ai_workspace.recover", trace_id=None)
