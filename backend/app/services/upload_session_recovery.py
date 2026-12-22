"""Upload-session reconciliation, retry, removal, and safe read workflows."""

from __future__ import annotations

import uuid

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.db.utils import utc_now
from app.models.ingest import (
    IngestTask,
    UploadSession,
    UploadSessionItem,
)
from app.models.review import ReviewTask
from app.schemas.enums import AuditAction, AuditLogType, IngestStatus, ReviewTaskStatus
from app.schemas.ingest import UploadSessionListResponse, UploadSessionResponse
from app.schemas.permission import CallerContext
from app.services import audit as audit_service
from app.services.desensitization import DesensitizationEngine
from app.services.ingest_review_state import reviews_by_task
from app.services.ingest_status import pending_task_status
from app.services.jobs.ingest_cancellation import (
    dispatch_failure_update,
    mark_stopped_task_cancelled,
)
from app.services.llm_client import LLMClient, NullLLMClient
from app.services.storage import LocalFileStorage
from app.services.upload_session_commands import RetryClaimConflict, claim_failed_item_retry
from app.services.upload_session_projection import build_response as _response
from app.services.upload_session_repository import _load_owned_session, expire_stale_tasks
from app.services.upload_session_state import TERMINAL_ITEM_STATES as _TERMINAL_ITEM_STATES
from app.services.upload_session_state import task_item_state as _task_item_state
from app.services.upload_session_types import (
    _denied,
)
from app.worker.enqueue import enqueue_ingest_processing


async def _reconcile_and_promote(
    session: AsyncSession,
    session_id: uuid.UUID,
    caller: CallerContext,
    *,
    storage: LocalFileStorage,
    llm: LLMClient | NullLLMClient,
    desensitizer: DesensitizationEngine,
    trace_id: str,
) -> None:
    # No ORM objects survive the broker boundary. Eager execution may commit
    # several times, and a late response may arrive after cancel or retry.
    while pending := await _claim_window(session, session_id, caller, trace_id):
        for task_id, attempt, retry in pending:
            try:
                await enqueue_ingest_processing(
                    session,
                    task_id,
                    storage=storage,
                    llm=llm,
                    desensitizer=desensitizer,
                    trace_id=trace_id,
                )
            except Exception:
                await session.rollback()
                await _fail_dispatch(session, task_id, attempt, retry)
                await session.commit()


async def _fail_dispatch(
    session: AsyncSession, task_id: uuid.UUID, attempt: int, retry: int, *, stage: str | None = None
) -> bool:
    changed = await session.execute(
        dispatch_failure_update(task_id, attempt, retry)
        .values(
            processing_stage=stage if stage is not None else IngestTask.processing_stage,
            error_type="queue_unavailable",
            error_message="处理任务暂时无法排队",
        )
        .execution_options(synchronize_session=False)
    )
    return getattr(changed, "rowcount", 0) == 1


