"""Compose the first-party browser workbench from existing business services."""

from __future__ import annotations

import hashlib
import logging
from collections.abc import Awaitable, Callable
from datetime import datetime, timedelta, timezone
from typing import TypeVar

from fastapi import HTTPException
from pydantic import BaseModel
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logging import safe_log_exception
from app.models.identity import ProjectMember, User
from app.models.ingest import IngestTask
from app.models.maintenance_agent import MaintenanceIssue
from app.models.review import ReviewTask
from app.schemas.permission import CallerContext
from app.schemas.workbench import (
    WorkbenchOperationsIndexing,
    WorkbenchOperationsSection,
    WorkbenchOperationsSummary,
    WorkbenchOverviewResponse,
    WorkbenchProjectItem,
    WorkbenchProjectsSection,
    WorkbenchRecentActivityItem,
    WorkbenchRecentActivitySection,
    WorkbenchSectionStatus,
    WorkbenchTaskCenterSection,
    WorkbenchTaskItem,
    WorkbenchTaskSummary,
    WorkbenchTodoItem,
    WorkbenchTodosSection,
)
from app.services import indexing_ops as indexing_ops_service
from app.services import ingest as ingest_service
from app.services import knowledge as knowledge_service
from app.services import knowledge_insights as insights_service
from app.services import original_access as original_access_service
from app.services import review as review_service
from app.services.discoverable_projects import list_knowledge_library_projects
from app.services.ingest_review_state import effective_status_expression
from app.services.maintenance_access import visible_issue_query
from app.services.maintenance_rules import ACTIVE, SUGGESTIONS
from app.services.storage import LocalFileStorage
from app.services.workbench_uploads import upload_candidates

_logger = logging.getLogger(__name__)
_SectionT = TypeVar("_SectionT", bound=BaseModel)

_TODO_DEFINITIONS = {
    "review_approval_failed": ("error", "reviews", "resolve_review"),
    "review_pending": ("warning", "reviews", "decide_review"),
    "ingest_pending": ("warning", "upload", "confirm_ingest"),
    "ingest_failed": ("error", "upload", "retry_ingest"),
    "ingest_rejected": ("warning", "upload", "replace_file"),
    "original_access_pending": ("info", "original_access", "decide_original_access"),
}
_SEVERITY_ORDER = {"error": 0, "warning": 1, "info": 2}
# 待确认口径收窄：只统计真正需要用户确认的任务；失败 / 被拒归入独立待办。
_INGEST_PENDING_STATUSES = {"pending_confirmation"}
_INGEST_FAILED_STATUSES = {"failed"}
_REVIEW_TERMINAL_STATUSES = {"approved", "rejected", "cancelled"}
_JOB_RUNNING_STATUSES = {"queued", "running"}
_JOB_TERMINAL_STATUSES = {
    "submitted_pending_index",
    "completed",
    "completed_with_errors",
    "failed",
    "no_action",
}
_PRIORITY_ORDER = {"urgent": 0, "high": 1, "normal": 2, "low": 3}
_TASK_STATUS_ORDER = {"failed": 0, "needs_action": 1, "processing": 2, "submitted": 3}
_OPS_TASK_TYPES = {
    "retry_index": "indexing",
    "reparse": "parsing",
    "kb_migrate": "kb_migration",
    "markdown_backfill": "markdown_backfill",
}
_OPS_OBJECT_NAMES = {
    "retry_index": "索引重试作业",
    "reparse": "解析重试作业",
    "kb_migrate": "知识库迁移",
    "markdown_backfill": "规范 Markdown 补齐",
}
_ATTENTION_OBJECT_NAMES = {
    "index_failed": "索引失败或中断资产",
    "parse_failed": "解析异常资产",
    "kb_init_failed": "知识库初始化异常",
    "pending_original_requests": "待处理原文申请",
    "overdue_original_requests": "超时原文申请",
    "archive_candidates": "归档候选资产",
    "reuse_upgrade_candidates": "复用升格候选",
}


