"""Regression tests for period-scoped AI FinOps cost analytics engine and API."""

from __future__ import annotations

import json
import tempfile
import unittest
from datetime import date
from pathlib import Path
from uuid import uuid4

from fastapi.testclient import TestClient

from awb import api, archive, budget, collector, cost_analytics, db as db_mod, ingest, models, pricing, raw_archive


class CostAnalyticsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.db_path = self.root / "awb.db"
        self.db = db_mod.Database(self.db_path)
        self.db.initialize()
        archive.initialize(self.db)
        raw_archive.initialize(self.db)
        budget.invalidate_cache()
        pricing.invalidate_cache()
        cost_analytics.invalidate_cache()

        # Write deterministic pricing table with a tiered long-context model
        (self.root / "model-pricing.json").write_text(json.dumps({
            "schema_version": 2,
            "fx": {"usd_to_cny": 7.2, "source": "test", "updated_at": "2026-12-08T00:00:00Z"},
            "models": {
                "gemini-pro": {
                    "input_per_1m": 2.0,
                    "cached_input_per_1m": 0.2,
                    "cache_write_per_1m": 0.0,
                    "output_per_1m": 12.0,
                    "long_context_threshold": 200_000,
                    "long_context_input_per_1m": 4.0,
                    "long_context_cached_input_per_1m": 0.4,
                    "long_context_output_per_1m": 18.0,
                },
                "deepseek-flash": {
                    "input_per_1m": 0.5,
                    "cached_input_per_1m": 0.05,
                    "cache_write_per_1m": 0.0,
                    "output_per_1m": 1.5,
                },
            },
        }), encoding="utf-8")

        budget.save_budget_config(self.db, {
            "currency_display": "USD",
            "accounting_mode": "equivalent_api",
            "agent_settings": {
                "antigravity": {"billing_mode": "subscription", "monthly_fee_usd": 31.0},
                "hermes": {"billing_mode": "api", "monthly_fee_usd": 0.0},
                "codex": {"billing_mode": "subscription", "monthly_fee_usd": 20.0},
                "claude": {"billing_mode": "subscription", "monthly_fee_usd": 0.0},
            },
        })

        self.dev = str(uuid4())
        self.ag_src = str(uuid4())
        self.hm_src = str(uuid4())
        self.epoch = str(uuid4())
        with self.db.tx() as conn:
            conn.execute(
                "INSERT INTO devices(id,name,os,environment,token_hash,registered_at) VALUES(?,?,?,?,?,?)",
                (self.dev, "mini", "Darwin", "local", "h", "2026-12-01T00:00:00Z"),
            )
            conn.execute(
                "INSERT INTO sources(id,device_id,agent,profile,capability_json,created_at) VALUES(?,?,?,?,?,?)",
                (self.ag_src, self.dev, "antigravity", "default", json.dumps({"content_policy": "full_content"}), "2026-12-01T00:00:00Z"),
            )
            conn.execute(
                "INSERT INTO sources(id,device_id,agent,profile,capability_json,created_at) VALUES(?,?,?,?,?,?)",
                (self.hm_src, self.dev, "hermes", "default", json.dumps({"content_policy": "full_content"}), "2026-12-01T00:00:00Z"),
            )

        obs = {"observed_at": "2026-12-08T01:00:00Z", "adapter_version": "test", "source_locator": {"kind": "source_cursor", "value": "loc"}}
        entries = []
        seq = 0

        def add(ev):
            nonlocal seq
            seq += 1
            entries.append({"seq": seq, "observation": obs, "event": ev})

        # Sessions: s-human (interactive), s-bg (subagent/internal), s-prev (previous period)
        add(collector.make_event(
            self.ag_src, "s-human", "session.observed", "session", "1", 0, "2026-12-07T02:00:00Z",
            {"title": "Heavy Architecture Review", "cwd": "/tmp", "created_at": "2026-12-07T02:00:00Z", "session_source": "desktop"},
            self.dev, None,
        ))
        add(collector.make_event(
            self.ag_src, "s-bg", "session.observed", "session", "1", 0, "2026-12-08T02:00:00Z",
            {"title": "Background Subagent Job", "cwd": "/tmp", "created_at": "2026-12-08T02:00:00Z", "session_source": "subagent", "parent_session_id": "s-human"},
            self.dev, None,
        ))
        add(collector.make_event(
            self.hm_src, "s-prev", "session.observed", "session", "1", 0, "2026-12-05T02:00:00Z",
            {"title": "Prev Period Task", "cwd": "/tmp", "created_at": "2026-12-05T02:00:00Z", "session_source": "desktop"},
            self.dev, None,
        ))

        # Previous 2-day period (Dec 5 - Dec 6): 1M input (500k fresh + 500k cached), 100k output on deepseek-flash
        add(collector.make_event(
            self.hm_src, "s-prev", "usage.observed", "u-prev", "1", 1, "2026-12-05T03:00:00Z",
            {
                "usage_key": "u-prev",
                "quantity_semantics": "aggregate",
                "coverage_scope": "session_model",
                "model": "deepseek-flash",
                "input_tokens": 500_000,
                "cached_input_tokens": 500_000,
                "cache_read_tokens": 500_000,
                "cache_write_tokens": 0,
                "output_tokens": 100_000,
                "total_tokens": 1_100_000,
                "api_call_count": 4,
                "first_seen": "2026-12-05T02:00:00Z",
                "last_seen": "2026-12-05T03:00:00Z",
            },
            self.dev, None,
        ))

        # Current 2-day period (Dec 7 - Dec 8):
        # 1) Long-context request (>200k prompt: 250k fresh + 50k cached = 300k input, 10k output) on gemini-pro
        add(collector.make_event(
            self.ag_src, "s-human", "usage.observed", "step:1", "1", 1, "2026-12-07T03:00:00Z",
            {
                "usage_key": "antigravity_request",
                "quantity_semantics": "incremental",
                "coverage_scope": "request",
                "model": "gemini-pro",
                "source_time": "2026-12-07T03:00:00Z",
                "input_tokens": 250_000,
                "cached_input_tokens": 50_000,
                "cache_creation_tokens": 0,
                "output_tokens": 10_000,
                "total_tokens": 310_000,
                "api_call_count": 1,
            },
            self.dev, None,
        ))
        # 2) Background subagent request on gemini-pro (50k fresh + 100k cached = 150k <= 200k, 5k output)
        add(collector.make_event(
            self.ag_src, "s-bg", "usage.observed", "step:2", "1", 2, "2026-12-08T03:00:00Z",
            {
                "usage_key": "antigravity_request",
                "quantity_semantics": "incremental",
                "coverage_scope": "request",
                "model": "gemini-pro",
                "source_time": "2026-12-08T03:00:00Z",
                "input_tokens": 50_000,
                "cached_input_tokens": 100_000,
                "cache_creation_tokens": 0,
                "output_tokens": 5_000,
                "total_tokens": 155_000,
                "api_call_count": 1,
            },
            self.dev, None,
        ))
        # 3) Unpriced model row in current period
        add(collector.make_event(
            self.ag_src, "s-bg", "usage.observed", "step:3", "1", 3, "2026-12-08T04:00:00Z",
            {
                "usage_key": "antigravity_request",
                "quantity_semantics": "incremental",
                "coverage_scope": "request",
                "model": "mystery-unpriced-v1",
                "source_time": "2026-12-08T04:00:00Z",
                "input_tokens": 10_000,
                "cached_input_tokens": 0,
                "cache_creation_tokens": 0,
                "output_tokens": 2_000,
                "total_tokens": 12_000,
                "api_call_count": 1,
            },
            self.dev, None,
        ))

        batch = models.Batch(batch_id=uuid4(), collector_id=self.dev, outbox_epoch=self.epoch, entries=entries, min_unacked_seq=1)
        ingest.receive_batch(self.db, self.dev, batch)

    def tearDown(self):
        budget.invalidate_cache()
        pricing.invalidate_cache()
        cost_analytics.invalidate_cache()
        self.tmp.cleanup()

    def test_prorated_subscription_across_month_boundary(self):
        # 2 days in Dec (31 days): $31/mo -> $2.00 exact
        self.assertAlmostEqual(
            cost_analytics._prorated_subscription_usd(31.0, date(2026, 12, 7), date(2026, 12, 8)),
            2.0, places=6,
        )
        # 1 full Nov (30d) + 15 days of Dec (31d)
        expected = 30.0 + 30.0 * (15.0 / 31.0)
        self.assertAlmostEqual(
            cost_analytics._prorated_subscription_usd(30.0, date(2026, 11, 1), date(2026, 12, 15)),
            expected, places=6,
        )

    def test_five_part_structure_pop_bridge_kind_hotspots_and_api_endpoint(self):
        res = cost_analytics.cost_analytics(self.db, "2026-12-07", "2026-12-08", "Asia/Shanghai")

        # Range & granularity
        self.assertEqual(res["range"]["days"], 2)
        self.assertEqual(res["range"]["prev_start"], "2026-12-05")
        self.assertEqual(res["range"]["prev_end"], "2026-12-06")
        self.assertEqual(res["range"]["granularity"], "day")

        # Exact expected spend in current period:
        # Row 1 (long-context): 0.25M*4 + 0.05M*0.4 + 0.01M*18 = 1.0 + 0.02 + 0.18 = $1.20
        #   Base tier would be: 0.25M*2 + 0.05M*0.2 + 0.01M*12 = 0.5 + 0.01 + 0.12 = $0.63
        #   Long-context premium = $1.20 - $0.63 = $0.57
        # Row 2 (normal tier): 0.05M*2 + 0.10M*0.2 + 0.005M*12 = 0.10 + 0.02 + 0.06 = $0.18
        # Total current API spend = $1.38
        self.assertAlmostEqual(res["summary"]["api_spend_usd"], 1.38, places=4)
        self.assertAlmostEqual(res["summary"]["long_context_premium_usd"], 0.57, places=4)
        self.assertEqual(res["summary"]["long_context_requests"], 1)
        self.assertEqual(res["summary"]["unpriced_models"], ["mystery-unpriced-v1"])

        # Five-part cost structure sums exactly to api_spend_usd
        part_sum = sum(item["usd"] for item in res["cost_structure"]["items"])
        self.assertAlmostEqual(part_sum, res["summary"]["api_spend_usd"], places=4)

        # Period-over-period Volume + Rate/Mix bridge identity:
        # Prev spend: 0.5M*0.5 + 0.5M*0.05 + 0.1M*1.5 = 0.25 + 0.025 + 0.15 = $0.425
        comp = res["comparison"]
        self.assertAlmostEqual(comp["prev_api_spend_usd"], 0.425, places=4)
        self.assertAlmostEqual(
            comp["volume_effect_usd"] + comp["rate_mix_effect_usd"],
            comp["api_delta_usd"],
            places=3,
        )

        # Human vs background attribution
        self.assertAlmostEqual(res["kind_breakdown"]["interactive"]["spend_usd"], 1.20, places=4)
        self.assertAlmostEqual(res["kind_breakdown"]["internal"]["spend_usd"], 0.18, places=4)

        # Top sessions ordering & Pareto share
        self.assertEqual(len(res["top_sessions"]), 2)
        self.assertEqual(res["top_sessions"][0]["native_id"], "s-human")
        self.assertAlmostEqual(res["top_sessions"][0]["spend_usd"], 1.20, places=4)
        self.assertAlmostEqual(res["summary"]["top10_session_share_pct"], 100.0, places=2)

        # Prorated subscription ROI for antigravity ($31/mo over 2 days of Dec = $2.00 vs $1.38 API)
        ag = res["agents"]["antigravity"]
        self.assertAlmostEqual(ag["subscription_prorated_usd"], 2.0, places=4)
        self.assertEqual(ag["recommendation"], "api_cheaper")

        # Insights should flag unpriced coverage (12k / 477k = 2.5% >= 1%) and low-cache session (s-human: 50k/300k=16.7%)
        insight_ids = {i["id"] for i in res["insights"]}
        self.assertIn("unpriced_coverage", insight_ids)
        self.assertIn("low_cache_sessions", insight_ids)

        # HTTP endpoint works with agent filter
        app = api.create_app(db_path=self.db_path)
        with TestClient(app) as client:
            r = client.get("/v1/mvp/cost/analytics", params={
                "day": "2026-12-07", "through": "2026-12-08", "tz": "Asia/Shanghai", "agent": "antigravity",
            })
            self.assertEqual(r.status_code, 200)
            body = r.json()
            self.assertAlmostEqual(body["summary"]["api_spend_usd"], 1.38, places=4)
            self.assertEqual(body["range"]["agent"], "antigravity")


if __name__ == "__main__":
    unittest.main()
