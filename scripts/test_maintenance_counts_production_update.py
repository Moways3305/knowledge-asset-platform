"""Check the pinned rollout against the managed production inventory fixture."""

import json
from pathlib import Path
import unittest
from unittest.mock import patch

import deploy_maintenance_counts_update as release
import test_composer_agent_production_update as previous


class MaintenanceCountsDelivery(unittest.TestCase):
    def setUp(self):
        profile = patch.object(previous, "release", release)
        profile.start()
        self.addCleanup(profile.stop)
        self.flow = previous.ComposerAgentDelivery()
        self.addCleanup(self.flow.doCleanups)
        self.flow.setUp()

    def test_release_identity_notes_and_schema(self):
        stage, fixture = self.flow.stage, self.flow.fixture
        self.assertEqual(stage.validate_inventory(fixture.runner, fixture.inventory), fixture.old)
        self.assertEqual((stage.REVISION, stage.VERSION), (
            "87a4b66e3f3a4582357be087920f8fa8771ef5c7", "v1.7.3"
        ))
        self.assertEqual((stage.BASELINE, stage.BASELINE_VERSION), (
            "a0e0928d10a34ef8fb7dbc3b91ef618915e990ed", "v1.7.2"
        ))
        self.assertEqual(stage.BASELINE_SCHEMA, "0098_legacy_agent_sessions")
        self.assertEqual(stage.SCHEMA, stage.BASELINE_SCHEMA)
        notes = Path(__file__).resolve().parents[1] / "release-notes" / "maintenance-run-counts.json"
        self.assertEqual(stage.RELEASE_ENTRIES, json.loads(notes.read_text(encoding="utf-8")))
        self.assertIs(stage.StageRuntime, release.navigation.NavigationRuntime)
        self.assertIs(stage.table_snapshot, release.navigation.cutover.table_snapshot)
        fixture.runner.execute.assert_not_called()

    def test_rejected_baselines_and_recovery(self):
        self.flow.test_older_unknown_wrong_version_and_duplicate_releases_are_rejected()
        self.flow.test_recovery_requires_saved_baseline_and_exact_target_manifest()
