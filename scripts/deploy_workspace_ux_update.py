"""Deploy the merged workspace and archive changes on the completed v1.7.4 baseline."""

from pathlib import Path

import deploy_navigation_update as navigation

REVISION = "90b2f607ad5929f270b64e3a32f57a5798d6b9e0"
VERSION = "v1.7.5"
BASELINE = "8ecd00e1b1643263a2e44bfa81e531ad4ce560ab"
BASELINE_VERSION = "v1.7.4"
SCHEMA = "0098_legacy_agent_sessions"


def configure():
    navigation.REVISION, navigation.VERSION = REVISION, VERSION
    navigation.BASELINE, navigation.BASELINE_VERSION = BASELINE, BASELINE_VERSION
    navigation.BASELINE_SCHEMA = navigation.SCHEMA = SCHEMA
    navigation.ENTRIES = navigation.delivery.read_record(
        Path(__file__).resolve().parents[1] / "release-notes" / "workspace-ux.json"
    )
    navigation.configure()
    navigation.stage.RELEASE_TITLE = "全站界面优化与七天日志归档"


if __name__ == "__main__":
    raise SystemExit(navigation.delivery.main(configure))
