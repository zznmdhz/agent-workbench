"""Comprehensive tests for P1 & P2 backend upgrades:
1. Antigravity 3-second realtime channel (realtime.py)
2. Pricing, kind_breakdown, anomalies & derived cost (pricing.py, archive_views.py, api.py)
3. Direct messages_fts trigram + SQLite C-level pre-filter (raw_archive.py)
4. Incremental background activity projection (activity_projection.py, archive_views.py)
"""
from __future__ import annotations

import json
import os
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from fastapi.testclient import TestClient

from awb import (
    activity_projection,
    archive,
    archive_views,
    collector,
    ingest,
    pricing,
    query_model,
    raw_archive,
    realtime,
    session_catalog,
    time_evidence,
    usage_projection,
)
from awb.api import create_app
from awb.auth import token_hash
from awb.db import Database
from awb.models import Batch


def _write_ag_transcript(path: Path, records: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('w', encoding='utf-8') as f:
        for rec in records:
            f.write(json.dumps(rec, ensure_ascii=False) + '\n')


class P1P2BackendUpgradeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.prev_cache = os.environ.get('AWB_QUERY_CACHE_DIR')
        os.environ['AWB_QUERY_CACHE_DIR'] = str(self.root / 'cache')
        self.db = Database(self.root / 'p1p2-test.db')
        self.db.initialize()
        archive.initialize(self.db)
        raw_archive.initialize(self.db)
        session_catalog.install(self.db)
        usage_projection.install(self.db)

    def tearDown(self):
        activity_projection.close(self.db)
        query_model.close(self.db)
        if self.prev_cache is None:
            os.environ.pop('AWB_QUERY_CACHE_DIR', None)
        else:
            os.environ['AWB_QUERY_CACHE_DIR'] = self.prev_cache
        self.tmp.cleanup()

    def _seed_device(self, device_id='dev-1'):
        at = '2026-11-10T01:00:00Z'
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

    # ------------------------------------------------------------------
    # Feature 1: Antigravity Realtime Channel
    # ------------------------------------------------------------------
    def test_realtime_antigravity_incremental_and_zero_write_idle_tick(self):
        ag_root = self.root / 'antigravity_home'
        conv_id = '11111111-2222-3333-4444-555555555555'
        tf = ag_root / 'brain' / conv_id / '.system_generated' / 'logs' / 'transcript_full.jsonl'
        _write_ag_transcript(tf, [
            {
                'type': 'USER_INPUT', 'step_index': 1, 'status': 'COMPLETED',
                'created_at': '2026-11-10T02:00:00Z', 'content': 'Hello Antigravity realtime',
            },
            {
                'type': 'PLANNER_RESPONSE', 'step_index': 2, 'status': 'COMPLETED',
                'created_at': '2026-11-10T02:00:05Z', 'content': 'Realtime reply one',
                'model': 'gemini-4-neon-high', 'input_tokens': 1000, 'cache_read_tokens': 500, 'output_tokens': 120,
            },
        ])
        outbox = collector.Outbox(self.root / 'outbox.db')
        source = {
            'id': str(uuid4()),
            'agent': 'antigravity',
            'root': str(ag_root),
            'content_policy': 'full_content',
        }
        dev_id = str(uuid4())

        # Excluded policy is always a no-op
        excluded_res = realtime.scan({**source, 'content_policy': 'excluded'}, outbox, dev_id)
        self.assertEqual(excluded_res, {'queued': 0})

        # First scan picks up the conversation and tracks native_message_at
        res1 = realtime.scan(source, outbox, dev_id)
        self.assertGreater(res1['queued'], 0)
        self.assertIsNotNone(res1['native_message_at'])
        self.assertFalse(res1['scan_backlog'])

        # Idle tick: ZERO outbox writes and ZERO calls to scan_antigravity / conversation_summaries
        with closing(sqlite3.connect(outbox.path)) as obs:
            dv_before = obs.execute('PRAGMA data_version').fetchone()[0]
            with patch.object(realtime, 'scan_antigravity', side_effect=AssertionError('must not scan on idle')), \
                 patch.object(collector, '_antigravity_summaries', side_effect=AssertionError('must not read summaries')):
                res2 = realtime.scan(source, outbox, dev_id)
            dv_after = obs.execute('PRAGMA data_version').fetchone()[0]
        self.assertEqual(res2['queued'], 0)
        self.assertEqual(res2['native_message_at'], res1['native_message_at'])
        self.assertEqual(dv_before, dv_after)

        # Append a new turn -> incremental detection triggers scan & updates native_message_at
        with tf.open('a', encoding='utf-8') as f:
            f.write(json.dumps({
                'type': 'USER_INPUT', 'step_index': 3, 'status': 'COMPLETED',
                'created_at': '2026-11-10T02:01:00Z', 'content': 'Second realtime turn',
            }) + '\n')
        new_mtime = tf.stat().st_mtime + 5.0
        os.utime(tf, (new_mtime, new_mtime))

        res3 = realtime.scan(source, outbox, dev_id)
        self.assertGreater(res3['queued'], 0)
        self.assertGreater(res3['native_message_at'], res1['native_message_at'])

    # ------------------------------------------------------------------
    # Feature 2: Pricing, Kind Breakdown, Anomalies & Cache Invalidation
    # ------------------------------------------------------------------
    def test_pricing_lookup_and_unpriced_honesty(self):
        # Missing file -> disabled
        p_missing = pricing.load_pricing(self.db)
        self.assertFalse(p_missing['enabled'])
        self.assertIsNone(pricing.lookup(p_missing, 'gemini-4-neon-high'))

        # Invalid JSON -> gracefully disabled
        pricing_path = self.db.path.with_name('model-pricing.json')
        pricing_path.write_text('{invalid json', encoding='utf-8')
        p_invalid = pricing.load_pricing(self.db)
        self.assertFalse(p_invalid['enabled'])

        # Valid config with exact, overlapping prefixes, and free tier
        pricing_path.write_text(json.dumps({
            'currency': 'USD',
            'note': 'Test pricing note',
            'models': {
                'gemini-4-neon-high': {
                    'input_per_1m': 1.25, 'cached_input_per_1m': 0.125,
                    'cache_write_per_1m': 0.0, 'output_per_1m': 10.0,
                    'tier': 'Gemini Exact',
                },
                'free-model': {
                    'input_per_1m': 0.0, 'cached_input_per_1m': 0.0,
                    'cache_write_per_1m': 0.0, 'output_per_1m': 0.0,
                    'tier': 'Free Tier',
                },
            },
            'prefixes': [
                {'prefix': 'gemini-', 'input_per_1m': 2.0, 'cached_input_per_1m': 0.2, 'output_per_1m': 8.0, 'tier': 'Short'},
                {'prefix': 'gemini-4-', 'input_per_1m': 1.5, 'cached_input_per_1m': 0.15, 'output_per_1m': 9.0, 'tier': 'Long'},
            ],
        }), encoding='utf-8')

        p = pricing.load_pricing(self.db)
        self.assertTrue(p['enabled'])
        self.assertEqual(pricing.lookup(p, 'gemini-4-neon-high')['tier'], 'Gemini Exact')
        # Longest prefix wins
        self.assertEqual(pricing.lookup(p, 'gemini-4-custom')['tier'], 'Long')
        self.assertEqual(pricing.lookup(p, 'gemini-3-flash')['tier'], 'Short')
        self.assertIsNone(pricing.lookup(p, 'unknown-proprietary-model'))

        # Formula verification:
        # fresh=200k @ $1.25/1M = $0.25; cached=800k @ $0.125/1M = $0.10; out=100k @ $10/1M = $1.00
        # spend = $1.35; without_cache = 1M*$1.25 + 100k*$10 = $2.25; savings = $0.90
        est = pricing.estimate_row(pricing.lookup(p, 'gemini-4-neon-high'), 200_000, 800_000, 0, 100_000)
        self.assertEqual(est['estimated_spend_usd'], 1.35)
        self.assertEqual(est['without_cache_usd'], 2.25)
        self.assertEqual(est['cache_savings_usd'], 0.9)

    def test_usage_kind_breakdown_anomalies_cost_and_cache_invalidation(self):
        self._seed_device('dev-1')
        worker = usage_projection.projection(self.db)
        worker.prepare()
        worker.enabled = True

        # Interactive session with low cache (<0.5) and >=500k input + multiple high-context requests
        self._put_fact('dev-1', 'session', 'antigravity', 's-int', 's-int', '2026-11-10T02:00:00Z', {
            'title': 'Interactive Heavy', 'created_at': '2026-11-10T02:00:00Z',
            'session_kind': 'interactive', 'session_source': 'desktop',
            'first_at': '2026-11-10T02:00:00Z', 'last_at': '2026-11-10T02:30:00Z',
        })
        # Create 10 high-context single-request rows to test top-8 cap & exact total count=10
        for i in range(10):
            inp = 100_000 + i * 10_000
            self._put_fact('dev-1', 'usage', 'antigravity', 's-int', f'ag-u-{i}', f'2026-11-10T02:{i:02d}:00Z', {
                'raw_archive_version': 1, 'quantity_semantics': 'incremental', 'usage_key': 'ag_req',
                'native_fact_id': f'step:{i}', 'source_time': f'2026-11-10T02:{i:02d}:00Z',
                'model': 'gemini-4-neon-high', 'input_tokens': inp, 'cached_input_tokens': 10_000,
                'cache_creation_tokens': 0, 'output_tokens': 1_000, 'api_call_count': 1,
            })

        # Internal session with unpriced model and high cache (>=0.5 -> NOT low-cache)
        self._put_fact('dev-1', 'session', 'codex', 's-sub', 's-sub', '2026-11-10T03:00:00Z', {
            'title': 'Internal Subagent', 'created_at': '2026-11-10T03:00:00Z',
            'session_kind': 'internal', 'session_source': 'subagent',
            'first_at': '2026-11-10T03:00:00Z', 'last_at': '2026-11-10T03:10:00Z',
        })
        self._put_fact('dev-1', 'usage', 'codex', 's-sub', 'cx-u-1', '2026-11-10T03:05:00Z', {
            'request_id': 'cx-u-1', 'model': 'unpriced-model-x',
            'input_tokens': 600_000, 'cached_input_tokens': 500_000, 'output_tokens': 2_000,
        })

        # Hermes aggregate with huge input_tokens MUST NOT appear in high_context_requests (not precision=='request')
        self._put_fact('dev-1', 'session', 'hermes', 's-hrm', 's-hrm', '2026-11-10T04:00:00Z', {
            'title': 'Hermes Unknown Kind', 'created_at': '2026-11-10T04:00:00Z',
            'first_at': '2026-11-10T04:00:00Z', 'last_at': '2026-11-10T04:10:00Z',
        })
        self._put_fact('dev-1', 'usage', 'hermes', 's-hrm', 'h-u-1', '2026-11-10T04:05:00Z', {
            'raw_archive_version': 1, 'quantity_semantics': 'aggregate', 'usage_key': 'h-k1',
            'precision': 'session_model_aggregate', 'model': 'deepseek-v4-flash',
            'first_seen': 1794283200.0, 'last_seen': 1794283800.0,
            'input_tokens': 400_000, 'cache_read_tokens': 50_000, 'cache_write_tokens': 0,
            'output_tokens': 5_000, 'api_call_count': 4,
        })
        worker.step()

        app = create_app(self.db.path)
        client = TestClient(app)

        # Without model-pricing.json -> cost fields MUST be None (never 0.0!)
        ov_no_price = client.get('/v1/mvp/overview', params={'day': '2026-11-10', 'tz': 'UTC'}).json()
        u0 = ov_no_price['usage']
        r0 = ov_no_price['report']
        self.assertEqual(u0['cost']['priced_tokens'], 0)
        self.assertGreater(u0['cost']['unpriced_tokens'], 0)
        self.assertIsNone(u0['cost']['estimated_spend_usd'])
        self.assertIsNone(u0['cost']['cache_savings_usd'])
        self.assertIsNone(u0['cost']['without_cache_usd'])
        self.assertEqual(u0['cost']['coverage_ratio'], 0.0)
        self.assertTrue(all(m['cost']['priced'] is False and m['cost']['estimated_spend_usd'] is None for m in r0['models']))

        # Check kind_breakdown sums to summary
        kb = u0['kind_breakdown']
        self.assertEqual(kb['interactive']['session_count'], 1)
        self.assertEqual(kb['internal']['session_count'], 1)
        self.assertEqual(kb['unknown']['session_count'], 1)
        self.assertEqual(
            kb['interactive']['total_tokens'] + kb['internal']['total_tokens'] + kb['unknown']['total_tokens'],
            u0['summary']['total_tokens'],
        )

        # Check anomalies:
        # 10 antigravity requests + 1 legacy codex request (600k input) = 11 high-context requests; Hermes aggregate excluded!
        anom = u0['anomalies']
        self.assertEqual(anom['summary']['high_context_count'], 11)
        self.assertEqual(len(anom['high_context_requests']), 8)
        self.assertEqual(anom['high_context_requests'][0]['input_tokens'], 600_000)
        self.assertEqual(anom['high_context_requests'][1]['input_tokens'], 200_000)
        self.assertTrue(all(item['agent'] != 'hermes' for item in anom['high_context_requests']))

        # Low cache sessions: s-int has >1.5M input and <10% cache -> included; s-sub has 83% cache -> excluded
        self.assertEqual(anom['summary']['low_cache_session_count'], 1)
        self.assertEqual(anom['low_cache_sessions'][0]['native_id'], 's-int')
        self.assertLess(anom['low_cache_sessions'][0]['cache_hit_rate'], 0.5)

        # Now write model-pricing.json -> overview/usage/report caches MUST invalidate immediately!
        pricing_path = self.db.path.with_name('model-pricing.json')
        pricing_path.write_text(json.dumps({
            'currency': 'USD',
            'note': 'Live price config',
            'models': {
                'gemini-4-neon-high': {
                    'input_per_1m': 1.25, 'cached_input_per_1m': 0.125,
                    'cache_write_per_1m': 0.0, 'output_per_1m': 10.0, 'tier': 'Gemini Ref',
                },
            },
            'prefixes': [
                {'prefix': 'deepseek-', 'input_per_1m': 0.28, 'cached_input_per_1m': 0.028,
                 'output_per_1m': 0.42, 'tier': 'DeepSeek Ref'},
            ],
        }), encoding='utf-8')

        ov_priced = client.get('/v1/mvp/overview', params={'day': '2026-11-10', 'tz': 'UTC'}).json()
        u1 = ov_priced['usage']
        r1 = ov_priced['report']
        self.assertGreater(u1['cost']['priced_tokens'], 0)
        self.assertEqual(u1['cost']['unpriced_models'], ['unpriced-model-x'])
        self.assertIsNotNone(u1['cost']['estimated_spend_usd'])
        self.assertGreater(u1['cost']['cache_savings_usd'], 0)
        self.assertIsNone(u1['cost']['by_agent']['codex']['estimated_spend_usd'])
        self.assertIsNotNone(u1['cost']['by_agent']['antigravity']['estimated_spend_usd'])
        self.assertIsNotNone(u1['cost']['by_agent']['hermes']['estimated_spend_usd'])
        by_model = {m['model']: m['cost'] for m in r1['models']}
        self.assertTrue(by_model['gemini-4-neon-high']['priced'])
        self.assertEqual(by_model['gemini-4-neon-high']['tier'], 'Gemini Ref')
        self.assertTrue(by_model['deepseek-v4-flash']['priced'])
        self.assertEqual(by_model['deepseek-v4-flash']['tier'], 'DeepSeek Ref')
        self.assertFalse(by_model['unpriced-model-x']['priced'])
        self.assertIsNone(by_model['unpriced-model-x']['estimated_spend_usd'])

    # ------------------------------------------------------------------
    # Feature 3: FTS5 Trigram + C-Level Pre-Filter Search
    # ------------------------------------------------------------------
    def test_search_messages_fts5_and_c_filter_exact_parity(self):
        dev_id = str(uuid4())
        src_id = str(uuid4())
        self._seed_device(dev_id)
        with self.db.tx() as c:
            c.execute(
                "INSERT INTO sources(id,device_id,agent,profile,execution_surface,capability_json,created_at) "
                "VALUES(?,?,?,?,?,?,?)",
                (src_id, dev_id, 'antigravity', 'default', 'desktop',
                 json.dumps({'content_policy': 'full_content'}), '2026-11-10T01:00:00Z'),
            )

        # Ingest raw sessions through ingest.receive_batch -> populates messages + messages_fts + archive_facts!
        raw_events = [
            collector.make_event(
                src_id, 'raw-cn', 'session.observed', 'session', 'v1', 0, '2026-11-10T02:00:00Z',
                {'title': 'Raw CN', 'created_at': '2026-11-10T02:00:00Z', 'session_source': 'desktop'},
                dev_id, None,
            ),
            collector.make_event(
                src_id, 'raw-cn', 'message.observed', 'm1', '1', 1, '2026-11-10T02:00:01Z',
                {'native_message_id': 'm1', 'role': 'user', 'input_origin': 'human',
                 'content_state': 'full', 'body': '普通开场消息', 'source_text_char_count': 6, 'finalized': True},
                dev_id, None,
            ),
            collector.make_event(
                src_id, 'raw-cn', 'message.observed', 'm2', '1', 2, '2026-11-10T02:00:05Z',
                {'native_message_id': 'm2', 'role': 'assistant', 'input_origin': 'agent',
                 'content_state': 'full',
                 'body': ('a' * 200) + ' 这里包含美容店招牌与AI看板和"quoted"文本还有Straße与CAFÉ',
                 'source_text_char_count': 240, 'finalized': True},
                dev_id, None,
            ),
            collector.make_event(
                src_id, 'raw-miss', 'session.observed', 'session', 'v1', 0, '2026-11-10T02:10:00Z',
                {'title': 'Raw Miss', 'created_at': '2026-11-10T02:10:00Z', 'session_source': 'desktop'},
                dev_id, None,
            ),
            collector.make_event(
                src_id, 'raw-miss', 'message.observed', 'm1', '1', 1, '2026-11-10T02:10:01Z',
                {'native_message_id': 'm1', 'role': 'user', 'input_origin': 'human',
                 'content_state': 'full', 'body': 'completely unrelated text', 'source_text_char_count': 25, 'finalized': True},
                dev_id, None,
            ),
        ]
        batch = Batch.model_validate({
            'batch_id': str(uuid4()),
            'collector_id': dev_id,
            'outbox_epoch': str(uuid4()),
            'entries': [
                {
                    'seq': i + 1,
                    'observation': {
                        'observed_at': '2026-11-10T02:11:00Z',
                        'adapter_version': 'test-v1',
                        'source_locator': {'kind': 'test', 'value': f'loc-{i}'},
                    },
                    'event': ev,
                }
                for i, ev in enumerate(raw_events)
            ],
        })
        ingest.receive_batch(self.db, dev_id, batch)

        # Also add a legacy archive-only session (not in messages_fts!)
        self._put_fact(dev_id, 'session', 'codex', 'leg-1', 'leg-1', '2026-11-10T03:00:00Z', {
            'title': 'Legacy Session', 'first_at': '2026-11-10T03:00:00Z', 'last_at': '2026-11-10T03:05:00Z',
        })
        self._put_fact(dev_id, 'message', 'codex', 'leg-1', 'lm1', '2026-11-10T03:00:01Z', {
            'message_id': 'lm1', 'role': 'user', 'body': 'intro', 'preview': 'intro', 'final': 1,
        })
        self._put_fact(dev_id, 'message', 'codex', 'leg-1', 'lm2', '2026-11-10T03:01:00Z', {
            'message_id': 'lm2', 'role': 'assistant',
            'body': ('z' * 200) + ' 美容店 AI看板 Straße CAFÉ "quoted" Antigravity',
            'preview': ('z' * 160), 'final': 1,
        })

        skeys = {(dev_id, 'antigravity', 'raw-cn'), (dev_id, 'antigravity', 'raw-miss'), (dev_id, 'codex', 'leg-1')}
        for q in ['美容店', '看板', 'ai看板', 'strasse', 'café', '"quoted"', 'antigravity']:
            needle = q.casefold()
            full_rows = list(raw_archive.search_messages(
                self.db, None, '2026-11-10T00:00:00Z', '2026-11-11T00:00:00Z',
                needle, skeys, first_match_per_session=False,
            ))
            fast_rows = list(raw_archive.search_messages(
                self.db, None, '2026-11-10T00:00:00Z', '2026-11-11T00:00:00Z',
                needle, skeys, first_match_per_session=True,
            ))
            self.assertEqual(
                [(r['native_id'], r['body_chars'], r['_content_match']) for r in full_rows],
                [(r['native_id'], r['body_chars'], r['_content_match']) for r in fast_rows],
                f'Mismatch for query {q!r}',
            )
            matched_ids = {r['native_id'] for r in fast_rows if r['_content_match'] is not None}
            if q == 'antigravity':
                self.assertEqual(matched_ids, {'leg-1'})
            else:
                self.assertEqual(matched_ids, {'raw-cn', 'leg-1'}, f'Unexpected hits for {q!r}')

    # ------------------------------------------------------------------
    # Feature 4: Incremental Activity Projection
    # ------------------------------------------------------------------
    def test_activity_projection_initial_incremental_and_exact_parity(self):
        self._seed_device('dev-1')
        self._seed_device('dev-alias')
        raw_archive.bind_device_alias(self.db, 'dev-alias', 'dev-1', evidence='test alias parity')

        # 1. Codex verified run (suppresses codex message estimate for same native_id)
        self._put_fact('dev-1', 'session', 'codex', 'cx-v', 'cx-v', '2026-11-10T02:00:00Z', {
            'title': 'Codex Verified', 'first_at': '2026-11-10T02:00:00Z', 'last_at': '2026-11-10T02:10:00Z',
        })
        self._put_fact('dev-1', 'run', 'codex', 'cx-v', 'r1', '2026-11-10T02:00:00Z', {
            'run_id': 'r1', 'start_at': '2026-11-10T02:00:00Z', 'end_at': '2026-11-10T02:05:00Z',
            'status': 'completed', 'duration_basis': 'start_end', 'raw_archive_version': 1,
        })
        self._put_fact('dev-1', 'message', 'codex', 'cx-v', 'cm1', '2026-11-10T02:00:00Z', {
            'message_id': 'cm1', 'role': 'user', 'body': 'run task', 'preview': 'run task', 'final': 1,
        })
        self._put_fact('dev-1', 'message', 'codex', 'cx-v', 'cm2', '2026-11-10T02:09:00Z', {
            'message_id': 'cm2', 'role': 'assistant', 'body': 'done', 'preview': 'done', 'final': 1,
        })

        # 2. Antigravity estimated turn via alias device
        self._put_fact('dev-alias', 'session', 'antigravity', 'ag-1', 'ag-1', '2026-11-10T02:03:00Z', {
            'title': 'AG Alias Session', 'first_at': '2026-11-10T02:03:00Z', 'last_at': '2026-11-10T02:08:00Z',
        })
        self._put_fact('dev-alias', 'message', 'antigravity', 'ag-1', 'am1', '2026-11-10T02:03:00Z', {
            'message_id': 'am1', 'role': 'user', 'body': 'hi ag', 'preview': 'hi ag', 'final': 1,
        })
        self._put_fact('dev-alias', 'message', 'antigravity', 'ag-1', 'am2', '2026-11-10T02:08:00Z', {
            'message_id': 'am2', 'role': 'assistant', 'body': 'done ag', 'preview': 'done ag', 'final': 1,
        })

        # 3. Hermes raw messages with one known turn boundary and one unknown turn boundary
        self._put_fact('dev-1', 'session', 'hermes', 'h-1', 'h-1', '2026-11-10T04:00:00Z', {
            'title': 'Hermes Session', 'first_at': '2026-11-10T04:00:00Z', 'last_at': '2026-11-10T04:04:00Z',
        })
        self._put_fact('dev-1', 'message', 'hermes', 'h-1', 'raw-message:src-h:1', '2026-11-10T04:00:00Z', {
            'message_id': '1', 'role': 'user', 'body': 'ask', 'preview': 'ask', 'final': 1, 'raw_archive_version': 1,
        })
        self._put_fact('dev-1', 'message', 'hermes', 'h-1', 'raw-message:src-h:2', '2026-11-10T04:02:00Z', {
            'message_id': '2', 'role': 'assistant', 'body': 'tool step', 'preview': 'tool step', 'final': 1, 'raw_archive_version': 1,
        })
        self._put_fact('dev-1', 'message', 'hermes', 'h-1', 'raw-message:src-h:3', '2026-11-10T04:04:00Z', {
            'message_id': '3', 'role': 'assistant', 'body': 'final ans', 'preview': 'final ans', 'final': 1, 'raw_archive_version': 1,
        })
        with self.db.tx() as c:
            time_evidence.ensure(c)
            c.execute(
                "INSERT INTO message_turn_flags VALUES('src-h','2','e2',NULL,NULL,'native_finish_reason_unavailable')"
            )
            c.execute(
                "INSERT INTO message_turn_flags VALUES('src-h','3','e3',1,'stop','native_finish_reason')"
            )

        # Baseline via fallback _activity_data() (projection NOT enabled yet)
        base_all = archive_views.activity(self.db, '2026-11-10', '2026-11-10', 'UTC')
        base_dev = archive_views.activity(self.db, '2026-11-10', '2026-11-10', 'UTC', device_id='dev-alias')
        base_ag = archive_views.activity(self.db, '2026-11-10', '2026-11-10', 'UTC', agent='antigravity')

        # Build projection and enable it
        ap = activity_projection.projection(self.db)
        ap.prepare()
        ap.enabled = True
        self.assertTrue(ap.step())
        self.assertTrue(ap.status()['ready'])
        # Idle tick is a no-op
        self.assertFalse(ap.step())

        # Exact parity check across all query shapes!
        proj_all = archive_views.activity(self.db, '2026-11-10', '2026-11-10', 'UTC')
        proj_dev = archive_views.activity(self.db, '2026-11-10', '2026-11-10', 'UTC', device_id='dev-alias')
        proj_ag = archive_views.activity(self.db, '2026-11-10', '2026-11-10', 'UTC', agent='antigravity')
        self.assertEqual(proj_all, base_all)
        self.assertEqual(proj_dev, base_dev)
        self.assertEqual(proj_ag, base_ag)
        self.assertEqual(proj_all['source']['unknown_turn_boundaries'], 1)
        # Overlapping cx-v (02:00-02:05 = 5m) and ag-1 (02:03-02:08 = 5m) -> wall_ms = 8m + 4m = 12m, agent_ms = 14m!
        self.assertEqual(proj_all['summary']['agent_ms'], 14 * 60 * 1000)
        self.assertEqual(proj_all['summary']['wall_ms'], 12 * 60 * 1000)
        self.assertEqual(proj_all['summary']['verified_ms'], 5 * 60 * 1000)

        # Usage-only write MUST NOT trigger rebuild
        rev_before_usage = ap.status()['revision']
        self._put_fact('dev-1', 'usage', 'codex', 'cx-v', 'u-only', '2026-11-10T02:06:00Z', {
            'request_id': 'u-only', 'model': 'gpt-test', 'input_tokens': 100, 'output_tokens': 20,
        })
        self.assertFalse(ap.step())
        self.assertEqual(ap.status()['revision'], rev_before_usage)

        # Incremental single-session update: add a new 2-minute turn to ag-1
        self._put_fact('dev-alias', 'message', 'antigravity', 'ag-1', 'am3', '2026-11-10T05:00:00Z', {
            'message_id': 'am3', 'role': 'user', 'body': 'next', 'preview': 'next', 'final': 1,
        })
        self._put_fact('dev-alias', 'message', 'antigravity', 'ag-1', 'am4', '2026-11-10T05:02:00Z', {
            'message_id': 'am4', 'role': 'assistant', 'body': 'next done', 'preview': 'next done', 'final': 1,
        })
        self.assertTrue(ap.step())
        self.assertEqual(ap.status()['revision'], rev_before_usage + 1)

        proj_after = archive_views.activity(self.db, '2026-11-10', '2026-11-10', 'UTC')
        ap.enabled = False
        fallback_after = archive_views.activity(self.db, '2026-11-10', '2026-11-10', 'UTC')
        self.assertEqual(proj_after, fallback_after)
        self.assertEqual(proj_after['summary']['agent_ms'], 16 * 60 * 1000)
        self.assertEqual(proj_after['summary']['wall_ms'], 14 * 60 * 1000)


if __name__ == '__main__':
    unittest.main()
