"""Deploy PR #248 from the completed v1.7.2 release."""

from pathlib import Path

import deploy_navigation_update as navigation

REVISION = "87a4b66e3f3a4582357be087920f8fa8771ef5c7"
VERSION = "v1.7.3"
BASELINE = "a0e0928d10a34ef8fb7dbc3b91ef618915e990ed"
BASELINE_VERSION = "v1.7.2"
SCHEMA = "0098_legacy_agent_sessions"


def configure():
    navigation.REVISION, navigation.VERSION = REVISION, VERSION
    navigation.BASELINE, navigation.BASELINE_VERSION = BASELINE, BASELINE_VERSION
    navigation.BASELINE_SCHEMA = navigation.SCHEMA = SCHEMA
    navigation.ENTRIES = navigation.delivery.read_record(
        Path(__file__).resolve().parents[1] / "release-notes" / "maintenance-run-counts.json"
    )
    navigation.configure()
    navigation.stage.RELEASE_TITLE = "巡检记录计数与通知文案修正"


if __name__ == "__main__":
    raise SystemExit(navigation.delivery.main(configure))
