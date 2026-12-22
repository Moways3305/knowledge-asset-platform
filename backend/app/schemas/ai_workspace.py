import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.core.personal_information import redact_personal_information


class Command(BaseModel):
    model_config = ConfigDict(extra="forbid")


class SessionCreate(Command):
    request_id: uuid.UUID
    agent_key: Literal["knowledge-maintenance"] | None = None
    title: str = Field(default="新会话", min_length=1, max_length=120)

    @field_validator("title")
    @classmethod
    def clean(cls, value):
        return redact_personal_information(value.strip()) or "新会话"


class SessionPatch(Command):
    title: str = Field(min_length=1, max_length=120)

    @field_validator("title")
    @classmethod
    def clean(cls, value):
        return redact_personal_information(value.strip()) or "新会话"


class MessageCreate(Command):
    request_id: uuid.UUID
    content: str = Field(min_length=1, max_length=32000)
    model_ref: str = Field(min_length=1, max_length=200)
    context_key: str | None = Field(default=None, max_length=80)

    @field_validator("content")
    @classmethod
    def clean(cls, value):
        value = redact_personal_information(value.strip())
        if not value:
            raise ValueError("请输入任务内容")
        return value


class ResumeCommand(Command):
    request_id: uuid.UUID
    content: str | None = Field(default=None, max_length=32000)

    @field_validator("content")
    @classmethod
    def clean(cls, value):
        return redact_personal_information(value.strip()) or None if value is not None else None


class ActionDecision(Command):
    request_id: uuid.UUID
    decision: Literal["approve", "reject"]


class ArtifactPatch(Command):
    title: str = Field(min_length=1, max_length=120)
    content: str = Field(max_length=160000)
    expected_revision: int = Field(ge=1)

    @field_validator("title", "content")
    @classmethod
    def clean(cls, value):
        return redact_personal_information(value)


class SessionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    title: str
    agent_key: Literal["knowledge-maintenance"] | None = None
    created_at: datetime
    updated_at: datetime


class MessageOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    run_id: uuid.UUID
    role: Literal["user", "assistant"]
    content: str
    created_at: datetime


class PendingAction(BaseModel):
    id: uuid.UUID
    tool: str
    label: str
    summary: str
    arguments: dict


class RunUsage(BaseModel):
    calls: int = 0
    retries: int = 0
    duration_ms: int = 0
    prompt_tokens: int = 0
    completion_tokens: int = 0
    priced_calls: int = 0
    cost_cny: float = 0
    metered_calls: int = 0


class RunOut(BaseModel):
    usage: RunUsage = Field(default_factory=RunUsage)
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    status: Literal[
        "queued", "running", "completed", "failed", "stopped", "waiting", "awaiting_confirmation"
    ]
    model_ref: str
    context_key: str | None
    error_code: str | None
    pending_action: PendingAction | None = None
    waiting_reason: str | None = None
    step_count: int = 0
    max_steps: int = 24
    created_at: datetime
    finished_at: datetime | None


class ArtifactOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    run_id: uuid.UUID
    title: str
    content: str
    revision: int
    created_at: datetime
    updated_at: datetime


class ActionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    run_id: uuid.UUID
    tool: str
    label: str
    status: str
    summary: str
    observation: dict
    created_at: datetime
    updated_at: datetime


class TranscriptWindow(BaseModel):
    run_ids: list[uuid.UUID]
    revisions: list[str]
    has_older: bool


class SessionDetail(BaseModel):
    window: TranscriptWindow | None = None
    session: SessionOut
    messages: list[MessageOut]
    runs: list[RunOut]
    artifacts: list[ArtifactOut]
    actions: list[ActionOut] = Field(default_factory=list)


class EventOut(BaseModel):
    id: int
    run_id: uuid.UUID
    type: str
    label: str
    created_at: datetime


class EventPage(BaseModel):
    events: list[EventOut]
    cursor: int


class ModelOption(BaseModel):
    model_ref: str
    display_name: str
    is_default: bool


class ContextOption(BaseModel):
    key: str
    label: str


class ToolOption(BaseModel):
    key: str
    label: str
    description: str


class AgentOption(BaseModel):
    key: str
    label: str
    description: str
    tools: list[ToolOption]


class OptionsOut(BaseModel):
    models: list[ModelOption]
    contexts: list[ContextOption]
    tools: list[ToolOption]
    agents: list[AgentOption] = Field(default_factory=list)


class MemoryEdit(Command):
    scope: str = Field(default="", max_length=80)
    enabled: bool
    history: bool = False
    notes: str = Field(max_length=2000)
    revision: int = Field(ge=0)


class ScheduleCreate(MessageCreate):
    agent_key: Literal["knowledge-maintenance"] | None = None
    next_at: datetime
    interval_days: Literal[0, 1, 7] = 0


class ScheduleOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    context_key: str | None
    instruction: str
    next_at: datetime | None
    interval_days: int
    last_status: str | None
    last_session_id: uuid.UUID | None

    @field_validator("next_at")
    @classmethod
    def normalize_time(cls, value):
        from datetime import timezone

        return value.replace(tzinfo=timezone.utc) if value and not value.tzinfo else value