async def _rollback_safely(session: AsyncSession, section: str) -> None:
    try:
        await session.rollback()
    except Exception as exc:
        safe_log_exception(
            _logger,
            "workbench_section_rollback_failed",
            exc,
            include_summary=False,
            section=section,
        )


async def _load_section(
    session: AsyncSession,
    name: str,
    loader: Callable[[], Awaitable[_SectionT]],
    section_type: type[_SectionT],
) -> _SectionT:
    try:
        return await loader()
    except HTTPException as exc:
        await _rollback_safely(session, name)
        if exc.status_code in {401, 403}:
            return section_type.model_validate(
                {"status": WorkbenchSectionStatus.forbidden, "error_code": f"{name}_forbidden"}
            )
        safe_log_exception(
            _logger,
            "workbench_section_failed",
            exc,
            include_summary=False,
            section=name,
        )
    except Exception as exc:
        await _rollback_safely(session, name)
        safe_log_exception(
            _logger,
            "workbench_section_failed",
            exc,
            include_summary=False,
            section=name,
        )
    return section_type.model_validate(
        {"status": WorkbenchSectionStatus.error, "error_code": f"{name}_unavailable"}
    )


def _todo_item(key: str, count: int) -> WorkbenchTodoItem:
    severity, route_key, action_key = _TODO_DEFINITIONS[key]
    return WorkbenchTodoItem(
        key=key,
        count=count,
        severity=severity,
        route_key=route_key,
        action_key=action_key,
    )


def _task_ref(task_type: str, source_id: object) -> str:
    """Return a stable opaque browser reference without exposing a database identifier."""
    digest = hashlib.sha256(f"workbench:{task_type}:{source_id}".encode()).hexdigest()[:20]
    return f"{task_type}-{digest}"


