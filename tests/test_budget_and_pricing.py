"""Comprehensive tests for effective-date pricing, long-context tiers,
official pricing sync, budget configuration/status, and FastAPI endpoints.
"""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from awb import (
    activity_projection,
    archive,
    archive_views,
    budget,
    pricing,
    pricing_sync,
    query_model,
    raw_archive,
    session_catalog,
    usage_projection,
)
from awb.api import create_app
from awb.auth import token_hash
from awb.db import Database


class BudgetAndPricingTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.prev_cache = os.environ.get('AWB_QUERY_CACHE_DIR')
        os.environ['AWB_QUERY_CACHE_DIR'] = str(self.root / 'cache')
        self.db = Database(self.root / 'budget-pricing-test.db')
        self.db.initialize()
        archive.initialize(self.db)
        raw_archive.initialize(self.db)
        session_catalog.install(self.db)
        usage_projection.install(self.db)
        self._seed_device('dev-1')

    def tearDown(self):
        pricing.invalidate_cache(self.db)
        budget.invalidate_cache(self.db)
        activity_projection.close(self.db)
        query_model.close(self.db)
        if self.prev_cache is None:
            os.environ.pop('AWB_QUERY_CACHE_DIR', None)
        else:
            os.environ['AWB_QUERY_CACHE_DIR'] = self.prev_cache
        self.tmp.cleanup()

    def _seed_device(self, device_id: str = 'dev-1') -> None:
        at = '2026-11-01T00:00:00Z'
        with self.db.tx() as c:
            c.execute(
                'INSERT OR IGNORE INTO devices(id,name,os,environment,token_hash,registered_at) VALUES(?,?,?,?,?,?)',
                (device_id, 'Mini', 'Darwin', 'test', token_hash(f'tok-{device_id}'), at),
            )
            c.execute(
                'INSERT OR IGNORE INTO archive_devices(id,name,os,last_seen) VALUES(?,?,?,?)',
                (device_id, 'Mini', 'Darwin', at),
            )

    def _put_fact(self, device, kind, agent, native_id, fact_id, occurred_at, payload):
        with self.db.tx() as c:
            archive._upsert_local(c, device, kind, agent, native_id, fact_id, occurred_at, payload)

    def _put_ag_usage(self, native_id, fact_id, occurred_at, model,
                      fresh_input, cached_input=0, cache_write=0, output=0):
        self._put_fact('dev-1', 'usage', 'antigravity', native_id, fact_id, occurred_at, {
            'raw_archive_version': 1,
            'quantity_semantics': 'incremental',
            'usage_key': f'ag_{fact_id}',
            'native_fact_id': fact_id,
            'source_time': occurred_at,
            'model': model,
            'input_tokens': fresh_input,
            'cached_input_tokens': cached_input,
            'cache_creation_tokens': cache_write,
            'output_tokens': output,
            'api_call_count': 1,
        })

    def _put_hermes_usage(self, native_id, fact_id, occurred_at, first_ts, last_ts,
                          model, fresh_input, cached_input=0, cache_write=0, output=0, calls=4):
        self._put_fact('dev-1', 'usage', 'hermes', native_id, fact_id, occurred_at, {
            'raw_archive_version': 1,
            'quantity_semantics': 'aggregate',
            'usage_key': f'h_{fact_id}',
            'precision': 'session_model_aggregate',
            'model': model,
            'first_seen': first_ts,
            'last_seen': last_ts,
            'input_tokens': fresh_input,
            'cache_read_tokens': cached_input,
            'cache_write_tokens': cache_write,
            'output_tokens': output,
            'api_call_count': calls,
        })

    def _sync_projection(self):
        worker = usage_projection.projection(self.db)
        worker.prepare()
        worker.enabled = True
        worker.step()
        return worker

    # ------------------------------------------------------------------
    # 1. Effective-Date Pricing ("按照当时的定价")
    # ------------------------------------------------------------------
    def test_effective_date_pricing_no_retroactive_change(self):
        # Day D1 (2026-11-05): 1M fresh input @ $1.00/1M -> $1.00
        # Day D2 (2026-11-12): 1M fresh input @ $3.00/1M -> $3.00
        self._put_ag_usage('s1', 'u-d1', '2026-11-05T08:00:00Z', 'gemini-4-neon-high', 1_000_000, 0, 0, 0)
        self._put_ag_usage('s2', 'u-d2', '2026-11-12T08:00:00Z', 'gemini-4-neon-high', 1_000_000, 0, 0, 0)
        self._sync_projection()

        pricing.save_pricing(self.db, {
            'schema_version': 2,
            'currency': 'USD',
            'fx_usd_to_cny': 7.15,
            'synced_at': '2026-11-10T00:00:00Z',
            'models': {
                'gemini-4-neon-high': {
                    'input_per_1m': 3.0,
                    'cached_input_per_1m': 0.3,
                    'cache_write_per_1m': 0.0,
                    'output_per_1m': 12.0,
                    'tier': 'Google Official',
                    'source': 'models.dev',
                    'source_url': 'https://ai.google.dev/pricing',
                    'effective_from': '2026-11-10',
                },
            },
            'prefixes': [],
            'history': [
                {
                    'effective_from': '2026-11-01',
                    'synced_at': '2026-11-01T00:00:00Z',
                    'source': 'models.dev',
                    'models': {
                        'gemini-4-neon-high': {
                            'input_per_1m': 1.0,
                            'cached_input_per_1m': 0.1,
                            'cache_write_per_1m': 0.0,
                            'output_per_1m': 4.0,
                            'tier': 'Google Official',
                            'source': 'models.dev',
                            'source_url': 'https://ai.google.dev/pricing',
                            'effective_from': '2026-11-01',
                        },
                    },
                },
                {
                    'effective_from': '2026-11-10',
                    'synced_at': '2026-11-10T00:00:00Z',
                    'source': 'models.dev',
                    'models': {
                        'gemini-4-neon-high': {
                            'input_per_1m': 3.0,
                            'cached_input_per_1m': 0.3,
                            'cache_write_per_1m': 0.0,
                            'output_per_1m': 12.0,
                            'tier': 'Google Official',
                            'source': 'models.dev',
                            'source_url': 'https://ai.google.dev/pricing',
                            'effective_from': '2026-11-10',
                        },
                    },
                },
            ],
        })

        # Direct lookup_at check
        loaded = pricing.load_pricing(self.db)
        self.assertEqual(pricing.lookup_at(loaded, 'gemini-4-neon-high', '2026-11-05')['input_per_1m'], 1.0)
        self.assertEqual(pricing.lookup_at(loaded, 'gemini-4-neon-high', '2026-11-10')['input_per_1m'], 3.0)
        self.assertEqual(pricing.lookup_at(loaded, 'gemini-4-neon-high', '2026-11-12')['input_per_1m'], 3.0)

        # Day D1 usage & model_report MUST stay $1.00 (not retroactively bumped to $3.00)
        u_d1 = archive_views.usage(self.db, '2026-11-05', '2026-11-05', 'UTC')
        self.assertEqual(u_d1['cost']['estimated_spend_usd'], 1.0)
        self.assertEqual(u_d1['cost']['fx_usd_to_cny'], 7.15)
        self.assertEqual(u_d1['cost']['synced_at'], '2026-11-10T00:00:00Z')
        self.assertEqual(u_d1['cost']['long_context_requests'], 0)

        r_d1 = archive_views.model_report(self.db, '2026-11-05', '2026-11-05', 'UTC')
        self.assertEqual(r_d1['models'][0]['cost']['estimated_spend_usd'], 1.0)
        self.assertEqual(r_d1['models'][0]['cost']['effective_from'], '2026-11-01')
        self.assertEqual(r_d1['models'][0]['cost']['input_per_1m'], 1.0)

        # Day D2 usage MUST be $3.00
        u_d2 = archive_views.usage(self.db, '2026-11-12', '2026-11-12', 'UTC')
        self.assertEqual(u_d2['cost']['estimated_spend_usd'], 3.0)

        # Combined range D1..D2 MUST be $4.00 ($1.00 + $3.00), NOT $6.00!
        u_both = archive_views.usage(self.db, '2026-11-05', '2026-11-12', 'UTC')
        self.assertEqual(u_both['cost']['estimated_spend_usd'], 4.0)

        r_both = archive_views.model_report(self.db, '2026-11-05', '2026-11-12', 'UTC')
        mc = r_both['models'][0]['cost']
        self.assertEqual(mc['estimated_spend_usd'], 4.0)
        self.assertTrue(mc['priced'])
        self.assertEqual(mc['effective_from'], '2026-11-10')
        self.assertEqual(mc['source'], 'models.dev')
        self.assertEqual(mc['source_url'], 'https://ai.google.dev/pricing')
        self.assertEqual(mc['input_per_1m'], 3.0)
        self.assertEqual(mc['cached_input_per_1m'], 0.3)
        self.assertEqual(mc['output_per_1m'], 12.0)

        # Manual price change on 2026-11-12 invalidates cache for D2 while preserving D1!
        pricing.upsert_manual_rate(
            self.db,
            'gemini-4-neon-high',
            {'input_per_1m': 5.0, 'cached_input_per_1m': 0.5, 'output_per_1m': 20.0},
            effective_from='2026-11-12',
        )
        self.assertEqual(archive_views.usage(self.db, '2026-11-05', '2026-11-05', 'UTC')['cost']['estimated_spend_usd'], 1.0)
        self.assertEqual(archive_views.usage(self.db, '2026-11-12', '2026-11-12', 'UTC')['cost']['estimated_spend_usd'], 5.0)
        self.assertEqual(archive_views.usage(self.db, '2026-11-05', '2026-11-12', 'UTC')['cost']['estimated_spend_usd'], 6.0)

    # ------------------------------------------------------------------
    # 2. Long-Context Tier Surcharge
    # ------------------------------------------------------------------
    def test_long_context_tier_surcharge(self):
        # Standard (<=200k prompt): in=$2, cached=$0.2, out=$10
        # Long (>200k prompt):      in=$4, cached=$0.4, out=$20
        pricing.save_pricing(self.db, {
            'schema_version': 2,
            'currency': 'USD',
            'fx_usd_to_cny': 7.25,
            'models': {
                'gemini-4-pro': {
                    'input_per_1m': 2.0,
                    'cached_input_per_1m': 0.2,
                    'cache_write_per_1m': 0.0,
                    'output_per_1m': 10.0,
                    'long_context_threshold': 200_000,
                    'long_context_input_per_1m': 4.0,
                    'long_context_cached_input_per_1m': 0.4,
                    'long_context_output_per_1m': 20.0,
                    'tier': 'Google Official',
                    'source': 'models.dev',
                    'effective_from': '2026-11-01',
                },
            },
            'prefixes': [],
            'history': [],
        })

        # Req 1: 150k fresh + 50k cached = 200k (<= 200k threshold -> standard)
        #   spend = 0.15*2 + 0.05*0.2 + 0.01*10 = 0.30 + 0.01 + 0.10 = $0.41
        self._put_ag_usage('s-lc', 'req-std', '2026-11-10T02:00:00Z', 'gemini-4-pro',
                           fresh_input=150_000, cached_input=50_000, output=10_000)
        # Req 2: 200k fresh + 100k cached = 300k (> 200k threshold -> long-context)
        #   spend = 0.20*4 + 0.10*0.4 + 0.01*20 = 0.80 + 0.04 + 0.20 = $1.04
        self._put_ag_usage('s-lc', 'req-long', '2026-11-10T02:05:00Z', 'gemini-4-pro',
                           fresh_input=200_000, cached_input=100_000, output=10_000)
        # Hermes session aggregate: 500k fresh (>200k total across 4 calls, NOT request-level -> standard!)
        #   spend = 0.50*2 + 0.01*10 = $1.10
        # 2026-11-10T03:00:00Z = 1794279600, 03:10:00Z = 1794280200
        self._put_hermes_usage('s-h', 'h-agg', '2026-11-10T03:10:00Z',
                               1794279600.0, 1794280200.0,
                               'gemini-4-pro', fresh_input=500_000, output=10_000, calls=4)
        self._sync_projection()

        # Total expected spend = 0.41 + 1.04 + 1.10 = $2.55; long_context_requests = 1
        u = archive_views.usage(self.db, '2026-11-10', '2026-11-10', 'UTC')
        self.assertEqual(u['cost']['estimated_spend_usd'], 2.55)
        self.assertEqual(u['cost']['long_context_requests'], 1)
        self.assertEqual(u['cost']['by_agent']['antigravity']['estimated_spend_usd'], 1.45)
        self.assertEqual(u['cost']['by_agent']['hermes']['estimated_spend_usd'], 1.1)

        rep = archive_views.model_report(self.db, '2026-11-10', '2026-11-10', 'UTC')
        by_agent_rep = {m['agent']: m['cost'] for m in rep['models']}
        self.assertEqual(by_agent_rep['antigravity']['estimated_spend_usd'], 1.45)
        self.assertEqual(by_agent_rep['antigravity']['long_context_requests'], 1)
        self.assertEqual(by_agent_rep['hermes']['estimated_spend_usd'], 1.1)
        self.assertEqual(by_agent_rep['hermes']['long_context_requests'], 0)

        bs = budget.budget_status(self.db, '2026-11-10', 'UTC')
        self.assertEqual(bs['today']['equivalent_api_usd'], 2.55)
        ag_tm = next(m for m in bs['today_models'] if m['agent'] == 'antigravity')
        self.assertEqual(ag_tm['estimated_spend_usd'], 1.45)
        self.assertEqual(ag_tm['long_context_requests'], 1)

    # ------------------------------------------------------------------
    # 3. Official Pricing Sync (Exact > Strip, Locks, History, FX, Offline)
    # ------------------------------------------------------------------
    def test_sync_official_pricing_matching_locks_history_and_offline(self):
        # Seed models in DB
        for idx, m in enumerate([
            'mimo-v2.6-pro-ultraspeed',
            'gemini-4-neon-high',
            'custom-locked-model',
            'ox-alpha-free',
            'litellm-special',
            'openrouter-special',
            'totally-unknown-model',
        ]):
            self._put_ag_usage('s-sync', f'u-{idx}', '2026-11-10T04:00:00Z', m, 10_000, 0, 0, 1_000)

        # Pre-sync pricing (v1-style doc with locked model, old rate for gemini, free tier, prefix rule)
        pricing.save_pricing(self.db, {
            'schema_version': 1,
            'currency': 'USD',
            'fx_usd_to_cny': 7.25,
            'models': {
                'gemini-4-neon-high': {
                    'input_per_1m': 1.0,
                    'cached_input_per_1m': 0.1,
                    'cache_write_per_1m': 0.0,
                    'output_per_1m': 8.0,
                    'tier': 'Old Tier',
                },
                'custom-locked-model': {
                    'input_per_1m': 99.0,
                    'cached_input_per_1m': 9.9,
                    'cache_write_per_1m': 0.0,
                    'output_per_1m': 199.0,
                    'tier': 'Manual Lock',
                    'locked': True,
                    'source': 'manual',
                    'effective_from': '2026-11-01',
                },
                'ox-alpha-free': {
                    'input_per_1m': 0.0,
                    'cached_input_per_1m': 0.0,
                    'cache_write_per_1m': 0.0,
                    'output_per_1m': 0.0,
                    'tier': 'Free Tier',
                },
            },
            'prefixes': [
                {'prefix': 'legacy-', 'input_per_1m': 0.5, 'cached_input_per_1m': 0.05, 'output_per_1m': 1.5, 'tier': 'Legacy'},
            ],
        })

        mock_models_dev = {
            'xiaomi': {
                'name': 'Xiaomi',
                'doc': 'https://platform.xiaomimimo.com/docs/pricing',
                'models': {
                    'mimo-v2.6-pro': {
                        'cost': {'input': 1.0, 'output': 2.0, 'cache_read': 0.1},
                    },
                    'mimo-v2.6-pro-ultraspeed': {
                        'cost': {'input': 4.35, 'output': 8.70, 'cache_read': 0.435},
                    },
                },
            },
            'google': {
                'name': 'Google',
                'doc': 'https://ai.google.dev/pricing',
                'models': {
                    'gemini-4-neon': {
                        'cost': {
                            'input': 2.0,
                            'output': 12.0,
                            'cache_read': 0.2,
                            'context_over_200k': {
                                'input': 4.0,
                                'output': 18.0,
                                'cache_read': 0.4,
                            },
                        },
                    },
                },
            },
        }
        mock_litellm = {
            'openai/litellm-special': {
                'litellm_provider': 'openai',
                'input_cost_per_token': 0.000003,
                'output_cost_per_token': 0.000015,
                'cache_read_input_token_cost': 0.0000003,
                'input_cost_per_token_above_200k_tokens': 0.000006,
                'output_cost_per_token_above_200k_tokens': 0.000030,
            },
        }
        mock_openrouter = {
            'data': [
                {
                    'id': 'vendor/openrouter-special',
                    'pricing': {
                        'prompt': '0.0000015',
                        'completion': '0.000006',
                        'input_cache_read': '0.00000015',
                    },
                },
            ],
        }
        mock_fx = {'rates': {'CNY': 7.1234}}

        res = pricing_sync.sync_official_pricing(
            self.db,
            tz='Asia/Hong_Kong',
            fetchers={
                'models_dev': lambda: mock_models_dev,
                'litellm': lambda: mock_litellm,
                'openrouter': lambda: mock_openrouter,
                'fx': lambda: mock_fx,
            },
        )
        self.assertEqual(res['status'], 'ok')
        self.assertEqual(res['fx_usd_to_cny'], 7.1234)
        self.assertEqual(res['locked_skipped'], ['custom-locked-model'])
        self.assertIn('mimo-v2.6-pro-ultraspeed', res['added'])
        self.assertIn('litellm-special', res['added'])
        self.assertIn('openrouter-special', res['added'])
        self.assertEqual([u['model'] for u in res['updated']], ['gemini-4-neon-high'])
        self.assertEqual(res['unmatched'], ['totally-unknown-model'])

        loaded = pricing.load_pricing(self.db)
        self.assertEqual(loaded['schema_version'], 2)
        # Exact match beats suffix stripping for mimo-v2.6-pro-ultraspeed
        mimo = loaded['models']['mimo-v2.6-pro-ultraspeed']
        self.assertEqual(mimo['input_per_1m'], 4.35)
        self.assertEqual(mimo['output_per_1m'], 8.7)
        self.assertEqual(mimo['matched_via'], 'exact')
        self.assertEqual(mimo['source'], 'models.dev')
        # Suffix normalization matched gemini-4-neon-high -> gemini-4-neon with long-context tier
        gem = loaded['models']['gemini-4-neon-high']
        self.assertEqual(gem['input_per_1m'], 2.0)
        self.assertEqual(gem['long_context_threshold'], 200_000)
        self.assertEqual(gem['long_context_input_per_1m'], 4.0)
        self.assertEqual(gem['matched_via'], 'normalized:gemini-4-neon')
        # LiteLLM & OpenRouter fallbacks
        self.assertEqual(loaded['models']['litellm-special']['input_per_1m'], 3.0)
        self.assertEqual(loaded['models']['litellm-special']['long_context_input_per_1m'], 6.0)
        self.assertEqual(loaded['models']['openrouter-special']['input_per_1m'], 1.5)
        self.assertEqual(loaded['models']['openrouter-special']['output_per_1m'], 6.0)
        # Locked manual rate untouched
        self.assertEqual(loaded['models']['custom-locked-model']['input_per_1m'], 99.0)
        self.assertTrue(loaded['models']['custom-locked-model']['locked'])
        # Free tier & prefixes preserved
        self.assertEqual(loaded['models']['ox-alpha-free']['input_per_1m'], 0.0)
        self.assertEqual(len(loaded['prefixes']), 1)
        # History has both seeded legacy snapshot and today's sync snapshot
        self.assertGreaterEqual(len(loaded['history']), 2)

        # Partial failure degrades gracefully
        def _boom():
            raise RuntimeError('network down')

        res_partial = pricing_sync.sync_official_pricing(
            self.db,
            tz='Asia/Hong_Kong',
            fetchers={
                'models_dev': lambda: mock_models_dev,
                'litellm': _boom,
                'openrouter': _boom,
                'fx': _boom,
            },
        )
        self.assertEqual(res_partial['status'], 'partial')
        self.assertIn('litellm', res_partial['source_errors'])
        self.assertEqual(res_partial['fx_usd_to_cny'], 7.1234)  # preserved previous FX

        # Total offline failure preserves all existing rates without corruption
        res_err = pricing_sync.sync_official_pricing(
            self.db,
            tz='Asia/Hong_Kong',
            fetchers={
                'models_dev': _boom,
                'litellm': _boom,
                'openrouter': _boom,
                'fx': _boom,
            },
        )
        self.assertEqual(res_err['status'], 'error')
        self.assertEqual(res_err['total_priced_models'], len(loaded['models']))
        self.assertEqual(pricing.load_pricing(self.db)['models']['mimo-v2.6-pro-ultraspeed']['input_per_1m'], 4.35)

    # ------------------------------------------------------------------
    # 4. Budget Config Validation & Status (Thresholds, Modes, ROI, 30d Series)
    # ------------------------------------------------------------------
    def test_budget_config_and_status_modes_thresholds_roi_series(self):
        # Validation checks
        with self.assertRaises(ValueError):
            budget.save_budget_config(self.db, {'daily_budget_usd': -5})
        with self.assertRaises(ValueError):
            budget.save_budget_config(self.db, {'currency_display': 'EUR'})
        with self.assertRaises(ValueError):
            budget.save_budget_config(self.db, {'accounting_mode': 'invalid'})
        with self.assertRaises(ValueError):
            budget.save_budget_config(self.db, {'alert_thresholds': {'warn': 0.9, 'critical': 0.8}})
        with self.assertRaises(ValueError):
            budget.save_budget_config(self.db, {'agent_settings': {'unknown_agent': {'monthly_fee_usd': 10}}})

        # Setup pricing: model-a = $10/1M fresh input, $1/1M cached, $0 output
        pricing.save_pricing(self.db, {
            'schema_version': 2,
            'currency': 'USD',
            'fx_usd_to_cny': 7.2,
            'models': {
                'model-a': {
                    'input_per_1m': 10.0,
                    'cached_input_per_1m': 1.0,
                    'cache_write_per_1m': 0.0,
                    'output_per_1m': 0.0,
                    'tier': 'Test Official',
                    'source': 'models.dev',
                    'effective_from': '2026-11-01',
                },
            },
            'prefixes': [],
            'history': [],
        })

        # Target day: 2026-11-10 (Tuesday of ISO week starting 2026-11-09, Nov has 30 days)
        # Earlier in month (2026-11-02): antigravity 3M fresh -> $30 API
        self._put_ag_usage('s-m1', 'u-m1', '2026-11-02T05:00:00Z', 'model-a', 3_000_000)
        # Yesterday / Monday (2026-11-09): antigravity 1M fresh -> $10 API
        self._put_ag_usage('s-m2', 'u-m2', '2026-11-09T05:00:00Z', 'model-a', 1_000_000)
        # Today (2026-11-10):
        #   antigravity: 1M fresh + 1M cached -> spend $11, savings $9
        self._put_ag_usage('s-t1', 'u-t1', '2026-11-10T05:00:00Z', 'model-a', 1_000_000, cached_input=1_000_000)
        #   hermes (API): 400k fresh -> $4 API (2026-11-10T06:00Z..06:10Z)
        self._put_hermes_usage('s-h1', 'h-t1', '2026-11-10T06:10:00Z',
                               1794290400.0, 1794291000.0, 'model-a', 400_000)
        #   antigravity unpriced model on today
        self._put_ag_usage('s-t2', 'u-unp', '2026-11-10T07:00:00Z', 'unpriced-z', 50_000)
        self._sync_projection()

        # Equivalent API totals:
        #   Today = $11 (ag) + $4 (hermes) = $15.00
        #   Week (Nov 9..10) = $10 + $15 = $25.00
        #   Month (Nov 1..10) = $30 + $10 + $15 = $55.00
        # Configure budgets to hit:
        #   daily_budget = $20 -> 15/20 = 75% -> 'warn' (>=0.70, <0.90)
        #   weekly_budget = $26 -> 25/26 = 96.15% -> 'critical' (>=0.90, <1.0)
        #   monthly_budget = $50 -> 55/50 = 110% -> 'exceeded' (>=1.0)
        budget.save_budget_config(self.db, {
            'currency_display': 'CNY',
            'accounting_mode': 'equivalent_api',
            'daily_budget_usd': 20.0,
            'weekly_budget_usd': 26.0,
            'monthly_budget_usd': 50.0,
            'alert_thresholds': {'warn': 0.7, 'critical': 0.9},
            'agent_settings': {
                'antigravity': {'billing_mode': 'subscription', 'monthly_fee_usd': 30.0, 'daily_cap_usd': 10.0},
                'hermes': {'billing_mode': 'api', 'monthly_fee_usd': 0.0, 'daily_cap_usd': 20.0},
            },
        })

        st = budget.budget_status(self.db, '2026-11-10', 'UTC')
        self.assertEqual(st['today']['equivalent_api_usd'], 15.0)
        self.assertEqual(st['today']['cache_savings_usd'], 9.0)
        self.assertEqual(st['today']['utilized_usd'], 15.0)
        self.assertEqual(st['today']['status'], 'warn')
        self.assertEqual(st['today']['unpriced_models'], ['unpriced-z'])

        self.assertEqual(st['week']['equivalent_api_usd'], 25.0)
        self.assertEqual(st['week']['status'], 'critical')

        self.assertEqual(st['month']['equivalent_api_usd'], 55.0)
        self.assertEqual(st['month']['status'], 'exceeded')
        self.assertEqual(st['month']['days_until_exhausted'], 0.0)

        # Subscription ROI: antigravity month API = $30+$10+$11 = $51 / $30 fee = 1.7x
        self.assertEqual(st['by_agent']['antigravity']['subscription_roi'], 1.7)
        self.assertEqual(st['by_agent']['antigravity']['daily_status'], 'exceeded')  # $11 > $10 cap
        self.assertIsNone(st['by_agent']['hermes']['subscription_roi'])
        self.assertEqual(st['by_agent']['hermes']['daily_status'], 'ok')  # $4 < $20 cap

        # Alerts include exceeded, critical, warn
        alert_levels = {a['level'] for a in st['alerts']}
        self.assertEqual(alert_levels, {'exceeded', 'critical', 'warn'})

        # 30-day series
        self.assertEqual(len(st['daily_series']), 30)
        self.assertEqual(st['daily_series'][-1]['date'], '2026-11-10')
        self.assertEqual(st['daily_series'][-1]['equivalent_api_usd'], 15.0)
        self.assertEqual(st['daily_series'][-1]['top_model'], 'model-a')
        self.assertEqual(st['daily_series'][-1]['top_agent'], 'antigravity')

        # Today models breakdown sorted desc by spend
        self.assertEqual(len(st['today_models']), 3)
        self.assertEqual(st['today_models'][0]['agent'], 'antigravity')
        self.assertEqual(st['today_models'][0]['model'], 'model-a')
        self.assertEqual(st['today_models'][0]['estimated_spend_usd'], 11.0)
        self.assertEqual(st['today_models'][0]['rate']['input_per_1m'], 10.0)
        self.assertFalse(st['today_models'][2]['priced'])
        self.assertIsNone(st['today_models'][2]['estimated_spend_usd'])

        # Switch to actual_billing mode:
        #   antigravity sub = $30/30days = $1.00/day, $2.00/week (2 days), $30.00/month
        #   hermes api = $4.00/day, $4.00/week, $4.00/month
        #   today actual = $5.00 (ok vs $20), week actual = $6.00 (ok vs $26), month actual = $34.00 (ok vs $50)
        budget.save_budget_config(self.db, {'accounting_mode': 'actual_billing'})
        st_act = budget.budget_status(self.db, '2026-11-10', 'UTC')
        self.assertEqual(st_act['today']['actual_billing_usd'], 5.0)
        self.assertEqual(st_act['today']['utilized_usd'], 5.0)
        self.assertEqual(st_act['today']['status'], 'ok')
        self.assertEqual(st_act['week']['actual_billing_usd'], 6.0)
        self.assertEqual(st_act['week']['status'], 'ok')
        self.assertEqual(st_act['month']['actual_billing_usd'], 34.0)
        self.assertEqual(st_act['month']['subscription_fees_usd'], 30.0)
        self.assertEqual(st_act['month']['api_only_usd'], 4.0)
        self.assertEqual(st_act['month']['status'], 'ok')

    # ------------------------------------------------------------------
    # 5. FastAPI Endpoints (All 6 New Endpoints + CSRF + Cache Invalidation)
    # ------------------------------------------------------------------
    def test_fastapi_budget_and_pricing_endpoints(self):
        self._put_ag_usage('s-api', 'u-api-1', '2026-11-10T05:00:00Z', 'nous/welcome', 1_000_000, 0, 0, 100_000)
        self._put_ag_usage('s-api', 'u-api-2', '2026-11-10T05:05:00Z', 'gemini-4-neon-high', 500_000, 0, 0, 50_000)
        self._sync_projection()

        app = create_app(self.db.path)
        with TestClient(app) as client:
            csrf = client.get('/auth/me').json()['csrf']
            headers = {'x-awb-csrf': csrf}

            # 1. GET /v1/mvp/budget
            r_b = client.get('/v1/mvp/budget', params={'day': '2026-11-10', 'tz': 'UTC'})
            self.assertEqual(r_b.status_code, 200)
            b_data = r_b.json()
            self.assertEqual(b_data['day'], '2026-11-10')
            self.assertEqual(b_data['today']['status'], 'unset')
            self.assertEqual(len(b_data['daily_series']), 30)

            # Invalid day/tz -> 422
            self.assertEqual(client.get('/v1/mvp/budget', params={'day': 'bad-date'}).status_code, 422)
            self.assertEqual(client.get('/v1/mvp/budget', params={'day': '2026-11-10', 'tz': 'No/SuchZone'}).status_code, 422)

            # 2. PUT /v1/mvp/budget/config (CSRF enforced + validation)
            self.assertEqual(client.put('/v1/mvp/budget/config', json={'daily_budget_usd': 10.0}).status_code, 403)
            self.assertEqual(
                client.put('/v1/mvp/budget/config', json={'daily_budget_usd': -1}, headers=headers).status_code,
                422,
            )
            r_cfg = client.put(
                '/v1/mvp/budget/config',
                json={'daily_budget_usd': 15.0, 'currency_display': 'CNY', 'auto_sync_daily': False},
                headers=headers,
            )
            self.assertEqual(r_cfg.status_code, 200)
            self.assertEqual(r_cfg.json()['daily_budget_usd'], 15.0)
            self.assertEqual(r_cfg.json()['currency_display'], 'CNY')
            self.assertFalse(r_cfg.json()['auto_sync_daily'])

            # 3. GET /v1/mvp/pricing
            r_p = client.get('/v1/mvp/pricing')
            self.assertEqual(r_p.status_code, 200)
            self.assertIn('nous/welcome', r_p.json()['unpriced_db_models'])
            self.assertIn('gemini-4-neon-high', r_p.json()['unpriced_db_models'])

            # 4. POST /v1/mvp/pricing/sync (mocked network)
            def _fake_fetch(url, **_kwargs):
                if 'models.dev' in url:
                    return {
                        'google': {
                            'name': 'Google',
                            'doc': 'https://ai.google.dev/pricing',
                            'models': {
                                'gemini-4-neon': {'cost': {'input': 2.0, 'output': 10.0, 'cache_read': 0.2}},
                            },
                        },
                    }
                if 'litellm' in url:
                    return {}
                if 'openrouter' in url:
                    return {'data': []}
                if 'er-api' in url:
                    return {'rates': {'CNY': 7.05}}
                raise RuntimeError(f'unexpected url {url}')

            self.assertEqual(client.post('/v1/mvp/pricing/sync').status_code, 403)
            with patch.object(pricing_sync, '_fetch_json', side_effect=_fake_fetch):
                r_sync = client.post('/v1/mvp/pricing/sync', params={'tz': 'Asia/Hong_Kong'}, headers=headers)
            self.assertEqual(r_sync.status_code, 200)
            sync_data = r_sync.json()
            self.assertEqual(sync_data['status'], 'ok')
            self.assertEqual(sync_data['fx_usd_to_cny'], 7.05)
            self.assertIn('gemini-4-neon-high', sync_data['added'])

            # 5. PUT /v1/mvp/pricing/models/{model_name:path} (supports slash-containing names!)
            self.assertEqual(
                client.put('/v1/mvp/pricing/models/nous%2Fwelcome', json={'input_per_1m': 1.0}).status_code,
                403,
            )
            self.assertEqual(
                client.put('/v1/mvp/pricing/models/nous%2Fwelcome', json={'input_per_1m': -1, 'cached_input_per_1m': 0, 'output_per_1m': 1}, headers=headers).status_code,
                422,
            )
            r_put = client.put(
                '/v1/mvp/pricing/models/nous%2Fwelcome',
                json={
                    'input_per_1m': 2.5,
                    'cached_input_per_1m': 0.25,
                    'cache_write_per_1m': 0.0,
                    'output_per_1m': 10.0,
                    'tier': 'Custom',
                    'locked': True,
                    'effective_from': '2026-11-01',
                },
                headers=headers,
            )
            self.assertEqual(r_put.status_code, 200)
            put_data = r_put.json()
            self.assertEqual(put_data['model'], 'nous/welcome')
            self.assertEqual(put_data['entry']['input_per_1m'], 2.5)
            self.assertTrue(put_data['entry']['locked'])
            self.assertEqual(put_data['catalog']['unpriced_db_models'], [])

            # Overview cache MUST reflect newly priced nous/welcome immediately!
            # nous/welcome: 1M * 2.5 + 0.1M * 10 = $3.50
            # gemini-4-neon-high: 0.5M * 2.0 + 0.05M * 10 = $1.50
            # Total = $5.00
            ov = client.get('/v1/mvp/overview', params={'day': '2026-11-10', 'tz': 'UTC'}).json()
            self.assertEqual(ov['usage']['cost']['estimated_spend_usd'], 5.0)
            self.assertEqual(ov['usage']['cost']['unpriced_models'], [])

            # 6. DELETE /v1/mvp/pricing/models/{model_name:path}
            self.assertEqual(client.delete('/v1/mvp/pricing/models/nous%2Fwelcome').status_code, 403)
            r_del = client.delete('/v1/mvp/pricing/models/nous%2Fwelcome', headers=headers)
            self.assertEqual(r_del.status_code, 200)
            del_data = r_del.json()
            self.assertEqual(del_data['deleted'], 'nous/welcome')
            self.assertIn('nous/welcome', del_data['catalog']['unpriced_db_models'])

            # Overview cache MUST invalidate immediately after delete too -> back to $1.50!
            ov2 = client.get('/v1/mvp/overview', params={'day': '2026-11-10', 'tz': 'UTC'}).json()
            self.assertEqual(ov2['usage']['cost']['estimated_spend_usd'], 1.5)
            self.assertEqual(ov2['usage']['cost']['unpriced_models'], ['nous/welcome'])


if __name__ == '__main__':
    unittest.main()