async def _claim_window(
    session: AsyncSession, session_id: uuid.UUID, caller: CallerContext, trace_id: str
) -> list[tuple[uuid.UUID, int, int]]:
    value = await _load_owned_session(session, caller, session_id, lock=True)
    if value.status == "cancelled":
        return []
    task_ids = [item.ingest_task_id for item in value.items if item.ingest_task_id]
    expired = await expire_stale_tasks(
        session,
        caller,
        task_ids=task_ids,
        trace_id=trace_id,
    )
    if expired:
        # Expiry committed its updates and released the session lock.
        value = await _load_owned_session(session, caller, session_id, lock=True)
        if value.status == "cancelled":
            return []
        task_ids = [item.ingest_task_id for item in value.items if item.ingest_task_id]
    tasks = (
        {
            task.id: task
            for task in (
                await session.execute(
                    select(IngestTask)
                    .where(IngestTask.id.in_(task_ids))
                    .execution_options(populate_existing=True)
                )
            ).scalars()
        }
        if task_ids
        else {}
    )
    for item in value.items:
        task_id = item.ingest_task_id
        task = tasks.get(task_id) if task_id is not None else None
        if task is not None:
            if item.status != "cancelled":
                item.status = _task_item_state(task)
                if item.status == "failed":
                    item.safe_error_code = task.error_type or "processing_failed"
                    item.safe_error_message = (
                        "文件处理超过安全时限且近期无活动；请重试或移除"
                        if task.error_type == "processing_timeout"
                        else "处理任务暂时无法排队，请重试"
                        if task.error_type == "queue_unavailable"
                        else "解析进程被终止或达到内存限制，原件已保留；请管理员检查资源后重试"
                        if task.error_type
                        in {"extraction_process_terminated", "extraction_memory_limit"}
                        else "文件处理失败，请检查文件后重试"
                    )
                else:
                    # A later successful task state is authoritative. Do not retain a stale
                    # parse/queue failure from an earlier reconciliation pass.
                    item.safe_error_code = None
                    item.safe_error_message = None
        elif item.ingest_task_id is not None and item.status != "cancelled":
            # 悬空引用：item 之前关联的 IngestTask 已被删除（例如 delete_pending_task 后
            # ON DELETE SET NULL 清掉了外键）。同步把 item 也置为 cancelled，避免队列里
            # 一直显示"待确认入库"，造成和待确认入库列表/会话统计不同步。
            item.ingest_task_id = None
            item.status = "cancelled"
            item.safe_error_code = None
            item.safe_error_message = None

    # Rolling admission: a completed/failed/cancelled item frees a slot immediately.
    # Awaiting human confirmation must not hold a processing slot.
    from app.core.config import get_settings

    active_count = sum(item.status == "processing" for item in value.items)
    available = max(0, get_settings().ingest_processing_window - active_count)
    promote_items = [
        item
        for item in sorted(value.items, key=lambda item: item.ordinal)
        if item.status == "waiting"
        and item.ingest_task_id
        and not tasks[item.ingest_task_id].cancel_requested
    ][:available]
    pending = []
    for item in promote_items:
        task_id = item.ingest_task_id
        if task_id is None:
            continue
        task = tasks[task_id]
        task.status = IngestStatus.processing.value
        task.processing_stage = "upload_saved"
        item.status = "processing"
        pending.append((task_id, task.processing_attempt, task.retry_count))
    value.status = (
        "completed"
        if all(item.status in _TERMINAL_ITEM_STATES for item in value.items)
        else "active"
    )
    await session.commit()
    return pending


async def get_session(
    session: AsyncSession,
    caller: CallerContext,
    session_id: uuid.UUID,
    *,
    storage: LocalFileStorage,
    llm: LLMClient | NullLLMClient,
    desensitizer: DesensitizationEngine,
    trace_id: str,
    promote: bool = True,
) -> UploadSessionResponse:
    if not caller.is_business_user:
        raise _denied(403, "admin_business_permission_denied", "仅业务用户可查看上传会话")
    value = await _load_owned_session(session, caller, session_id)
    if promote and value.upload_completed and value.status != "cancelled":
        await _reconcile_and_promote(
            session,
            session_id,
            caller,
            storage=storage,
            llm=llm,
            desensitizer=desensitizer,
            trace_id=trace_id,
        )
    return await _response(
        session,
        caller,
        await _load_owned_session(session, caller, session_id),
        storage=storage,
    )


async def list_sessions(
    session: AsyncSession,
    caller: CallerContext,
    *,
    storage: LocalFileStorage,
    llm: LLMClient | NullLLMClient,
    desensitizer: DesensitizationEngine,
    trace_id: str,
    limit: int = 10,
) -> UploadSessionListResponse:
    if not caller.is_business_user:
        raise _denied(403, "admin_business_permission_denied", "仅业务用户可查看上传会话")
    ids = list(
        (
            await session.execute(
                select(UploadSession.id)
                .where(
                    UploadSession.created_by == caller.user_id,
                    UploadSession.status != "cancelled",
                )
                .order_by(UploadSession.created_at.desc())
                .limit(max(1, min(limit, 10)))
            )
        ).scalars()
    )
    items = [
        await get_session(
            session,
            caller,
            session_id,
            storage=storage,
            llm=llm,
            desensitizer=desensitizer,
            trace_id=trace_id,
        )
        for session_id in ids
    ]
    return UploadSessionListResponse(items=items, total=len(items))


