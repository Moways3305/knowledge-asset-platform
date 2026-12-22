"""SQL paging for ordinary inbox upload groups, before loading task payloads."""

from dataclasses import dataclass, field
from uuid import UUID

from sqlalchemy import and_, case, func, select, true

from app.models.ingest import IngestTask, UploadSessionItem
from app.models.notification import BusinessNotification as N
from app.services import notification_reader


@dataclass
class UploadPage:
    total: int = 0
    unread: int = 0
    unseen: int = 0
    skipped: int = 0
    ids: list[UUID] = field(default_factory=list)
    categories: set[str] = field(default_factory=set)
    projects: set[UUID] = field(default_factory=set)


def _eligible(caller, snapshot, filters):
    # Match the ingest branch of notification_targets.resolve. Never use the
    # group index as authority to show content. Page members are resolved again.
    conditions = []
    if filters.category:
        conditions.append(N.category == filters.category)
    if filters.project_id:
        conditions.append(N.project_id == filters.project_id)
    if filters.before:
        conditions.append(N.created_at < filters.before)
    if filters.after:
        conditions.append(N.created_at >= filters.after)
    if filters.view == "unread":
        conditions.append(N.read_at.is_(None))
    if filters.read_only:
        conditions.append(N.read_at.is_not(None))
    batch = UploadSessionItem.session_id
    return (
        select(
            N.id,
            N.created_at,
            N.project_id,
            N.category,
            N.read_at,
            N.seen_at,
            batch.label("batch"),
            func.coalesce(batch, N.target_id).label("target"),
            and_(true(), *conditions).label("matches"),
        )
        .select_from(N)
        .outerjoin(UploadSessionItem, UploadSessionItem.ingest_task_id == N.target_id)
        .where(
            N.recipient_user_id == caller.user_id,
            N.target_kind == "ingest_task",
            N.in_app_enabled.is_(True),
            N.created_at <= snapshot,
            N.deleted_at.is_(None),
            N.archived_at.is_(None),
            # A primary-key ownership lookup also avoids repeated scans of all
            # the user's tasks when a prepared plan underestimates inbox size.
            select(IngestTask.created_by).where(IngestTask.id == N.target_id).scalar_subquery()
            == caller.user_id,
            N.project_id.is_(None) | N.project_id.in_(caller.active_project_ids),
        )
        .subquery()
    )


async def upload_page(session, caller, snapshot, filters, offset, size, other_groups, summary_only):
    result = UploadPage()
    if not caller.is_active or not (
        caller.is_business_user or notification_reader._is_ops_viewer(caller)
    ):
        return result
    rows = _eligible(caller, snapshot, filters).c
    key = (rows.batch, rows.target, rows.project_id)
    # Counts for the bell include groups outside the current filter.
    groups = (
        select(
            func.max(case((rows.matches, 1), else_=0)).label("matched"),
            func.max(case((rows.read_at.is_(None), 1), else_=0)).label("unread"),
            func.max(case((rows.seen_at.is_(None), 1), else_=0)).label("unseen"),
        )
        .group_by(*key)
        .subquery()
        .c
    )
    total, unread, unseen = (
        await session.execute(
            select(func.sum(groups.matched), func.sum(groups.unread), func.sum(groups.unseen))
        )
    ).one()
    if total is None:
        return result
    result.total, result.unread, result.unseen = total, unread, unseen
    for category, project in await session.execute(
        select(rows.category, rows.project_id).distinct()
    ):
        result.categories.add(category)
        if project:
            result.projects.add(project)
    # No more than other_groups non-upload groups can precede this page.
    result.skipped = min(total, max(0, offset - other_groups))
    if summary_only or result.skipped == total:
        return result
    order = (rows.created_at.desc(), rows.id.desc())
    # Rank by the latest matching event, retaining all matching members of
    # each selected batch even when their timestamps span several pages.
    latest = (
        select(
            rows.id,
            rows.created_at,
            func.first_value(rows.id).over(partition_by=key, order_by=order).label("head"),
        )
        .where(rows.matches)
        .cte()
    )
    heads = (
        select(latest.c.id)
        .where(latest.c.id == latest.c.head)
        .order_by(latest.c.created_at.desc(), latest.c.id.desc())
        .offset(result.skipped)
        .limit(offset + size - result.skipped)
    )
    result.ids = list(
        await session.scalars(
            select(latest.c.id)
            .where(latest.c.head.in_(heads))
            .order_by(latest.c.created_at.desc(), latest.c.id.desc())
        )
    )
    return result
