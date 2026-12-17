"""Private, opt-in workspace memory and timed instructions."""

import sqlalchemy as sa

from alembic import op

revision = "0099_workspace_preferences"
down_revision = "0098_legacy_agent_sessions"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("ai_workspace_messages", sa.Column("event_seq", sa.Integer()))
    op.create_table(
        "ai_workspace_memories",
        sa.Column(
            "user_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
        ),
        sa.Column("role", sa.String(30), primary_key=True),
        sa.Column("scope", sa.String(80), primary_key=True),
        sa.Column("enabled", sa.Boolean(), nullable=False),
        sa.Column("history", sa.Boolean(), nullable=False),
        sa.Column("notes", sa.Text(), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
    )
    op.create_table(
        "ai_workspace_schedules",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "user_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column("role", sa.String(30), nullable=False),
        sa.Column("agent_key", sa.String(80)),
        sa.Column("model_ref", sa.String(200), nullable=False),
        sa.Column("context_key", sa.String(80)),
        sa.Column("instruction", sa.Text(), nullable=False),
        sa.Column("next_at", sa.DateTime(timezone=True)),
        sa.Column("interval_days", sa.Integer(), nullable=False),
        sa.Column("last_status", sa.String(30)),
        sa.Column("last_session_id", sa.Uuid()),
    )
    op.create_index("ix_workspace_due", "ai_workspace_schedules", ["next_at"])


def downgrade():
    op.drop_column("ai_workspace_messages", "event_seq")
    op.drop_table("ai_workspace_schedules")
    op.drop_table("ai_workspace_memories")