async def retry_item(
    session: AsyncSession,
    caller: CallerContext,
    session_id: uuid.UUID,
    item_id: uuid.UUID,
    *,
    storage: LocalFileStorage,
    llm: LLMClient | NullLLMClient,
    desensitizer: DesensitizationEngine,
    trace_id: str,
) -> UploadSessionResponse:
    value = await _load_owned_session(session, caller, session_id, lock=True)
    if value.status == "cancelled":
        raise _denied(409, "upload_session_cancelled", "上传会话已取消")
    item = next((candidate for candidate in value.items if candidate.id == item_id), None)
    if item is None:
        raise _denied(404, "upload_item_not_found", "上传文件不存在")
    if item.status != "failed" or item.ingest_task_id is None:
        raise _denied(409, "upload_item_not_retryable", "该文件当前不可重试")
    task = (
        await session.execute(
            select(IngestTask)
            .where(IngestTask.id == item.ingest_task_id, IngestTask.created_by == caller.user_id)
            .with_for_update()
            .execution_options(populate_existing=True)
            .options(
                selectinload(IngestTask.ai_result), selectinload(IngestTask.canonical_markdown)
            )
        )
    ).scalar_one_or_none()
    is_processing_timeout = bool(task and task.error_type == "processing_timeout")
    inspection = storage.inspect(task.source_file_ref) if task is not None else None
    if task is None or inspection is None or not inspection.available:
        if task is not None and is_processing_timeout:
            await session.execute(
                update(IngestTask)
                .where(
                    IngestTask.id == task.id,
                    IngestTask.status == IngestStatus.failed.value,
                    IngestTask.error_type == "processing_timeout",
                )
                .values(
                    processing_stage="source_unavailable",
                    error_type="source_file_unavailable",
                    error_message="源文件不可用，请重新上传。",
                )
            )
            item.status = "failed"
            item.safe_error_code = "source_file_unavailable"
            item.safe_error_message = "源文件不可用，请重新上传"
            await audit_service.record_event(
                session,
                caller=caller,
                log_type=AuditLogType.operation,
                action=AuditAction.ingest_timeout_recovery_rejected.value,
                trace_id=trace_id,
                target_type="ingest_task",
                target_id=task.id,
                extra={"reason": "source_file_unavailable", "scope": "upload_session"},
                project_id=task.target_project_id,
            )
            await session.commit()
        raise _denied(409, "upload_source_unavailable", "源文件不可用，请重新上传")
    if task.processing_stage == "waiting_generation_config" and isinstance(llm, NullLLMClient):
        raise _denied(
            409, "generation_model_not_configured", "内容生成模型尚未配置，本次重试未发起"
        )
    review = (await reviews_by_task(session, [task])).get(task.id)
    progress = pending_task_status(task, caller, review=review, source_available=True)
    if not progress.retryable:
        raise _denied(
            409,
            "upload_item_not_retryable",
            progress.error.recovery_hint
            if progress.error
            else "该文件当前不可重试，请刷新查看最新状态。",
        )
    resume_stage = (
        "ocr_queued"
        if task.processing_stage == "ocr_failed"
        else "content_generation"
        if task.canonical_markdown and task.canonical_markdown.status == "ready"
        else "text_extraction"
    )
    try:
        await claim_failed_item_retry(
            session,
            session_id=session_id,
            item_id=item.id,
            task_id=task.id,
            owner_id=caller.user_id,
            resume_stage=resume_stage,
            expected_error_type=("processing_timeout" if is_processing_timeout else None),
        )
    except RetryClaimConflict:
        raise _denied(409, "upload_item_not_retryable", "该文件已被处理或正在重试") from None
    task_id, project_id = task.id, task.target_project_id
    attempt, retry = task.processing_attempt, task.retry_count
    try:
        if is_processing_timeout:
            await audit_service.record_event(
                session,
                caller=caller,
                log_type=AuditLogType.operation,
                action=AuditAction.ingest_timeout_recovery_confirmed.value,
                trace_id=trace_id,
                target_type="ingest_task",
                target_id=task.id,
                extra={"scope": "upload_session", "source_preflight": "passed"},
                project_id=task.target_project_id,
            )
            await session.commit()
        result = await enqueue_ingest_processing(
            session,
            task.id,
            storage=storage,
            llm=llm,
            desensitizer=desensitizer,
            trace_id=trace_id,
        )
        await session.execute(
            update(UploadSessionItem)
            .where(UploadSessionItem.id == item.id, UploadSessionItem.status == "processing")
            .values(
                status=(
                    "awaiting_confirmation"
                    if result == IngestStatus.pending_confirmation.value
                    else "failed"
                    if result == IngestStatus.failed.value
                    else "processing"
                )
            )
        )
        if is_processing_timeout:
            await audit_service.record_event(
                session,
                caller=caller,
                log_type=AuditLogType.operation,
                action=AuditAction.ingest_timeout_recovery_enqueued.value,
                trace_id=trace_id,
                target_type="ingest_task",
                target_id=task.id,
                extra={"scope": "upload_session", "result": "enqueued"},
                project_id=task.target_project_id,
            )
        await session.commit()
    except Exception:
        await session.rollback()
        failure_stage = "ocr_failed" if resume_stage == "ocr_queued" else resume_stage
        failed = await _fail_dispatch(session, task_id, attempt, retry, stage=failure_stage)
        if failed:
            await session.execute(
                update(UploadSessionItem)
                .where(
                    UploadSessionItem.id == item_id,
                    UploadSessionItem.ingest_task_id == task_id,
                    UploadSessionItem.status == "processing",
                )
                .values(
                    status="failed",
                    safe_error_code="queue_unavailable",
                    safe_error_message="处理任务暂时无法排队，请重试",
                )
            )
        if failed and is_processing_timeout:
            await audit_service.record_event(
                session,
                caller=caller,
                log_type=AuditLogType.operation,
                action=AuditAction.ingest_timeout_recovery_enqueue_failed.value,
                trace_id=trace_id,
                target_type="ingest_task",
                target_id=task_id,
                extra={"scope": "upload_session", "reason": "queue_unavailable"},
                project_id=project_id,
            )
        await session.commit()
    session.expire_all()
    return await _response(
        session,
        caller,
        await _load_owned_session(session, caller, session_id),
        storage=storage,
    )


