"""Tests for filtering Antigravity subagent/swarm sessions out of session lists
while preserving 100% of their tokens, duration, cost, budget, and raw facts.
"""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from uuid import uuid4

from fastapi.testclient import TestClient

from awb import (
    activity_projection,
    archive,
    archive_views,
    budget,
    collector,
    ingest,
    pricing,
    query_model,
    raw_archive,
    session_catalog,
    session_identity,
    usage_projection,
)
from awb.api import create_app
from awb.auth import token_hash
from awb.db import Database
from awb.models import Batch


class AntigravitySubagentFilterTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.prev_cache = os.environ.get('AWB_QUERY_CACHE_DIR')
        os.environ['AWB_QUERY_CACHE_DIR'] = str(self.root / 'cache')
        self.db = Database(self.root / 'subagent-filter-test.db')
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
        at = '2026-12-07T00:00:00Z'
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

    def _seed_mixed_sessions(self) -> None:
        # 1. Antigravity interactive main conversation (02:00 - 02:02 = 2m, 1M fresh tokens)
        self._put_fact('dev-1', 'session', 'antigravity', 'ag-main', 'ag-main', '2026-12-07T02:00:00Z', {
            'title': 'Main Feature Build',
            'created_at': '2026-12-07T02:00:00Z',
            'session_kind': 'interactive',
            'session_source': 'desktop',
            'first_at': '2026-12-07T02:00:00Z',
            'last_at': '2026-12-07T02:02:00Z',
        })
        self._put_fact('dev-1', 'message', 'antigravity', 'ag-main', 'm1', '2026-12-07T02:00:00Z', {
            'message_id': 'm1', 'role': 'user', 'body': 'sharedmarker build feature', 'preview': 'sharedmarker build feature', 'final': 1,
        })
        self._put_fact('dev-1', 'message', 'antigravity', 'ag-main', 'm2', '2026-12-07T02:02:00Z', {
            'message_id': 'm2', 'role': 'assistant', 'body': 'main done', 'preview': 'main done', 'final': 1,
        })
        self._put_fact('dev-1', 'usage', 'antigravity', 'ag-main', 'u-ag-main', '2026-12-07T02:01:00Z', {
            'raw_archive_version': 1, 'quantity_semantics': 'incremental', 'usage_key': 'ag_req',
            'native_fact_id': 'u-ag-main', 'source_time': '2026-12-07T02:01:00Z',
            'model': 'gemini-4-neon-high', 'input_tokens': 1_000_000, 'cached_input_tokens': 0,
            'cache_creation_tokens': 0, 'output_tokens': 0, 'api_call_count': 1,
        })

        # 2. Antigravity subagent/swarm session (03:00 - 03:03 = 3m, 2M fresh tokens)
        self._put_fact('dev-1', 'session', 'antigravity', 'ag-sub-04096176', 'ag-sub-04096176', '2026-12-07T03:00:00Z', {
            'title': '',
            'created_at': '2026-12-07T03:00:00Z',
            'session_kind': 'internal',
            'session_source': 'subagent',
            'parent_session_id': 'ag-main',
            'first_at': '2026-12-07T03:00:00Z',
            'last_at': '2026-12-07T03:03:00Z',
        })
        self._put_fact('dev-1', 'message', 'antigravity', 'ag-sub-04096176', 'sm1', '2026-12-07T03:00:00Z', {
            'message_id': 'sm1', 'role': 'user', 'body': 'sharedmarker swarm task', 'preview': 'sharedmarker swarm task', 'final': 1,
        })
        self._put_fact('dev-1', 'message', 'antigravity', 'ag-sub-04096176', 'sm2', '2026-12-07T03:03:00Z', {
            'message_id': 'sm2', 'role': 'assistant', 'body': 'swarm done', 'preview': 'swarm done', 'final': 1,
        })
        self._put_fact('dev-1', 'usage', 'antigravity', 'ag-sub-04096176', 'u-ag-sub', '2026-12-07T03:02:00Z', {
            'raw_archive_version': 1, 'quantity_semantics': 'incremental', 'usage_key': 'ag_req',
            'native_fact_id': 'u-ag-sub', 'source_time': '2026-12-07T03:02:00Z',
            'model': 'gemini-4-neon-high', 'input_tokens': 2_000_000, 'cached_input_tokens': 0,
            'cache_creation_tokens': 0, 'output_tokens': 0, 'api_call_count': 1,
        })

        # 3. Codex internal subagent session (04:00 - 04:01 = 1m, 500k fresh tokens)
        self._put_fact('dev-1', 'session', 'codex', 'cx-sub', 'cx-sub', '2026-12-07T04:00:00Z', {
            'title': 'Codex Subagent Task',
            'created_at': '2026-12-07T04:00:00Z',
            'session_kind': 'internal',
            'session_source': 'subagent',
            'first_at': '2026-12-07T04:00:00Z',
            'last_at': '2026-12-07T04:01:00Z',
        })
        self._put_fact('dev-1', 'message', 'codex', 'cx-sub', 'cm1', '2026-12-07T04:00:00Z', {
            'message_id': 'cm1', 'role': 'user', 'body': 'sharedmarker codex sub', 'preview': 'sharedmarker codex sub', 'final': 1,
        })
        self._put_fact('dev-1', 'message', 'codex', 'cx-sub', 'cm2', '2026-12-07T04:01:00Z', {
            'message_id': 'cm2', 'role': 'assistant', 'body': 'codex done', 'preview': 'codex done', 'final': 1,
        })
        self._put_fact('dev-1', 'usage', 'codex', 'cx-sub', 'u-cx-sub', '2026-12-07T04:00:30Z', {
            'request_id': 'u-cx-sub', 'model': 'gemini-4-neon-high',
            'input_tokens': 500_000, 'cached_input_tokens': 0, 'output_tokens': 0,
        })

        pricing.save_pricing(self.db, {
            'schema_version': 2,
            'currency': 'USD',
            'fx_usd_to_cny': 7.0,
            'models': {
                'gemini-4-neon-high': {
                    'input_per_1m': 3.0,
                    'cached_input_per_1m': 0.15,
                    'cache_write_per_1m': 0.0,
                    'output_per_1m': 15.0,
                    'tier': 'Google Official',
                    'source': 'models.dev',
                    'effective_from': '2026-12-01',
                },
            },
            'prefixes': [],
            'history': [],
        })

        worker = usage_projection.projection(self.db)
        worker.prepare()
        worker.enabled = True
        worker.step()

        cat = session_catalog.catalog(self.db)
        cat.register('2026-12-07', '2026-12-07', 'UTC', None)
        for _ in range(5):
            cat.step(max_keys=32)

    def test_http_sessions_hides_antigravity_subagents_across_all_scopes_and_paths(self):
        self._seed_mixed_sessions()
        app = create_app(self.db.path)
        with TestClient(app) as client:
            # 1. SessionCatalog fast path (sort=recent, no query):
            for scope, expected_ids, expected_ag_count in [
                ('conversation', ['ag-main'], 1),
                ('internal', ['cx-sub'], 0),
                ('all', ['cx-sub', 'ag-main'], 1),
            ]:
                r = client.get('/v1/mvp/activity/sessions', params={
                    'day': '2026-12-07', 'tz': 'UTC', 'session_scope': scope,
                })
                self.assertEqual(r.status_code, 200)
                data = r.json()
                ids = [s['native_id'] for s in data['sessions']]
                self.assertEqual(ids, expected_ids, f'scope={scope}')
                self.assertEqual(data['session_count'], len(expected_ids), f'scope={scope}')
                self.assertEqual(data['counts']['antigravity'], expected_ag_count, f'scope={scope}')

            # Pagination check (limit=1, offset=0 and offset=1 on scope=all):
            p0 = client.get('/v1/mvp/activity/sessions', params={
                'day': '2026-12-07', 'tz': 'UTC', 'session_scope': 'all', 'limit': 1, 'offset': 0,
            }).json()
            p1 = client.get('/v1/mvp/activity/sessions', params={
                'day': '2026-12-07', 'tz': 'UTC', 'session_scope': 'all', 'limit': 1, 'offset': 1,
            }).json()
            self.assertEqual(p0['session_count'], 2)
            self.assertEqual([p0['sessions'][0]['native_id'], p1['sessions'][0]['native_id']], ['cx-sub', 'ag-main'])

            # 2. query_browser SQL path (non-recent sort & title search):
            for params in [
                {'day': '2026-12-07', 'tz': 'UTC', 'session_scope': 'all', 'sort': 'duration_desc'},
                {'day': '2026-12-07', 'tz': 'UTC', 'session_scope': 'internal', 'sort': 'oldest'},
                {'day': '2026-12-07', 'tz': 'UTC', 'session_scope': 'all', 'q': 'antigravity', 'search_in': 'title'},
            ]:
                data = client.get('/v1/mvp/activity/sessions', params=params).json()
                ids = [s['native_id'] for s in data['sessions']]
                self.assertNotIn('ag-sub-04096176', ids, f'leaked in {params}')

            # 3. _browser_uncached content-search path + cache key isolation:
            r_hidden = client.get('/v1/mvp/activity/sessions', params={
                'day': '2026-12-07', 'tz': 'UTC', 'session_scope': 'all',
                'q': 'sharedmarker', 'search_in': 'content',
            }).json()
            self.assertEqual({s['native_id'] for s in r_hidden['sessions']}, {'ag-main', 'cx-sub'})
            self.assertEqual(r_hidden['session_count'], 2)
            self.assertEqual(r_hidden['counts']['antigravity'], 1)

            # Explicit exclude_antigravity_subagents=false returns ag-sub across all paths!
            r_shown_search = client.get('/v1/mvp/activity/sessions', params={
                'day': '2026-12-07', 'tz': 'UTC', 'session_scope': 'all',
                'q': 'sharedmarker', 'search_in': 'content', 'exclude_antigravity_subagents': 'false',
            }).json()
            self.assertEqual({s['native_id'] for s in r_shown_search['sessions']}, {'ag-main', 'ag-sub-04096176', 'cx-sub'})
            self.assertEqual(r_shown_search['session_count'], 3)
            self.assertEqual(r_shown_search['counts']['antigravity'], 2)

            r_shown_fast = client.get('/v1/mvp/activity/sessions', params={
                'day': '2026-12-07', 'tz': 'UTC', 'session_scope': 'all',
                'exclude_antigravity_subagents': 'false',
            }).json()
            self.assertEqual(r_shown_fast['session_count'], 3)
            self.assertEqual(r_shown_fast['counts']['antigravity'], 2)
            self.assertIn('ag-sub-04096176', [s['native_id'] for s in r_shown_fast['sessions']])

            r_shown_internal = client.get('/v1/mvp/activity/sessions', params={
                'day': '2026-12-07', 'tz': 'UTC', 'session_scope': 'internal',
                'exclude_antigravity_subagents': 'false',
            }).json()
            self.assertEqual({s['native_id'] for s in r_shown_internal['sessions']}, {'ag-sub-04096176', 'cx-sub'})

    def test_stats_usage_activity_and_budget_preserve_subagent_totals(self):
        self._seed_mixed_sessions()

        # Total tokens across all 3 sessions = 1M + 2M + 0.5M = 3.5M
        # Antigravity tokens = 1M + 2M = 3.0M
        # Cost @ $3/1M = $10.50 total ($9.00 Antigravity, $1.50 Codex)
        u = archive_views.usage(self.db, '2026-12-07', '2026-12-07', 'UTC')
        self.assertEqual(u['summary']['total_tokens'], 3_500_000)
        self.assertEqual(u['sources']['antigravity']['total_tokens'], 3_000_000)
        self.assertEqual(u['cost']['estimated_spend_usd'], 10.5)
        self.assertEqual(u['cost']['by_agent']['antigravity']['estimated_spend_usd'], 9.0)
        self.assertEqual(u['kind_breakdown']['interactive']['total_tokens'], 1_000_000)
        self.assertEqual(u['kind_breakdown']['internal']['total_tokens'], 2_500_000)
        self.assertEqual(u['session_counts'], {'interactive': 1, 'internal': 2, 'unknown': 0, 'total': 3})
        # Top Sessions display list excludes Antigravity subagent while keeping ag-main & cx-sub
        self.assertEqual({s['native_id'] for s in u['sessions']}, {'ag-main', 'cx-sub'})

        # Activity duration preserves all 6 minutes (2m + 3m + 1m) and Antigravity's 5 minutes (2m + 3m)
        act = archive_views.activity(self.db, '2026-12-07', '2026-12-07', 'UTC')
        self.assertEqual(act['summary']['agent_ms'], 6 * 60 * 1000)
        self.assertEqual(act['summary']['wall_ms'], 6 * 60 * 1000)
        self.assertEqual(act['by_agent']['antigravity']['agent_ms'], 5 * 60 * 1000)

        # Budget status preserves 100% of subagent spend & tokens
        bs = budget.budget_status(self.db, '2026-12-07', 'UTC')
        self.assertEqual(bs['today']['equivalent_api_usd'], 10.5)
        self.assertEqual(bs['today']['priced_tokens'], 3_500_000)
        self.assertEqual(bs['by_agent']['antigravity']['today_api_usd'], 9.0)
        self.assertEqual(bs['by_agent']['antigravity']['today_tokens'], 3_000_000)

    def test_collector_swarm_marker_fallback_classifies_subagent_without_dropping_facts(self):
        ag_root = self.root / 'antigravity_home'
        # No conversation_summaries.db at all -> parent_session_id=None, nesting_depth=0!
        swarm_log = ag_root / 'brain' / 'swarm-conv-1' / '.system_generated' / 'logs' / 'transcript_full.jsonl'
        swarm_log.parent.mkdir(parents=True, exist_ok=True)
        swarm_log.write_text(
            '\n'.join(json.dumps(r, ensure_ascii=False) for r in [
                {
                    'step_index': 0, 'type': 'SYSTEM_MESSAGE', 'status': 'DONE',
                    'created_at': '2026-12-07T08:00:00Z',
                    'content': '<swarm_worker>\nYou are worker-1.\n</swarm_worker>',
                },
                {
                    'step_index': 1, 'type': 'PLANNER_RESPONSE', 'status': 'DONE',
                    'created_at': '2026-12-07T08:01:00Z', 'model': 'gemini-4-neon-high',
                    'input_tokens': 5000, 'cache_read_tokens': 1000, 'output_tokens': 200,
                    'content': 'Done work.',
                },
            ]) + '\n',
            encoding='utf-8',
        )

        desk_log = ag_root / 'brain' / 'desk-conv-1' / '.system_generated' / 'logs' / 'transcript_full.jsonl'
        desk_log.parent.mkdir(parents=True, exist_ok=True)
        desk_log.write_text(
            '\n'.join(json.dumps(r, ensure_ascii=False) for r in [
                {
                    'step_index': 0, 'type': 'USER_INPUT', 'status': 'DONE',
                    'created_at': '2026-12-07T08:05:00Z',
                    'content': 'Please fix the dashboard chart.',
                },
                {
                    'step_index': 1, 'type': 'PLANNER_RESPONSE', 'status': 'DONE',
                    'created_at': '2026-12-07T08:06:00Z', 'model': 'gemini-4-neon-high',
                    'input_tokens': 3000, 'cache_read_tokens': 500, 'output_tokens': 100,
                    'content': 'Chart fixed.',
                },
            ]) + '\n',
            encoding='utf-8',
        )

        dev_id = str(uuid4())
        src_id = str(uuid4())
        self._seed_device(dev_id)
        with self.db.tx() as c:
            c.execute(
                'INSERT INTO sources(id,device_id,agent,profile,capability_json,created_at) VALUES(?,?,?,?,?,?)',
                (src_id, dev_id, 'antigravity', 'default', json.dumps({'content_policy': 'full_content'}), '2026-12-07T08:00:00Z'),
            )

        outbox = collector.Outbox(self.root / 'outbox.db')
        source = {
            'id': src_id, 'agent': 'antigravity', 'profile': 'default',
            'root': str(ag_root), 'content_policy': 'full_content', 'environment_id': None,
        }
        added = collector.scan_antigravity(source, outbox, dev_id)
        self.assertGreater(added, 0)

        pending = outbox.pending(200)
        batch = Batch.model_validate({
            'batch_id': str(uuid4()),
            'collector_id': dev_id,
            'outbox_epoch': outbox.epoch(),
            'entries': [
                {'seq': r['seq'], 'observation': json.loads(r['observation_json']), 'event': json.loads(r['event_json'])}
                for r in pending
            ],
        })
        ingest.receive_batch(self.db, dev_id, batch)

        meta = session_identity.session_metadata(self.db)
        swarm_meta = meta[(dev_id, 'antigravity', 'swarm-conv-1')]
        desk_meta = meta[(dev_id, 'antigravity', 'desk-conv-1')]
        self.assertEqual(swarm_meta['session_source'], 'subagent')
        self.assertEqual(swarm_meta['session_kind'], 'internal')
        self.assertEqual(desk_meta['session_source'], 'desktop')
        self.assertEqual(desk_meta['session_kind'], 'interactive')

        # All usage facts from BOTH sessions are collected (6200 + 3600 = 9800 tokens)!
        worker = usage_projection.projection(self.db)
        worker.prepare()
        worker.enabled = True
        worker.step()
        u = archive_views.usage(self.db, '2026-12-07', '2026-12-07', 'UTC')
        self.assertEqual(u['summary']['total_tokens'], 9800)


if __name__ == '__main__':
    unittest.main()
