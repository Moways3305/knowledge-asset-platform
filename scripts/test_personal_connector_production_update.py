"""Exercise the v1.7.6 to v1.7.7 release with the managed inventory fixture."""

import json
import unittest
from pathlib import Path
from unittest.mock import patch

import deploy_personal_connector_update as release
import test_composer_agent_production_update as previous


class PersonalConnectorDelivery(unittest.TestCase):
    def setUp(self):
        profile = patch.object(previous, "release", release)
        profile.start()
        self.addCleanup(profile.stop)
        self.flow = previous.ComposerAgentDelivery()
        self.addCleanup(self.flow.doCleanups)
        self.flow.setUp()

    def test_release_profile_matches_verified_baseline_and_launcher(self):
        stage, fixture = self.flow.stage, self.flow.fixture
        self.assertEqual(stage.validate_inventory(fixture.runner, fixture.inventory), fixture.old)
        self.assertEqual((stage.BASELINE_VERSION, stage.BASELINE), (
            "v1.7.6", "9c69dd18cb9f8591b283a8abef9afcceef8df211",
        ))
        self.assertEqual((stage.VERSION, stage.REVISION), (
            "v1.7.7", "2b42e97f547b6eb567adcea4f4043bedaae1232d",
        ))
        self.assertEqual(stage.BASELINE_SCHEMA, "0098_legacy_agent_sessions")
        self.assertEqual(stage.SCHEMA, stage.BASELINE_SCHEMA)
        root = Path(__file__).resolve().parents[1]
        notes = json.loads((root / "release-notes/personal-connector.json").read_text(encoding="utf-8"))
        self.assertEqual(stage.RELEASE_ENTRIES, notes)
        launcher = (root / "scripts/launch_pinned_patch.sh").read_text(encoding="utf-8")
        case = launcher.split("  personal-connector)", 1)[1].split(";;", 1)[0]
        self.assertIn("deploy_personal_connector_update.py", case)
        self.assertIn(f"KAP_REVISION={stage.REVISION}", case)
        fixture.runner.execute.assert_not_called()

    def test_baseline_and_recovery_guards(self):
        self.flow.test_older_unknown_wrong_version_and_duplicate_releases_are_rejected()
        self.flow.test_recovery_requires_saved_baseline_and_exact_target_manifest()