async def remove_item(
    session: AsyncSession,
    caller: CallerContext,
    session_id: uuid.UUID,
    item_id: uuid.UUID,
    *,
    storage: LocalFileStorage,
) -> UploadSessionResponse:
    value = await _load_owned_session(session, caller, session_id, lock=True)
    item = next((candidate for candidate in value.items if candidate.id == item_id), None)
    if item is None:
        raise _denied(404, "upload_item_not_found", "上传文件不存在")
    if item.status != "failed":
        raise _denied(409, "upload_item_not_failed", "仅可移除终态失败文件")
    if item.ingest_task_id is not None:
        task = (
            await session.execute(
                select(IngestTask).where(
                    IngestTask.id == item.ingest_task_id,
                    IngestTask.created_by == caller.user_id,
                    IngestTask.status == IngestStatus.failed.value,
                    IngestTask.result_asset_id.is_(None),
                )
            )
        ).scalar_one_or_none()
        if task is None:
            raise _denied(
                409,
                "upload_item_cleanup_conflict",
                "该失败项已发生状态变化，请刷新后重试",
            )
        storage.delete(task.source_file_ref)
        await session.delete(task)
        item.ingest_task_id = None
    item.status = "cancelled"
    item.safe_error_code = None
    item.safe_error_message = None
    value.status = (
        "completed"
        if all(candidate.status in _TERMINAL_ITEM_STATES for candidate in value.items)
        else "active"
    )
    await session.commit()
    return await _response(
        session,
        caller,
        await _load_owned_session(session, caller, session_id),
        storage=storage,
    )


