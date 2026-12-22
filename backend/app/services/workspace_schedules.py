"""Explicit user schedules. Atomically enqueue each occurrence with its next due time."""

import uuid
from datetime import timedelta

from fastapi import HTTPException
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError

from app.db.utils import as_utc, utc_now
from app.models.ai_workspace import WorkspaceSchedule, WorkspaceSession
from app.schemas.ai_workspace import MessageCreate, ScheduleOut
from app.services import workspace_tools
from app.services.maintenance_access import actor_context


def owner(caller):
    return (
        WorkspaceSchedule.user_id == caller.user_id,
        WorkspaceSchedule.role == caller.active_company_role,
    )


async def create(session, caller, command):
    from app.services import ai_workspace as service

    service.require_actor(caller)
    if command.next_at.tzinfo is None or as_utc(command.next_at) <= utc_now():
        raise service.denied(422, "请选择未来的执行时间")
    if command.agent_key and not command.context_key:
        raise service.denied(422, "请选择知识库")
    if command.context_key:
        await workspace_tools.check_context(session, caller, command.context_key)
    if isinstance(
        await service.resolve_generation_llm_client(session, model_ref=command.model_ref),
        service.NullLLMClient,
    ):
        raise service.denied(409, "所选模型不可用")
    existing = await session.get(WorkspaceSchedule, command.request_id)
    if existing:
        if (
            existing.user_id,
            existing.role,
            existing.instruction,
            existing.model_ref,
            existing.agent_key,
            existing.context_key,
            existing.interval_days,
            as_utc(existing.next_at),
        ) != (
            caller.user_id,
            caller.active_company_role,
            command.content,
            command.model_ref,
            command.agent_key,
            command.context_key,
            command.interval_days,
            as_utc(command.next_at),
        ):
            raise service.denied(409, "任务标识已使用")
        return existing
    row = WorkspaceSchedule(
        id=command.request_id,
        user_id=caller.user_id,
        role=caller.active_company_role,
        instruction=command.content,
        model_ref=command.model_ref,
        context_key=command.context_key,
        agent_key=command.agent_key,
        next_at=as_utc(command.next_at),
        interval_days=command.interval_days,
    )
    session.add(row)
    try:
        await session.commit()
    except IntegrityError:
        await session.rollback()
        raise service.denied(409, "定时任务已提交，请重新查看列表") from None
    return row


async def listing(session, caller):
    # An outer join also masks dangling links left by older deployments.
    rows = await session.execute(
        select(WorkspaceSchedule, WorkspaceSession.id)
        .outerjoin(
            WorkspaceSession,
            (WorkspaceSession.id == WorkspaceSchedule.last_session_id)
            & (WorkspaceSession.user_id == WorkspaceSchedule.user_id)
            & (WorkspaceSession.role == WorkspaceSchedule.role),
        )
        .where(*owner(caller))
        .order_by(WorkspaceSchedule.next_at.asc().nullslast(), WorkspaceSchedule.id)
    )
    return [
        ScheduleOut.model_validate(schedule).model_copy(update={"last_session_id": session_id})
        for schedule, session_id in rows
    ]


async def remove(session, caller, schedule_id):
    changed = await session.execute(
        delete(WorkspaceSchedule).where(*owner(caller), WorkspaceSchedule.id == schedule_id)
    )
    if not changed.rowcount:
        raise HTTPException(404)
    await session.commit()


async def enqueue_due(maker):
    from app.services import ai_workspace as service

    now = utc_now()
    for _ in range(10):
        async with maker() as session:
            row = await session.scalar(
                select(WorkspaceSchedule)
                .where(WorkspaceSchedule.next_at <= now)
                .order_by(WorkspaceSchedule.next_at, WorkspaceSchedule.id)
                .limit(1)
                .with_for_update(skip_locked=True)
            )
            if not row:
                break
            due = as_utc(row.next_at)
            try:
                async with session.begin_nested():
                    caller = await actor_context(session, row.user_id, row.role)
                    service.require_actor(caller)
                    session_id = uuid.uuid5(row.id, due.isoformat())
                    session.add(
                        WorkspaceSession(
                            id=session_id,
                            user_id=row.user_id,
                            role=row.role,
                            agent_key=row.agent_key,
                            title="定时任务 · " + row.instruction[:42],
                        )
                    )
                    await session.flush()
                    command = MessageCreate(
                        request_id=uuid.uuid5(session_id, "run"),
                        content=row.instruction,
                        context_key=row.context_key,
                        model_ref=row.model_ref,
                    )
                    await service.start(session, caller, session_id, command, scheduled=True)
            except HTTPException:
                row.last_status = "paused"
                row.next_at = None
            else:
                row.last_status = "submitted"
                row.last_session_id = session_id
                # Skip missed periods after outages rather than sending a burst.
                row.next_at = None
                if row.interval_days:
                    interval = timedelta(days=row.interval_days)
                    row.next_at = due + ((now - due) // interval + 1) * interval
            await session.commit()
