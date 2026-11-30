"""Exercise the PR #247 profile against the production inventory fixtures."""

import unittest
from unittest.mock import patch

import deploy_agent_panels_update as release
import test_composer_agent_production_update as previous


class AgentPanelDelivery(unittest.TestCase):
    def test_only_completed_composer_release_can_proceed_to_build(self):
        # Reuse the previous rollout's actual inventory, SQL and Docker fixtures.
        with patch.object(previous, "release", release):
            flow = previous.ComposerAgentDelivery()
            self.addCleanup(flow.doCleanups)
            flow.setUp()
            stage, fixture = flow.stage, flow.fixture
            self.assertEqual(
                stage.validate_inventory(fixture.runner, fixture.inventory), fixture.old
            )
            self.assertEqual(stage.REVISION, "a0e0928d10a34ef8fb7dbc3b91ef618915e990ed")
            self.assertEqual(stage.VERSION, "v1.7.2")
            self.assertEqual(stage.BASELINE, "3caca683a38886ba491edf9352eb6499514bcad8")
            self.assertEqual(stage.BASELINE_VERSION, "v1.7.1")
            self.assertEqual(stage.BASELINE_SCHEMA, "0098_legacy_agent_sessions")
            self.assertEqual(stage.SCHEMA, stage.BASELINE_SCHEMA)
            self.assertIn("智能体选项", stage.RELEASE_ENTRIES[0]["text"])
            for revision, version, reason in (
                (stage.BASELINE, "v1.7.0", "unsupported_baseline"),
                (stage.REVISION, stage.VERSION, "release_already_deployed"),
            ):
                fixture.save(
                    fixture.root / "current-release.json",
                    {**flow.record, "revision": revision, "version": version},
                )
                with self.subTest(reason=reason), self.assertRaisesRegex(RuntimeError, reason):
                    inventory = fixture.inventory.parent / reason
                    inventory.mkdir()
                    stage.validate_inventory(fixture.runner, inventory)
            fixture.runner.execute.assert_not_called()
