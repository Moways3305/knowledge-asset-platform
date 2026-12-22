"""Count upload states in SQL and load only candidates that can enter a merged page."""

from datetime import timedelta

from sqlalchemy import case, func, select

from app.models.ingest import IngestTask as Task
from app.models.review import ReviewTask
from app.services.ingest_review_state import effective_status_expression

MY = ("pending_confirmation", "failed", "rejected", "waiting_review")
RUNNING = ("pending", "processing")


async def upload_candidates(session, caller, now, start, end, offset, sizes):
    status = effective_status_expression()
    pending = (
        select(Task.id)
        .outerjoin(ReviewTask, ReviewTask.source_ingest_task_id == Task.id)
        .where(
            Task.created_by == caller.user_id,
            Task.result_asset_id.is_(None),
            Task.status.in_((*MY, *RUNNING)),
            Task.cancel_requested.is_(False),
            status.in_((*MY, *RUNNING)),
        )
    )
    counts = dict(
        (
            await session.execute(
                pending.with_only_columns(status, func.count(Task.id)).group_by(status)
            )
        ).all()
    )
    completed = select(Task).where(
        Task.created_by == caller.user_id,
        Task.status.in_(("completed", "duplicate_skipped")),
        Task.updated_at >= start,
        Task.updated_at < end,
    )
    totals = (
        sum(counts.get(k, 0) for k in MY),
        sum(counts.get(k, 0) for k in RUNNING),
        await session.scalar(completed.with_only_columns(func.count(Task.id))) or 0,
    )
    # At most sizes[i] non-upload items can precede a page. Earlier upload
    # rows cannot reach the page in any merge, even for deep offsets.
    skips = [min(total, max(0, offset - other)) for total, other in zip(totals, sizes, strict=True)]
    priority = case(
        ((status == "failed") | (Task.created_at <= now - timedelta(days=1)), 0),
        (
            status.in_(("pending_confirmation", "rejected"))
            | (Task.created_at <= now - timedelta(hours=8)),
            1,
        ),
        else_=2,
    )
    rank = case(
        {"failed": 0, "pending_confirmation": 1, "processing": 2, "pending": 3},
        value=status,
        else_=9,
    )
    order = (priority, rank, Task.created_at, Task.id)
    ids = set()
    for i, states in enumerate((MY, RUNNING)):
        if totals[i] > skips[i]:
            ids.update(
                await session.scalars(
                    pending.where(status.in_(states))
                    .order_by(*order)
                    .offset(skips[i])
                    .limit(offset + 20 - skips[i])
                )
            )
    # The top five are independent of the requested page and favor waiting time.
    priority_ids = set()
    if totals[0] > 20 or skips[0]:
        priority_ids.update(
            await session.scalars(
                pending.where(status.in_(MY))
                .order_by(priority, Task.created_at, rank, Task.id)
                .limit(5)
            )
        )
    done = []
    if totals[2] > skips[2]:
        done = list(
            await session.scalars(
                completed.order_by(Task.updated_at.desc(), Task.id.desc())
                .offset(skips[2])
                .limit(offset + 20 - skips[2])
            )
        )
    actions = totals[0] - counts.get("waiting_review", 0)
    return ids, priority_ids, done, totals, skips, actions
