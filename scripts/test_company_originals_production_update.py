"""Verify the PR #251 release identity and same-schema upgrade on a managed fixture."""

import json
from pathlib import Path
import unittest
from unittest.mock import patch

import deploy_company_originals_update as release
import test_composer_agent_production_update as previous


class CompanyOriginalsDelivery(unittest.TestCase):
    def setUp(self):
        profile = patch.object(previous, "release", release)
        profile.start()
        self.addCleanup(profile.stop)
        self.flow = previous.ComposerAgentDelivery()
        self.addCleanup(self.flow.doCleanups)
        self.flow.setUp()

    def test_release_identity_and_schema(self):
        stage, fixture = self.flow.stage, self.flow.fixture
        self.assertEqual(stage.validate_inventory(fixture.runner, fixture.inventory), fixture.old)
        self.assertEqual((stage.BASELINE_VERSION, stage.BASELINE), (
            "v1.7.5", "90b2f607ad5929f270b64e3a32f57a5798d6b9e0"
        ))
        self.assertEqual((stage.VERSION, stage.REVISION), (
            "v1.7.6", "9c69dd18cb9f8591b283a8abef9afcceef8df211"
        ))
        self.assertEqual(stage.SCHEMA, "0098_legacy_agent_sessions")
        self.assertEqual(stage.BASELINE_SCHEMA, stage.SCHEMA)
        self.assertIs(stage.StageRuntime, release.navigation.NavigationRuntime)
        self.assertIs(stage.table_snapshot, release.navigation.cutover.table_snapshot)
        notes = Path(__file__).resolve().parents[1] / "release-notes" / "company-original-preview-for-consultants.json"
        self.assertEqual(stage.RELEASE_ENTRIES, json.loads(notes.read_text(encoding="utf-8")))
        fixture.runner.execute.assert_not_called()

    def test_baseline_and_recovery_guards(self):
        self.flow.test_older_unknown_wrong_version_and_duplicate_releases_are_rejected()
        self.flow.test_recovery_requires_saved_baseline_and_exact_target_manifest()