def _waiting_minutes(created_at: datetime | None, now: datetime) -> int | None:
    if created_at is None:
        return None
    value = created_at if created_at.tzinfo else created_at.replace(tzinfo=timezone.utc)
    return max(0, int((now - value).total_seconds() // 60))


def _priority(*, failed: bool, waiting_minutes: int | None, action_required: bool) -> str:
    if failed or (waiting_minutes is not None and waiting_minutes >= 24 * 60):
        return "urgent"
    if action_required or (waiting_minutes is not None and waiting_minutes >= 8 * 60):
        return "high"
    return "normal"


def _time_key(value: datetime | None) -> datetime:
    if value is None:
        return datetime.max.replace(tzinfo=timezone.utc)
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _sort_tasks(items: list[WorkbenchTaskItem]) -> None:
    items.sort(
        key=lambda item: (
            _PRIORITY_ORDER.get(item.priority, 9),
            _TASK_STATUS_ORDER.get(item.status, 9),
            _time_key(item.created_at),
            str(item.resource_id),
            item.task_ref,
        )
    )


async def _caller_name(session: AsyncSession, caller: CallerContext) -> str:
    name = await session.scalar(select(User.name).where(User.id == caller.user_id))
    return (name or "当前用户").strip() or "当前用户"


async def build_task_center(
    session: AsyncSession,
    caller: CallerContext,
    *,
    offset: int = 0,
    storage: LocalFileStorage | None = None,
    shared: dict | None = None,
) -> WorkbenchTaskCenterSection:
    """Aggregate real task sources through their existing permission-filtered services."""
    is_ops_viewer = "admin" in caller.active_company_roles or caller.can_discover_l5
    if not caller.is_business_user and not is_ops_viewer:
        raise HTTPException(status_code=403)

    current_name = await _caller_name(session, caller)
    my_tasks: list[WorkbenchTaskItem] = []
    running_jobs: list[WorkbenchTaskItem] = []
    attention_items: list[WorkbenchTaskItem] = []
    recent_completed: list[WorkbenchTaskItem] = []
    now = datetime.now(timezone.utc)
    beijing = timezone(timedelta(hours=8))
    start = (
        now.astimezone(beijing)
        .replace(hour=0, minute=0, second=0, microsecond=0)
        .astimezone(timezone.utc)
    )
    end = start + timedelta(days=1)

    def today(value: datetime) -> bool:
        return start <= (value if value.tzinfo else value.replace(tzinfo=timezone.utc)) < end

    if caller.is_business_user:
        reviews = await review_service.list_reviews(session, caller, workbench_day=(start, end))
        if shared is not None:
            shared["reviews"] = reviews
        for review_item in reviews:
            waiting = _waiting_minutes(review_item.created_at, now)
            actionable = review_item.can_decide and review_item.status in {
                "pending_reviewer",
                "approval_failed",
            }
            is_mine = actionable or (
                review_item.submitted_by == caller.user_id
                and review_item.status not in _REVIEW_TERMINAL_STATUSES
            )
            if is_mine:
                failed = review_item.status == "approval_failed"
                my_tasks.append(
                    WorkbenchTaskItem(
                        task_ref=_task_ref("review", review_item.id),
                        resource_id=review_item.id,
                        task_type="review",
                        object_name=(review_item.asset_title or "待审核知识资产").strip(),
                        project_name=review_item.project_name,
                        status=(
                            "failed"
                            if failed
                            else "needs_action"
                            if actionable
                            else "processing"
                            if review_item.status == "approving"
                            else "submitted"
                        ),
                        priority=_priority(
                            failed=failed, waiting_minutes=waiting, action_required=actionable
                        ),
                        assignee=current_name if actionable else "审核负责人",
                        responsibility="由你处理" if actionable else "由你提交",
                        created_at=review_item.created_at,
                        updated_at=review_item.reviewed_at or review_item.created_at,
                        waiting_minutes=waiting,
                        next_action_key="resolve_review"
                        if failed
                        else "decide_review"
                        if actionable
                        else None,
                        next_action_label=(
                            "处理失败原因"
                            if failed
                            else "进入审核"
                            if actionable
                            else "等待审核结果"
                        ),
                        route_key="reviews",
                    )
                )
            if review_item.status in _REVIEW_TERMINAL_STATUSES and review_item.reviewed_at:
                reviewed = review_item.reviewed_at
                if today(reviewed) and (
                    review_item.submitted_by == caller.user_id
                    or review_item.reviewer_user_id == caller.user_id
                ):
                    recent_completed.append(
                        WorkbenchTaskItem(
                            task_ref=_task_ref("review", review_item.id),
                            resource_id=review_item.id,
                            task_type="review",
                            object_name=(review_item.asset_title or "知识资产审核").strip(),
                            project_name=review_item.project_name,
                            status="completed"
                            if review_item.status == "approved"
                            else review_item.status,
                            priority="low",
                            assignee=current_name,
                            responsibility="已处理",
                            created_at=review_item.created_at,
                            updated_at=review_item.reviewed_at,
                            next_action_label="查看审核结果",
                            route_key="reviews",
                            result_summary=(
                                "审核已通过"
                                if review_item.status == "approved"
                                else "审核已撤回或取消"
                                if review_item.status == "cancelled"
                                else "审核已拒绝"
                            ),
                        )
                    )

        access_inbox = await original_access_service.list_requests(
            session, caller, box="inbox", status="pending"
        )
        if shared is not None:
            shared["access_total"] = access_inbox.total
        for access_item in access_inbox.items:
            waiting = _waiting_minutes(access_item.created_at, now)
            my_tasks.append(
                WorkbenchTaskItem(
                    task_ref=_task_ref("original_access", access_item.request_id),
                    resource_id=access_item.request_id,
                    task_type="original_access",
                    object_name=(access_item.asset_title or "原文访问申请").strip(),
                    status="needs_action",
                    priority=_priority(failed=False, waiting_minutes=waiting, action_required=True),
                    assignee=current_name,
                    responsibility="由你审批",
                    created_at=access_item.created_at,
                    updated_at=access_item.created_at,
                    waiting_minutes=waiting,
                    next_action_key="decide_original_access",
                    next_action_label="审批原文访问",
                    route_key="original_access",
                )
            )
        mine_access = await original_access_service.list_requests(
            session, caller, box="mine", workbench_day=(start, end)
        )
        for access_item in mine_access.items:
            if access_item.status == "pending":
                waiting = _waiting_minutes(access_item.created_at, now)
                my_tasks.append(
                    WorkbenchTaskItem(
                        task_ref=_task_ref("original_access", access_item.request_id),
                        resource_id=access_item.request_id,
                        task_type="original_access",
                        object_name=(access_item.asset_title or "原文访问申请").strip(),
                        status="submitted",
                        priority="normal",
                        assignee=access_item.reviewer_name or "项目审批人",
                        responsibility="由你提交",
                        created_at=access_item.created_at,
                        updated_at=access_item.created_at,
                        waiting_minutes=waiting,
                        next_action_label="查看申请进度",
                        route_key="original_access",
                    )
                )
            elif access_item.reviewed_at:
                reviewed = access_item.reviewed_at
                if today(reviewed):
                    recent_completed.append(
                        WorkbenchTaskItem(
                            task_ref=_task_ref("original_access", access_item.request_id),
                            resource_id=access_item.request_id,
                            task_type="original_access",
                            object_name=(access_item.asset_title or "原文访问申请").strip(),
                            status="failed" if access_item.status == "rejected" else "completed",
                            priority="low",
                            assignee=access_item.reviewer_name or "项目审批人",
                            responsibility="由你提交",
                            created_at=access_item.created_at,
                            updated_at=access_item.reviewed_at,
                            next_action_label="查看审批结果",
                            route_key="original_access",
                            result_summary=access_item.review_note or "申请已取消"
                            if access_item.status == "cancelled"
                            else "访问已授权"
                            if access_item.status == "approved"
                            else "申请未通过",
                        )
                    )

    if is_ops_viewer:
        jobs = await indexing_ops_service.list_jobs(session, caller, workbench_day=(start, end))
        for job in jobs.items:
            if job.status not in _JOB_RUNNING_STATUSES | _JOB_TERMINAL_STATUSES:
                continue
            mapped_status = (
                "submitted"
                if job.status == "queued"
                else "processing"
                if job.status == "running"
                else "submitted_pending_index"
                if job.status == "submitted_pending_index"
                else "partial"
                if job.status == "completed_with_errors"
                else "failed"
                if job.status == "failed"
                else "completed"
            )
            task = WorkbenchTaskItem(
                task_ref=_task_ref("operation", job.job_id),
                resource_id=job.job_id,
                task_type=_OPS_TASK_TYPES.get(job.operation_type, "operation"),
                object_name=_OPS_OBJECT_NAMES.get(job.operation_type, "后台作业"),
                status=mapped_status,
                priority="urgent"
                if mapped_status == "failed"
                else "high"
                if mapped_status == "partial"
                else "normal",
                assignee=job.requested_by_name or "平台运维",
                responsibility="运维作业",
                created_at=job.requested_at,
                updated_at=job.finished_at or job.started_at or job.requested_at,
                waiting_minutes=_waiting_minutes(job.requested_at, now),
                next_action_key="inspect_operation",
                next_action_label="处理失败项"
                if mapped_status in {"failed", "partial"}
                else "查看当前索引状态"
                if mapped_status == "submitted_pending_index"
                else "查看作业进度"
                if mapped_status in {"submitted", "processing"}
                else "查看作业结果",
                route_key="models" if job.operation_type == "kb_migrate" else "admin_ingest",
                result_summary=(
                    f"本次提交结束：已完成 {job.success_count}，提交时待索引 {job.pending_count}，"
                    f"失败 {job.failed_count}；是否可检索以资产当前状态为准"
                    if job.pending_count > 0
                    else f"成功 {job.success_count}，失败 {job.failed_count}，跳过 {job.skipped_count}"
                    if mapped_status in {"completed", "partial", "failed"}
                    else None
                ),
                progress_total=job.total_count,
                progress_success=job.success_count,
                progress_failed=job.failed_count,
            )
            if job.status in _JOB_RUNNING_STATUSES:
                running_jobs.append(task)
            elif job.finished_at:
                finished = (
                    job.finished_at
                    if job.finished_at.tzinfo
                    else job.finished_at.replace(tzinfo=timezone.utc)
                )
                if today(finished):
                    recent_completed.append(task)

    if is_ops_viewer:
        insights = await insights_service.get_ops_insights(
            session, caller, scope=None, project_id=None, days=30, limit=8
        )
        for index, card in enumerate(insights.cards):
            if card.count <= 0 or card.key not in _ATTENTION_OBJECT_NAMES:
                continue
            attention_items.append(
                WorkbenchTaskItem(
                    task_ref=_task_ref("attention", f"{card.key}:{card.scope}:{index}"),
                    task_type=card.key,
                    object_name=_ATTENTION_OBJECT_NAMES[card.key],
                    project_name=card.context_label,
                    status="failed" if card.severity == "error" else "needs_action",
                    priority="urgent"
                    if card.severity == "error"
                    else "high"
                    if card.severity == "warning"
                    else "normal",
                    assignee="有权限的治理负责人",
                    responsibility="运营关注",
                    next_action_key="inspect_attention",
                    next_action_label="查看受影响范围",
                    route_key="models"
                    if card.key == "kb_init_failed"
                    else "original_access"
                    if "original" in card.key
                    else "knowledge"
                    if card.key in {"archive_candidates", "reuse_upgrade_candidates"}
                    else "admin_ingest",
                    result_summary=f"当前有 {card.count} 项需要关注",
                )
            )

    maintenance_count = await session.scalar(
        select(func.count()).select_from(
            visible_issue_query(caller, mine=True)
            .where(MaintenanceIssue.status.in_(ACTIVE), MaintenanceIssue.rule.notin_(SUGGESTIONS))
            .subquery()
        )
    )
    if maintenance_count:
        my_tasks.append(
            WorkbenchTaskItem(
                task_ref=_task_ref("maintenance", caller.user_id),
                task_type="maintenance",
                object_name="知识维护巡检待办",
                status="needs_action",
                priority="normal",
                assignee=current_name,
                responsibility="由你维护",
                next_action_label="处理巡检问题",
                route_key="maintenance_agent",
                result_summary=f"当前有 {maintenance_count} 项知识资产问题待处理",
            )
        )

    totals = (len(my_tasks), len(running_jobs), len(recent_completed))
    actions = sum(item.status in {"needs_action", "failed", "rejected"} for item in my_tasks)
    skips = [0, 0, 0]
    extra_priority = []
    if caller.is_business_user:
        (
            ids,
            priority_ids,
            completed_ingest,
            counts,
            skips,
            upload_actions,
        ) = await upload_candidates(session, caller, now, start, end, offset, totals)
        totals = tuple(a + b for a, b in zip(totals, counts, strict=True))
        actions += upload_actions
        ingest_items = (
            await ingest_service.list_pending(
                session,
                caller,
                storage=storage,
                include_duplicates=False,
                task_ids=ids | priority_ids,
            )
            if ids or priority_ids
            else []
        )
        for ingest_item in ingest_items:
            waiting = _waiting_minutes(ingest_item.created_at, now)
            actionable = ingest_item.status in {"pending_confirmation", "failed", "rejected"}
            rejected = ingest_item.status == "rejected"
            waiting_review = ingest_item.status == "waiting_review"
            failed = ingest_item.status == "failed"
            next_action = ingest_item.next_action
            task = WorkbenchTaskItem(
                task_ref=_task_ref("ingest", ingest_item.id),
                resource_id=ingest_item.id,
                task_type="ingest",
                object_name=(
                    ingest_item.suggested_title or ingest_item.source_file_name or "待入库资料"
                ).strip(),
                status=(
                    "rejected"
                    if rejected
                    else "waiting_review"
                    if waiting_review
                    else "failed"
                    if failed
                    else "needs_action"
                    if actionable
                    else "processing"
                    if ingest_item.status in {"processing", "waiting_review"}
                    else "submitted"
                ),
                priority=_priority(
                    failed=failed, waiting_minutes=waiting, action_required=actionable
                ),
                assignee=current_name
                if actionable
                else "项目审核人"
                if waiting_review
                else "系统作业",
                responsibility="由你确认" if actionable else "由你发起",
                created_at=ingest_item.created_at,
                updated_at=ingest_item.updated_at or ingest_item.created_at,
                waiting_minutes=waiting,
                next_action_key=next_action.key if next_action and next_action.enabled else None,
                next_action_label=(
                    "修改后重新上传"
                    if rejected
                    else "查看审核进度"
                    if waiting_review
                    else "重试处理"
                    if ingest_item.retryable
                    else "重新上传"
                    if next_action and next_action.key == "replace_file"
                    else "查看处理说明"
                    if failed
                    else "核对并确认"
                    if actionable
                    else "等待处理完成"
                ),
                route_key="upload",
                result_summary=(
                    f"审核已拒绝：{ingest_item.review_comment or '请根据审核要求修改后重新上传。'}"
                    if rejected
                    else "处理超时，文件仍可重试"
                    if ingest_item.error_type == "processing_timeout"
                    else "源文件不可用，请重新上传"
                    if ingest_item.error_type == "source_file_unavailable"
                    else None
                ),
            )
            if ingest_item.id in ids:
                (my_tasks if actionable or waiting_review else running_jobs).append(task)
            else:
                extra_priority.append(task)

        for completed_ingest_item in completed_ingest:
            updated = completed_ingest_item.updated_at or completed_ingest_item.created_at
            if today(updated):
                recent_completed.append(
                    WorkbenchTaskItem(
                        task_ref=_task_ref("ingest", completed_ingest_item.id),
                        resource_id=completed_ingest_item.id,
                        task_type="ingest",
                        object_name=completed_ingest_item.source_file_name.strip()
                        or "知识资产入库",
                        status=(
                            "duplicate_skipped"
                            if completed_ingest_item.status == "duplicate_skipped"
                            else "completed"
                        ),
                        priority="low",
                        assignee=current_name,
                        responsibility="由你发起",
                        created_at=completed_ingest_item.created_at,
                        updated_at=updated,
                        next_action_label="查看入库结果",
                        route_key="upload",
                        result_summary=(
                            "因内容重复已跳过"
                            if completed_ingest_item.status == "duplicate_skipped"
                            else "入库已完成"
                        ),
                    )
                )

    for items in (my_tasks, running_jobs, attention_items):
        _sort_tasks(items)
    recent_completed.sort(
        key=lambda item: (_time_key(item.updated_at), str(item.resource_id), item.task_ref),
        reverse=True,
    )
    priority_items = sorted(
        [*my_tasks, *extra_priority, *attention_items],
        key=lambda item: (
            _PRIORITY_ORDER.get(item.priority, 9),
            _time_key(item.created_at),
            _TASK_STATUS_ORDER.get(item.status, 9),
            str(item.resource_id),
            item.task_ref,
        ),
    )[:5]
    summary = WorkbenchTaskSummary(
        needs_action=actions,
        running=totals[1],
        attention=len(attention_items),
        completed_today=totals[2],
    )
    has_items = any(totals) or bool(attention_items)
    return WorkbenchTaskCenterSection(
        status=WorkbenchSectionStatus.available if has_items else WorkbenchSectionStatus.empty,
        summary=summary,
        priority_items=priority_items,
        group_totals={
            "my_tasks": totals[0],
            "running_jobs": totals[1],
            "attention_items": len(attention_items),
            "recent_completed": totals[2],
        },
        my_tasks=my_tasks[offset - skips[0] : offset - skips[0] + 20],
        running_jobs=running_jobs[offset - skips[1] : offset - skips[1] + 20],
        attention_items=attention_items[offset : offset + 20],
        recent_completed=recent_completed[offset - skips[2] : offset - skips[2] + 20],
    )


async def build_todos(
    session: AsyncSession, caller: CallerContext, *, shared: dict | None = None
) -> WorkbenchTodosSection:
    if not caller.is_business_user:
        raise HTTPException(status_code=403)

    reviews = (
        shared["reviews"]
        if shared is not None and "reviews" in shared
        else (
            await review_service.list_reviews_page(session, caller, queue="open", page_size=None)
        )[0]
    )
    pending_reviews = sum(item.can_decide and item.status == "pending_reviewer" for item in reviews)
    failed_reviews = sum(item.can_decide and item.status == "approval_failed" for item in reviews)
    upload_status = effective_status_expression()
    counts_by_status = {
        status: count
        for status, count in (
            await session.execute(
                select(upload_status, func.count())
                .select_from(IngestTask)
                .outerjoin(ReviewTask, ReviewTask.source_ingest_task_id == IngestTask.id)
                .where(
                    IngestTask.created_by == caller.user_id,
                    IngestTask.result_asset_id.is_(None),
                    IngestTask.cancel_requested.is_(False),
                    upload_status.in_(
                        _INGEST_PENDING_STATUSES | _INGEST_FAILED_STATUSES | {"rejected"}
                    ),
                )
                .group_by(upload_status)
            )
        ).all()
    }
    pending_ingest = sum(counts_by_status.get(status, 0) for status in _INGEST_PENDING_STATUSES)
    failed_ingest = sum(counts_by_status.get(status, 0) for status in _INGEST_FAILED_STATUSES)
    access_total = shared.get("access_total") if shared is not None else None
    if access_total is None:
        access_total = (
            await original_access_service.list_requests(
                session, caller, box="inbox", status="pending"
            )
        ).total
    counts = {
        "review_approval_failed": failed_reviews,
        "review_pending": pending_reviews,
        "ingest_pending": pending_ingest,
        "ingest_failed": failed_ingest,
        "ingest_rejected": counts_by_status.get("rejected", 0),
        "original_access_pending": access_total,
    }
    items = [_todo_item(key, count) for key, count in counts.items() if count > 0]
    items.sort(key=lambda item: (_SEVERITY_ORDER[item.severity], -item.count, item.key))
    total = sum(item.count for item in items)
    return WorkbenchTodosSection(
        status=WorkbenchSectionStatus.available if items else WorkbenchSectionStatus.empty,
        items=items,
        total=total,
    )


async def build_operations(
    session: AsyncSession, caller: CallerContext
) -> WorkbenchOperationsSection:
    insights = await insights_service.get_ops_insights(
        session,
        caller,
        scope=None,
        project_id=None,
        days=30,
        limit=5,
    )
    summary = WorkbenchOperationsSummary(
        title_visible=insights.title_visible,
        scope=insights.scope,
        window_days=insights.window_days,
        cards=insights.cards,
        indexing=WorkbenchOperationsIndexing(
            index_failed=insights.indexing.index_failed,
            skipped=insights.indexing.skipped,
            not_indexed=insights.indexing.not_indexed,
            parse_failed=insights.indexing.parse_failed,
            parse_pending=insights.indexing.parse_pending,
            parse_processing=insights.indexing.parse_processing,
            kb_init_failed=insights.indexing.kb_init_failed,
        ),
        access=insights.access,
        lifecycle=insights.lifecycle,
    )
    return WorkbenchOperationsSection(status=WorkbenchSectionStatus.available, data=summary)


async def build_projects(session: AsyncSession, caller: CallerContext) -> WorkbenchProjectsSection:
    if not caller.is_business_user:
        raise HTTPException(status_code=403)

    membership_rows = (
        (
            await session.execute(
                select(ProjectMember).where(
                    ProjectMember.user_id == caller.user_id,
                    ProjectMember.status == "active",
                )
            )
        )
        .scalars()
        .all()
    )
    roles_by_project = {
        membership.project_id: membership.project_role for membership in membership_rows
    }
    projects = await list_knowledge_library_projects(session, caller)
    items = [
        WorkbenchProjectItem(
            project_id=project.project_id,
            name=project.name,
            status=project.status,
            project_role=roles_by_project.get(project.project_id),
            access_mode=project.access_mode,
            access_label=project.access_label,
            lifecycle_route_key=None,
            lifecycle_phase_key=None,
        )
        for project in projects
    ]
    return WorkbenchProjectsSection(
        status=WorkbenchSectionStatus.available if items else WorkbenchSectionStatus.empty,
        items=items,
        total=len(items),
    )


async def build_recent_activity(
    session: AsyncSession, caller: CallerContext
) -> WorkbenchRecentActivitySection:
    if not caller.is_business_user:
        raise HTTPException(status_code=403)

    result = await knowledge_service.list_knowledge(
        session,
        caller,
        scope=None,
        project_id=None,
        include_archived=False,
        keyword=None,
        zone=None,
        asset_type=None,
        asset_status=None,
        confidentiality_level=None,
        created_from=None,
        created_to=None,
        updated_from=None,
        updated_to=None,
        sort_by="updated_at",
        sort_direction="desc",
        page=1,
        page_size=10,
        require_directory_context=False,
    )
    items = [
        WorkbenchRecentActivityItem(
            asset_id=item.id,
            title=item.title,
            scope=item.scope,
            zone=item.zone,
            asset_type=item.asset_type,
            access_mode=(
                "summary_visible"
                if item.access_info.cross_project_summary
                else "member"
                if item.scope == "project"
                else None
            ),
            confidentiality_level=item.confidentiality_level,
            summary=item.summary_text,
            project_name=item.project_name,
            updated_at=item.updated_at,
        )
        for item in result.items
    ]
    return WorkbenchRecentActivitySection(
        status=WorkbenchSectionStatus.available if items else WorkbenchSectionStatus.empty,
        items=items,
        total=len(items),
    )


async def get_overview(
    session: AsyncSession,
    caller: CallerContext,
    *,
    storage: LocalFileStorage | None = None,
) -> WorkbenchOverviewResponse:
    """Return all partitions even when one internal dependency fails."""
    shared: dict = {}
    task_center = await _load_section(
        session,
        "task_center",
        lambda: build_task_center(session, caller, storage=storage, shared=shared),
        WorkbenchTaskCenterSection,
    )
    todos = await _load_section(
        session,
        "todos",
        lambda: build_todos(session, caller, shared=shared),
        WorkbenchTodosSection,
    )
    operations = await _load_section(
        session,
        "operations",
        lambda: build_operations(session, caller),
        WorkbenchOperationsSection,
    )
    projects = await _load_section(
        session,
        "projects",
        lambda: build_projects(session, caller),
        WorkbenchProjectsSection,
    )
    recent_activity = await _load_section(
        session,
        "recent_activity",
        lambda: build_recent_activity(session, caller),
        WorkbenchRecentActivitySection,
    )
    return WorkbenchOverviewResponse(
        task_center=task_center,
        todos=todos,
        operations=operations,
        projects=projects,
        recent_activity=recent_activity,
    )
