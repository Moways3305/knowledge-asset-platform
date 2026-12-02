"""Deploy the personal connector and interaction updates from the v1.7.6 baseline."""

from pathlib import Path

import deploy_navigation_update as navigation

REVISION = "2b42e97f547b6eb567adcea4f4043bedaae1232d"
VERSION = "v1.7.7"
BASELINE = "9c69dd18cb9f8591b283a8abef9afcceef8df211"
BASELINE_VERSION = "v1.7.6"
SCHEMA = "0098_legacy_agent_sessions"


def configure():
    navigation.REVISION, navigation.VERSION = REVISION, VERSION
    navigation.BASELINE, navigation.BASELINE_VERSION = BASELINE, BASELINE_VERSION
    navigation.BASELINE_SCHEMA = navigation.SCHEMA = SCHEMA
    notes = Path(__file__).resolve().parents[1] / "release-notes" / "personal-connector.json"
    navigation.ENTRIES = navigation.delivery.read_record(notes)
    navigation.configure()
    navigation.stage.RELEASE_TITLE = "个人连接器权限与知识库操作体验更新"


if __name__ == "__main__":
    raise SystemExit(navigation.delivery.main(configure))
