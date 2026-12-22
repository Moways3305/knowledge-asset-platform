"""作业入队工具。

把"入队"与"执行"解耦，便于：
- eager 模式（默认/本地/测试，无 worker）：在**当前事件循环/会话内联同步执行**，
  避免在已运行的请求事件循环里再 `asyncio.run` 造成嵌套循环错误。
- 非 eager 模式（生产接 worker）：`.delay()` 推到 broker，立即返回，由独立 worker 进程
  自建会话异步执行。

注意：Celery 的真实导入只在非 eager 分支按需发生，app 启动/eager 路径不依赖 broker。
"""

from __future__ import annotations

import logging
import uuid

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.config import get_settings
from app.services.desensitization import DesensitizationEngine
from app.services.llm_client import LLMClient, NullLLMClient
from app.services.storage import LocalFileStorage
from app.worker.queues import (
    ingest_processing_queue,
    is_content_generation_stage,
    is_ocr_candidate,
)


async def enqueue_outbox_delivery(session: AsyncSession) -> None:
    """Run only after the publishing transaction committed."""
    if get_settings().celery_task_always_eager:
        from app.services.outbox import process_pending

        # A dispatcher owns its transaction boundary. Reusing the request
        # session would expire/rollback domain objects still needed to build
        # the HTTP response after the publishing transaction committed.
        maker = async_sessionmaker(bind=session.bind, expire_on_commit=False)
        async with maker() as delivery_session:
            await process_pending(delivery_session)
        return
    from app.worker.tasks.outbox import dispatch_pending

    try:
        dispatch_pending.delay()
    except Exception as exc:
        # The event is already durable. Beat also dispatches pending events;
        # losing this wakeup must not turn a committed operation into a failure.
        logging.getLogger(__name__).warning(
            "outbox_wakeup_failed", extra={"error_type": type(exc).__name__}
        )


async def enqueue_ingest_processing(
    session: AsyncSession,
    task_id: uuid.UUID,
    *,
    storage: LocalFileStorage,
    llm: LLMClient | NullLLMClient,
    desensitizer: DesensitizationEngine,
    trace_id: str | None,
) -> str:
    """入队入库处理。eager → 内联执行并返回最终 status；非 eager → 排队，返回 processing。"""
    if get_settings().celery_task_always_eager:
        from app.services.jobs import ingest_processing

        return await ingest_processing.process_upload_task(
            session, task_id, storage=storage, llm=llm, desensitizer=desensitizer, trace_id=trace_id
        )
    # 非 eager：推到 broker（真实 worker 自建会话/客户端执行）。
    from app.models.ingest import IngestTask
    from app.worker.tasks.ingest import process_ingest_upload

    task = await session.get(IngestTask, task_id, with_for_update=True, populate_existing=True)
    if task is None or task.cancel_requested or task.status != "processing":
        status = (
            "not_found" if task is None else "cancelled" if task.cancel_requested else task.status
        )
        await session.commit()
        return status
    settings = get_settings()
    queue = ingest_processing_queue(
        settings,
        file_name=task.source_file_name,
        mime_type=task.source_file_mime_type,
        processing_stage=task.processing_stage,
    )
    task.processing_stage = (
        "ocr_queued"
        if queue == settings.celery_ocr_queue
        and is_ocr_candidate(
            file_name=task.source_file_name,
            mime_type=task.source_file_mime_type,
        )
        else task.processing_stage
        if is_content_generation_stage(task.processing_stage)
        else "text_extraction"
    )
    await session.commit()
    process_ingest_upload.apply_async(args=[str(task_id), trace_id], queue=queue)
    return "processing"


async def enqueue_indexing_operation(
    session: AsyncSession,
    job_id: uuid.UUID,
    *,
    weknora,
    storage: LocalFileStorage,
    trace_id: str | None,
) -> str:
    """入队索引运维作业。eager → 内联执行并返回最终 status；非 eager → 排队返回 queued。"""
    if get_settings().celery_task_always_eager:
        from app.services.jobs import indexing_operations

        return await indexing_operations.run_operation_job(
            session, job_id, weknora=weknora, storage=storage, trace_id=trace_id
        )
    from app.worker.tasks.indexing import run_indexing_operation

    run_indexing_operation.delay(str(job_id), trace_id)
    return "queued"
