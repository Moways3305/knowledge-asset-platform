"""Deploy the merged product motion changes on the completed v1.7.3 baseline."""

from pathlib import Path

import deploy_navigation_update as navigation

REVISION = "8ecd00e1b1643263a2e44bfa81e531ad4ce560ab"
VERSION = "v1.7.4"
BASELINE = "87a4b66e3f3a4582357be087920f8fa8771ef5c7"
BASELINE_VERSION = "v1.7.3"
SCHEMA = "0098_legacy_agent_sessions"


def configure():
    navigation.REVISION, navigation.VERSION = REVISION, VERSION
    navigation.BASELINE, navigation.BASELINE_VERSION = BASELINE, BASELINE_VERSION
    navigation.BASELINE_SCHEMA = navigation.SCHEMA = SCHEMA
    navigation.ENTRIES = navigation.delivery.read_record(
        Path(__file__).resolve().parents[1] / "release-notes" / "product-motion.json"
    )
    navigation.configure()
    navigation.stage.RELEASE_TITLE = "资料预览、上传、通知与 AI 工作空间动效"


if __name__ == "__main__":
    raise SystemExit(navigation.delivery.main(configure))
