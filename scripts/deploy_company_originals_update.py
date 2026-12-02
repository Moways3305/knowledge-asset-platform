"""Deploy the company original-preview changes on the completed v1.7.5 baseline."""

from pathlib import Path

import deploy_navigation_update as navigation

REVISION = "9c69dd18cb9f8591b283a8abef9afcceef8df211"
VERSION = "v1.7.6"
BASELINE = "90b2f607ad5929f270b64e3a32f57a5798d6b9e0"
BASELINE_VERSION = "v1.7.5"
SCHEMA = "0098_legacy_agent_sessions"


def configure():
    navigation.REVISION, navigation.VERSION = REVISION, VERSION
    navigation.BASELINE, navigation.BASELINE_VERSION = BASELINE, BASELINE_VERSION
    navigation.BASELINE_SCHEMA = navigation.SCHEMA = SCHEMA
    navigation.ENTRIES = navigation.delivery.read_record(
        Path(__file__).resolve().parents[1] / "release-notes" / "company-original-preview-for-consultants.json"
    )
    navigation.configure()
    navigation.stage.RELEASE_TITLE = "顾问直接预览公司知识库 L1–L4 原文"


if __name__ == "__main__":
    raise SystemExit(navigation.delivery.main(configure))
