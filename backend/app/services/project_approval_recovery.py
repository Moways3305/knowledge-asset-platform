"""Recover interrupted project approvals without making a decision for the reviewer."""

from __future__ import annotations

from datetime import datetime, timedelta

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.db.utils import as_utc, utc_now
from app.models.review import ReviewTask
from app.schemas.enums import AuditAction, AuditLogType, ReviewTaskStatus, ReviewType
from app.services import audit
from app.services.job_execution import try_execution_lock

APPROVAL_LOCK = "project-ingest-approval"


def _cutoff() -> datetime:
    return utc_now() - timedelta(seconds=max(30, get_settings().ingest_lease_timeout_seconds))


async def recover_locked_approval(session: AsyncSession, review: ReviewTask) -> bool:
    """Requires a locked review. A slow live owner takes precedence over the timeout."""
    if (
        review.review_type != ReviewType.project_ingest_approval.value
        or review.status != ReviewTaskStatus.approving.value
    ):
        return False
    updated = as_utc(review.updated_at)
    if updated is None or updated > _cutoff():
        return False
    if not await try_execution_lock(session, APPROVAL_LOCK, review.id):
        return False
    # Keep the hidden asset/version and any provider receipt for the next approval.
    # The source remains waiting_review until the final decision commits.
    review.status = ReviewTaskStatus.approval_failed.value
    review.reviewed_at = None
    await audit.record_system_event(
        session,
        log_type=AuditLogType.exception,
        action=AuditAction.review_approval_failed.value,
        trace_id=f"approval-recovery-{review.id}",
        target_type="review_task",
        target_id=review.id,
        before={"status": ReviewTaskStatus.approving.value},
        after={"status": review.status, "failure_stage": "approval_interrupted"},
    )
    await session.flush()
    return True


async def recover_interrupted_approvals(session: AsyncSession) -> int:
    """Return abandoned approvals to the existing retry queue, including legacy rows."""
    reviews = await session.scalars(
        select(ReviewTask)
        .where(
            ReviewTask.review_type == ReviewType.project_ingest_approval.value,
            ReviewTask.status == ReviewTaskStatus.approving.value,
            ReviewTask.updated_at <= _cutoff(),
        )
        .order_by(ReviewTask.updated_at, ReviewTask.id)
        .limit(100)
        .with_for_update(skip_locked=True)
        .execution_options(populate_existing=True)
    )
    recovered = 0
    for review in reviews:
        if await recover_locked_approval(session, review):
            recovered += 1
    await session.commit()
    return recovered