async def cancel_session(
    session: AsyncSession,
    caller: CallerContext,
    session_id: uuid.UUID,
    *,
    storage: LocalFileStorage,
    trace_id: str | None = None,
) -> UploadSessionResponse:
    """Durably cancel all unconfirmed work without racing active workers."""
    value = await _load_owned_session(session, caller, session_id, lock=True)
    if value.status == "cancelled":
        return await _response(session, caller, value, storage=storage)
    task_ids = [item.ingest_task_id for item in value.items if item.ingest_task_id]
    tasks = (
        {
            task.id: task
            for task in (
                await session.execute(
                    select(IngestTask)
                    .where(IngestTask.id.in_(task_ids))
                    .order_by(IngestTask.id)
                    .with_for_update()
                    .execution_options(populate_existing=True)
                )
            ).scalars()
        }
        if task_ids
        else {}
    )
    cancellable_task_ids = {task.id for task in tasks.values() if task.result_asset_id is None}
    linked_reviews = (
        (
            await session.execute(
                select(ReviewTask)
                .where(ReviewTask.source_ingest_task_id.in_(cancellable_task_ids))
                .order_by(ReviewTask.id)
                .with_for_update()
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .all()
        if cancellable_task_ids
        else []
    )
    for review in linked_reviews:
        if review.status not in {
            ReviewTaskStatus.approved.value,
            ReviewTaskStatus.rejected.value,
            ReviewTaskStatus.cancelled.value,
        }:
            before_status = review.status
            review.status = ReviewTaskStatus.cancelled.value
            review.review_comment = "上传人已取消提交"
            review.reviewed_at = utc_now()
            await audit_service.record_event(
                session,
                caller=caller,
                log_type=AuditLogType.operation,
                action=AuditAction.review_cancelled.value,
                trace_id=trace_id,
                target_type="review_task",
                target_id=review.id,
                before={"status": before_status},
                after={"status": review.status},
                project_id=review.target_project_id,
            )
    cancelled_items = 0
    for item in value.items:
        task = tasks.get(item.ingest_task_id) if item.ingest_task_id else None
        if item.status == "cancelled":
            continue
        if (
            task is not None
            and task.result_asset_id is None
            and task.status != IngestStatus.rejected.value
        ):
            before_status = task.status
            task.cancel_requested = True
            if task.status != IngestStatus.processing.value:
                await mark_stopped_task_cancelled(session, task)
            item.status = "cancelled"
            item.safe_error_code = None
            item.safe_error_message = None
            cancelled_items += 1
            await audit_service.record_event(
                session,
                caller=caller,
                log_type=AuditLogType.operation,
                action=AuditAction.ingest_cancellation_requested.value,
                trace_id=trace_id,
                target_type="ingest_task",
                target_id=task.id,
                before={"status": before_status},
                after={"status": task.status, "cancel_requested": True},
                project_id=task.target_project_id,
            )
        elif task is not None:
            # A committed approval or rejection won the race. Preserve its
            # decision and the matching source task.
            item.status = "completed"
            item.safe_error_code = None
            item.safe_error_message = None
        elif task is None and item.status not in {"completed", "cancelled"}:
            item.status = "cancelled"
            item.safe_error_code = None
            item.safe_error_message = None
            cancelled_items += 1
    value.upload_completed = True
    value.status = (
        "cancelled"
        if value.items and all(item.status == "cancelled" for item in value.items)
        else "completed"
    )
    if cancelled_items:
        await audit_service.record_event(
            session,
            caller=caller,
            log_type=AuditLogType.operation,
            action=AuditAction.upload_session_cancelled.value,
            trace_id=trace_id,
            target_type="upload_session",
            target_id=value.id,
            after={
                "status": value.status,
                "cancelled_items": cancelled_items,
                "completed_items": sum(item.status == "completed" for item in value.items),
            },
        )
    await session.commit()
    return await _response(
        session,
        caller,
        await _load_owned_session(session, caller, session_id),
        storage=storage,
    )


async def remove_failed_items(
    session: AsyncSession,
    caller: CallerContext,
    session_id: uuid.UUID,
    *,
    storage: LocalFileStorage,
) -> UploadSessionResponse:
    """Remove only caller-owned failed tasks and controlled temporary data."""
    value = await _load_owned_session(session, caller, session_id, lock=True)
    for item in [candidate for candidate in value.items if candidate.status == "failed"]:
        if item.ingest_task_id is not None:
            task = (
                await session.execute(
                    select(IngestTask).where(
                        IngestTask.id == item.ingest_task_id,
                        IngestTask.created_by == caller.user_id,
                        IngestTask.status == IngestStatus.failed.value,
                        IngestTask.result_asset_id.is_(None),
                    )
                )
            ).scalar_one_or_none()
            if task is None:
                continue
            storage.delete(task.source_file_ref)
            await session.delete(task)
            item.ingest_task_id = None
        item.status = "cancelled"
        item.safe_error_code = None
        item.safe_error_message = None
    value.status = (
        "completed"
        if all(candidate.status in _TERMINAL_ITEM_STATES for candidate in value.items)
        else "active"
    )
    await session.commit()
    return await _response(
        session,
        caller,
        await _load_owned_session(session, caller, session_id),
        storage=storage,
    )
