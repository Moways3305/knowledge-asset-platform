"""Authenticated harness commands; persistence and execution live in services."""

import uuid

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Response
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.api.deps import get_caller_context
from app.db.session import get_db
from app.schemas.ai_workspace import (
    ActionDecision,
    ArtifactOut,
    ArtifactPatch,
    EventPage,
    MemoryEdit,
    MessageCreate,
    OptionsOut,
    ResumeCommand,
    RunOut,
    ScheduleCreate,
    ScheduleOut,
    SessionCreate,
    SessionDetail,
    SessionOut,
    SessionPatch,
)
from app.schemas.permission import CallerContext
from app.services import ai_workspace as service
from app.services import workspace_memory, workspace_schedules


class PrivateInputRoute(APIRoute):
    """Validation must not echo pasted personal information in error responses."""

    def get_route_handler(self):
        handler = super().get_route_handler()

        async def private_handler(request):
            try:
                return await handler(request)
            except RequestValidationError:
                raise HTTPException(
                    422, detail={"message": "输入格式或长度不符合要求，请检查后重试"}
                ) from None

        return private_handler


router = APIRouter(
    prefix="/api/v1/ai-workspace", tags=["ai-workspace"], route_class=PrivateInputRoute
)


@router.get("/options", response_model=OptionsOut)
async def options(
    caller: CallerContext = Depends(get_caller_context), session: AsyncSession = Depends(get_db)
):
    return await service.options(session, caller)


@router.get("/sessions", response_model=list[SessionOut])
async def sessions(
    caller: CallerContext = Depends(get_caller_context), session: AsyncSession = Depends(get_db)
):
    return await service.sessions(session, caller)


@router.post("/sessions", response_model=SessionOut, status_code=201)
async def create_session(
    body: SessionCreate,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
):
    return await service.create_session(session, caller, body)


@router.get("/sessions/{session_id}", response_model=SessionDetail)
async def detail(
    session_id: uuid.UUID,
    turns: int | None = Query(None, ge=1, le=50),
    first_run: uuid.UUID | None = None,
    older: bool = False,
    known: str = Query("", max_length=6000),
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
):
    return await service.detail(
        session, caller, session_id, turns=turns, first_run=first_run, older=older, known=known
    )


@router.patch("/sessions/{session_id}", response_model=SessionOut)
async def rename_session(
    session_id: uuid.UUID,
    body: SessionPatch,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
):
    return await service.rename_session(session, caller, session_id, body)


@router.delete("/sessions/{session_id}", status_code=204)
async def delete_session(
    session_id: uuid.UUID,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
):
    await service.delete_session(session, caller, session_id)
    return Response(status_code=204)


@router.post("/sessions/{session_id}/messages", response_model=RunOut, status_code=202)
async def send_message(
    session_id: uuid.UUID,
    body: MessageCreate,
    background: BackgroundTasks,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
):
    run = await service.start(session, caller, session_id, body)
    if run.status == "queued":
        background.add_task(
            service.execute, async_sessionmaker(session.bind, expire_on_commit=False), run.id
        )
    return run


@router.get("/sessions/{session_id}/events", response_model=EventPage)
async def events(
    session_id: uuid.UUID,
    after: int = Query(0, ge=0),
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
):
    return await service.events(session, caller, session_id, after)


@router.post("/sessions/{session_id}/runs/{run_id}/stop", response_model=RunOut)
async def stop(
    session_id: uuid.UUID,
    run_id: uuid.UUID,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
):
    return await service.stop(session, caller, session_id, run_id)


@router.patch("/sessions/{session_id}/artifacts/{artifact_id}", response_model=ArtifactOut)
async def edit_artifact(
    session_id: uuid.UUID,
    artifact_id: uuid.UUID,
    body: ArtifactPatch,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
):
    return await service.edit_artifact(session, caller, session_id, artifact_id, body)


@router.post("/sessions/{session_id}/runs/{run_id}/resume", response_model=RunOut, status_code=202)
async def resume(
    session_id: uuid.UUID,
    run_id: uuid.UUID,
    body: ResumeCommand,
    background: BackgroundTasks,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
):
    run = await service.resume(session, caller, session_id, run_id, body)
    if run.status == "queued":
        background.add_task(
            service.execute, async_sessionmaker(session.bind, expire_on_commit=False), run.id
        )
    return run


@router.post(
    "/sessions/{session_id}/runs/{run_id}/actions/{action_id}",
    response_model=RunOut,
    status_code=202,
)
async def decide_action(
    session_id: uuid.UUID,
    run_id: uuid.UUID,
    action_id: uuid.UUID,
    body: ActionDecision,
    background: BackgroundTasks,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
):
    run = await service.decide_action(session, caller, session_id, run_id, action_id, body)
    if run.status == "queued":
        background.add_task(
            service.execute, async_sessionmaker(session.bind, expire_on_commit=False), run.id
        )
    return run


@router.get("/memory", response_model=MemoryEdit)
async def get_memory(
    scope: str = Query("", max_length=80),
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
):
    service.require_actor(caller)
    return await workspace_memory.memory(session, caller, scope)


@router.patch("/memory", response_model=MemoryEdit)
async def save_memory(
    body: MemoryEdit,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
):
    service.require_actor(caller)
    return await workspace_memory.memory(session, caller, body.scope, body)


@router.post("/schedules", response_model=ScheduleOut, status_code=201)
async def create_schedule(
    body: ScheduleCreate,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
):
    return await workspace_schedules.create(session, caller, body)


@router.get("/schedules", response_model=list[ScheduleOut])
async def list_schedules(
    caller: CallerContext = Depends(get_caller_context), session: AsyncSession = Depends(get_db)
):
    service.require_actor(caller)
    return await workspace_schedules.listing(session, caller)


@router.delete("/schedules/{schedule_id}", status_code=204)
async def delete_schedule(
    schedule_id: uuid.UUID,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
):
    service.require_actor(caller)
    await workspace_schedules.remove(session, caller, schedule_id)
    return Response(status_code=204)
