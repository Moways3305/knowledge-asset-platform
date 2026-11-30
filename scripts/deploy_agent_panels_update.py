"""Deliver PR #247 using the existing same-schema, bounded-shutdown rollout."""

from pathlib import Path

import deploy_navigation_update as navigation

REVISION = "a0e0928d10a34ef8fb7dbc3b91ef618915e990ed"
VERSION = "v1.7.2"
BASELINE = "3caca683a38886ba491edf9352eb6499514bcad8"
BASELINE_VERSION = "v1.7.1"
SCHEMA = "0098_legacy_agent_sessions"


def configure():
    navigation.REVISION, navigation.VERSION = REVISION, VERSION
    navigation.BASELINE, navigation.BASELINE_VERSION = BASELINE, BASELINE_VERSION
    navigation.BASELINE_SCHEMA = navigation.SCHEMA = SCHEMA
    navigation.ENTRIES = navigation.delivery.read_record(
        Path(__file__).resolve().parents[1] / "release-notes" / "agent-conversation-panels.json"
    )
    # Ordinary full-table comparison preserves already-used sessions/actions.
    # The one-time 0096 -> 0098 migration proof must not run again here.
    navigation.configure()
    navigation.stage.RELEASE_TITLE = "知识维护 Agent 会话与按需侧栏"


if __name__ == "__main__":
    raise SystemExit(navigation.delivery.main(configure))
