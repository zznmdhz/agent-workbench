"""Focused regression tests for backend caching, watermark invalidation,
batched search/reads, session catalog retention, and freshness thresholds.
"""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from awb import archive, archive_views, freshness, query_model, raw_archive, session_catalog, usage_projection
from awb.api import create_app
from awb.auth import token_hash
from awb.db import Database
from awb.session_identity import created_counts


class PerfAndStabilityTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.prev_cache = os.environ.get('AWB_QUERY_CACHE_DIR')
        os.environ['AWB_QUERY_CACHE_DIR'] = str(self.root / 'cache')
        self.db = Database(self.root / 'perf-test.db')
        self.db.initialize()
        archive.initialize(self.db)
        raw_archive.initialize(self.db)

    def tearDown(self):
        query_model.close(self.db)
        if self.prev_cache is None:
            os.environ.pop('AWB_QUERY_CACHE_DIR', None)
        else:
            os.environ['AWB_QUERY_CACHE_DIR'] = self.prev_cache
        self.tmp.cleanup()

    def _install_durable_triggers(self):
        session_catalog.install(self.db)
        usage_projection.install(self.db)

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

    def test_heartbeat_does_not_invalidate_query_model_while_real_fact_write_does(self):
        self._install_durable_triggers()
        self._seed_device('dev-1')
        self._put_fact(
            'dev-1', 'message', 'codex', 'sess-1', 'm1', '2026-11-10T02:00:00Z',
            {'message_id': 'm1', 'role': 'user', 'body': 'hello world', 'preview': 'hello world', 'final': 1},
        )

        with query_model.model(self.db) as proj:
            rows = proj.read('message', 'dev-1', '2026-11-10T00:00:00Z', '2026-11-11T00:00:00Z', summaries=True)
            self.assertEqual(len(rows), 1)
            gen1 = proj.conn.execute("SELECT value FROM meta WHERE key='generation'").fetchone()[0]
            scopes1 = set(proj.scopes)
            self.assertTrue(scopes1)
            self.assertTrue(proj._has_durable_triggers)

        wm1 = query_model.archive_watermark(self.db)

        # Simulate collector heartbeat writes to devices (unrelated to archive_facts)
        with self.db.tx() as c:
            c.execute("UPDATE devices SET last_heartbeat='2026-11-10T02:05:00Z', pending_count=0 WHERE id='dev-1'")

        wm2 = query_model.archive_watermark(self.db)
        cwm1 = query_model.catalog_watermark(self.db)
        self.assertEqual(wm1, wm2)

        with query_model.model(self.db) as proj:
            gen2 = proj.conn.execute("SELECT value FROM meta WHERE key='generation'").fetchone()[0]
            self.assertEqual(gen1, gen2)
            self.assertEqual(proj.scopes, scopes1)

        # Usage-only insert MUST invalidate archive_watermark, NOT catalog_watermark or message scopes!
        self._put_fact(
            'dev-1', 'usage', 'codex', 'sess-1', 'u-only-1', '2026-11-10T02:06:00Z',
            {'request_id': 'u-only-1', 'model': 'gpt-test', 'input_tokens': 50, 'output_tokens': 10},
        )
        self.assertNotEqual(query_model.archive_watermark(self.db), wm2)
        self.assertEqual(query_model.catalog_watermark(self.db), cwm1)
        with query_model.model(self.db) as proj:
            gen_after_usage = proj.conn.execute("SELECT value FROM meta WHERE key='generation'").fetchone()[0]
            self.assertEqual(gen_after_usage, gen2)
            self.assertEqual(proj.scopes, scopes1)

        # Real insert into archive_facts MUST immediately invalidate
        self._put_fact(
            'dev-1', 'message', 'codex', 'sess-1', 'm2', '2026-11-10T02:10:00Z',
            {'message_id': 'm2', 'role': 'assistant', 'body': 'second reply', 'preview': 'second reply', 'final': 1},
        )
        wm3 = query_model.archive_watermark(self.db)
        self.assertNotEqual(wm2, wm3)

        with query_model.model(self.db) as proj:
            gen3 = proj.conn.execute("SELECT value FROM meta WHERE key='generation'").fetchone()[0]
            self.assertNotEqual(gen2, gen3)
            rows = proj.read('message', 'dev-1', '2026-11-10T00:00:00Z', '2026-11-11T00:00:00Z', summaries=True)
            self.assertEqual(len(rows), 2)

        # Real delete from archive_facts MUST immediately invalidate
        with self.db.tx() as c:
            c.execute("DELETE FROM archive_facts WHERE fact_id='m2'")
        wm4 = query_model.archive_watermark(self.db)
        self.assertNotEqual(wm3, wm4)
        with query_model.model(self.db) as proj:
            rows = proj.read('message', 'dev-1', '2026-11-10T00:00:00Z', '2026-11-11T00:00:00Z', summaries=True)
            self.assertEqual(len(rows), 1)

        # Device alias change MUST immediately invalidate
        raw_archive.bind_device_alias(self.db, 'dev-old', 'dev-1', evidence='test alias')
        wm5 = query_model.archive_watermark(self.db)
        self.assertNotEqual(wm4, wm5)

    def test_fallback_without_triggers_invalidates_on_every_commit(self):
        # Durable triggers are NOT installed on self.db here
        self._seed_device('dev-1')
        self._put_fact(
            'dev-1', 'message', 'codex', 'sess-1', 'm1', '2026-11-10T02:00:00Z',
            {'message_id': 'm1', 'role': 'user', 'body': 'v1', 'preview': 'v1', 'final': 1},
        )
        wm1 = query_model.archive_watermark(self.db)
        self.assertEqual(wm1[0], 'dv')
        with query_model.model(self.db) as proj:
            self.assertFalse(proj._has_durable_triggers)
            gen1 = proj.conn.execute("SELECT value FROM meta WHERE key='generation'").fetchone()[0]
            self.assertEqual(len(proj.read('message', 'dev-1')), 1)

        with self.db.tx() as c:
            c.execute("UPDATE devices SET last_heartbeat='2026-11-10T02:05:00Z' WHERE id='dev-1'")
        wm2 = query_model.archive_watermark(self.db)
        self.assertNotEqual(wm1, wm2)
        with query_model.model(self.db) as proj:
            gen2 = proj.conn.execute("SELECT value FROM meta WHERE key='generation'").fetchone()[0]
            self.assertNotEqual(gen1, gen2)

    def test_bodies_batch_multi_chunk_exact_order(self):
        self._install_durable_triggers()
        self._seed_device('dev-1')
        with self.db.tx() as c:
            for i in range(255):
                archive._upsert_local(
                    c, 'dev-1', 'message', 'codex', f'sess-{i % 7}', f'm-{i:04d}',
                    f'2026-11-10T02:{i // 60:02d}:{i % 60:02d}Z',
                    {'message_id': f'm-{i:04d}', 'role': 'user', 'body': f'payload-body-{i}', 'preview': f'payload-body-{i}', 'final': 1},
                )
        with query_model.model(self.db) as proj:
            rows = proj.read('message', 'dev-1')
            self.assertEqual(len(rows), 255)
            full = proj.bodies(rows)
            self.assertEqual(len(full), 255)
            for meta_row, full_row in zip(rows, full):
                self.assertEqual(full_row['fact_id'], meta_row['fact_id'])
                idx = int(meta_row['fact_id'].split('-')[1])
                self.assertEqual(full_row['body'], f'payload-body-{idx}')

    def test_search_messages_exact_unicode_and_body_chars(self):
        self._install_durable_triggers()
        self._seed_device('dev-1')
        deep_body = ('x' * 220) + ' 深层关键字 Straße needle_deep'
        self._put_fact('dev-1', 'session', 'codex', 's-preview', 's-preview', '2026-11-10T03:00:00Z',
                       {'title': 'Session Preview', 'first_at': '2026-11-10T02:00:00Z', 'last_at': '2026-11-10T03:00:00Z'})
        self._put_fact('dev-1', 'message', 'codex', 's-preview', 'm1', '2026-11-10T02:00:00Z',
                       {'message_id': 'm1', 'role': 'user', 'body': 'First message with Codex inside preview',
                        'preview': 'First message with Codex inside preview', 'final': 1})
        self._put_fact('dev-1', 'message', 'codex', 's-preview', 'm2', '2026-11-10T02:05:00Z',
                       {'message_id': 'm2', 'role': 'assistant', 'body': 'Second reply', 'preview': 'Second reply', 'final': 1})

        self._put_fact('dev-1', 'session', 'hermes', 's-deep', 's-deep', '2026-11-10T03:00:00Z',
                       {'title': 'Session Deep', 'first_at': '2026-11-10T02:00:00Z', 'last_at': '2026-11-10T03:00:00Z'})
        self._put_fact('dev-1', 'message', 'hermes', 's-deep', 'd1', '2026-11-10T02:00:00Z',
                       {'message_id': 'd1', 'role': 'user', 'body': 'no match here', 'preview': 'no match here', 'final': 1})
        self._put_fact('dev-1', 'message', 'hermes', 's-deep', 'd2', '2026-11-10T02:01:00Z',
                       {'message_id': 'd2', 'role': 'assistant', 'body': deep_body, 'preview': deep_body[:160], 'final': 1})
        self._put_fact('dev-1', 'message', 'hermes', 's-deep', 'd3', '2026-11-10T02:02:00Z',
                       {'message_id': 'd3', 'role': 'assistant', 'body': '', 'preview': '', 'final': 1})

        keys = {('dev-1', 'codex', 's-preview'), ('dev-1', 'hermes', 's-deep')}

        # Unicode casefold: 'strasse' MUST match 'Straße' deep inside body!
        full_rows = list(raw_archive.search_messages(
            self.db, None, '2026-11-10T00:00:00Z', '2026-11-11T00:00:00Z', 'strasse', keys,
            first_match_per_session=False,
        ))
        fast_rows = list(raw_archive.search_messages(
            self.db, None, '2026-11-10T00:00:00Z', '2026-11-11T00:00:00Z', 'strasse', keys,
            first_match_per_session=True,
        ))
        self.assertEqual(
            [(r['native_id'], r['body_chars'], r['_content_match']) for r in full_rows],
            [(r['native_id'], r['body_chars'], r['_content_match']) for r in fast_rows],
        )
        matched_deep = [r for r in fast_rows if r['_content_match'] is not None]
        self.assertEqual(len(matched_deep), 1)
        self.assertEqual(matched_deep[0]['native_id'], 's-deep')
        self.assertEqual(matched_deep[0]['_content_match'], deep_body[:160])

        # Browser end-to-end check + cache invalidation on write
        res1 = archive_views.browser(self.db, '2026-11-10', '2026-11-10', 'UTC', query='深层关键字')
        self.assertEqual(res1['session_count'], 1)
        self.assertEqual(res1['sessions'][0]['native_id'], 's-deep')
        self.assertEqual(res1['sessions'][0]['text_chars'], len('no match here') + len(deep_body))

        # Add another matching session and verify browser search cache invalidates immediately
        self._put_fact('dev-1', 'session', 'codex', 's-new', 's-new', '2026-11-10T04:00:00Z',
                       {'title': 'New Session', 'first_at': '2026-11-10T04:00:00Z', 'last_at': '2026-11-10T04:00:00Z'})
        self._put_fact('dev-1', 'message', 'codex', 's-new', 'n1', '2026-11-10T04:00:00Z',
                       {'message_id': 'n1', 'role': 'user', 'body': '包含深层关键字的新消息', 'preview': '包含深层关键字的新消息', 'final': 1})
        res2 = archive_views.browser(self.db, '2026-11-10', '2026-11-10', 'UTC', query='深层关键字')
        self.assertEqual(res2['session_count'], 2)

    def test_usage_model_corrections_cache_reloads_on_change_and_delete(self):
        corr_path = self.db.path.with_name('usage-model-corrections.json')
        rule = {
            'source_id': 'src-1', 'native_id': 'sess-1',
            'start_at': '2026-11-10T01:00:00Z', 'through_at': '2026-11-10T02:00:00Z',
            'model': 'model-v1',
        }
        row = {
            'agent': 'codex', 'source_id': 'src-1', 'native_id': 'sess-1', 'model': 'unknown',
            'precision': 'counter_interval',
            'interval_start': '2026-11-10T01:10:00Z', 'occurred_at': '2026-11-10T01:50:00Z',
        }
        corr_path.write_text(json.dumps([rule]), encoding='utf-8')
        self.assertEqual(raw_archive._correct_usage_models(self.db, [row])[0]['model'], 'model-v1')

        # Update file -> cache must invalidate immediately
        rule['model'] = 'model-v2-updated'
        corr_path.write_text(json.dumps([rule]), encoding='utf-8')
        self.assertEqual(raw_archive._correct_usage_models(self.db, [row])[0]['model'], 'model-v2-updated')

        # Delete file -> must fall back cleanly
        corr_path.unlink()
        self.assertEqual(raw_archive._correct_usage_models(self.db, [row])[0]['model'], 'unknown')

    def test_status_overview_activity_session_counts_caches_invalidate_cleanly(self):
        self._install_durable_triggers()
        self._seed_device('dev-1')
        worker = usage_projection.projection(self.db)
        worker.prepare()
        worker.enabled = True

        self._put_fact('dev-1', 'session', 'codex', 's1', 's1', '2026-11-10T02:00:00Z',
                       {'title': 'Title One', 'created_at': '2026-11-10T02:00:00Z',
                        'session_kind': 'interactive', 'session_source': 'cli',
                        'first_at': '2026-11-10T02:00:00Z', 'last_at': '2026-11-10T02:10:00Z'})
        self._put_fact('dev-1', 'message', 'codex', 's1', 'm1', '2026-11-10T02:00:00Z',
                       {'message_id': 'm1', 'role': 'user', 'body': 'hi', 'preview': 'hi', 'final': 1})
        self._put_fact('dev-1', 'usage', 'codex', 's1', 'u1', '2026-11-10T02:01:00Z',
                       {'request_id': 'u1', 'model': 'gpt-test', 'input_tokens': 100, 'output_tokens': 25})
        worker.step()

        app = create_app(self.db.path)
        client = TestClient(app)

        # Warm all 4 caches
        st1 = archive.status(self.db)
        dev1_facts = next(d['facts'] for d in st1['devices'] if d['id'] == 'dev-1')
        self.assertEqual(dev1_facts, 3)
        # Mutating returned status dict must NOT pollute cache
        st1['devices'][0]['facts'] = 999999
        st1_again = archive.status(self.db)
        self.assertEqual(next(d['facts'] for d in st1_again['devices'] if d['id'] == 'dev-1'), 3)

        sc1 = created_counts(self.db, '2026-11-10', '2026-11-10', 'UTC')
        self.assertEqual(sc1['created']['total'], 1)
        act1 = archive_views.activity(self.db, '2026-11-10', '2026-11-10', 'UTC')
        self.assertEqual(len(act1['sessions']), 1)
        ov1 = client.get('/v1/mvp/overview', params={'day': '2026-11-10', 'tz': 'UTC'}).json()
        self.assertEqual(ov1['usage']['summary']['total_tokens'], 125)
        self.assertEqual(ov1['usage']['sessions'][0]['title'], 'Title One')

        # Second call hits cache and matches identically
        ov1_cached = client.get('/v1/mvp/overview', params={'day': '2026-11-10', 'tz': 'UTC'}).json()
        self.assertEqual(ov1_cached['usage']['summary']['total_tokens'], 125)

        # Real writes: new session, new message, new usage -> every cache MUST invalidate!
        self._put_fact('dev-1', 'session', 'codex', 's2', 's2', '2026-11-10T03:00:00Z',
                       {'title': 'Title Two', 'created_at': '2026-11-10T03:00:00Z',
                        'session_kind': 'interactive', 'session_source': 'cli',
                        'first_at': '2026-11-10T03:00:00Z', 'last_at': '2026-11-10T03:10:00Z'})
        self._put_fact('dev-1', 'message', 'codex', 's2', 'm2', '2026-11-10T03:00:00Z',
                       {'message_id': 'm2', 'role': 'user', 'body': 'yo', 'preview': 'yo', 'final': 1})
        self._put_fact('dev-1', 'usage', 'codex', 's2', 'u2', '2026-11-10T03:01:00Z',
                       {'request_id': 'u2', 'model': 'gpt-test', 'input_tokens': 200, 'output_tokens': 50})
        worker.step()

        st2 = archive.status(self.db)
        self.assertEqual(next(d['facts'] for d in st2['devices'] if d['id'] == 'dev-1'), 6)
        sc2 = created_counts(self.db, '2026-11-10', '2026-11-10', 'UTC')
        self.assertEqual(sc2['created']['total'], 2)
        act2 = archive_views.activity(self.db, '2026-11-10', '2026-11-10', 'UTC')
        self.assertEqual(len(act2['sessions']), 2)
        ov2 = client.get('/v1/mvp/overview', params={'day': '2026-11-10', 'tz': 'UTC'}).json()
        self.assertEqual(ov2['usage']['summary']['total_tokens'], 375)

    def test_session_catalog_retains_more_scopes_and_batched_reader_parity(self):
        self.assertEqual(session_catalog._MAX_SCOPES, 16)
        self._install_durable_triggers()
        self._seed_device('dev-1')
        for i in range(6):
            day = f'2026-11-{10 + i:02d}'
            self._put_fact('dev-1', 'session', 'codex', f's-{i}', f's-{i}', f'{day}T02:00:00Z',
                           {'title': f'S{i}', 'first_at': f'{day}T02:00:00Z', 'last_at': f'{day}T02:05:00Z'})
            self._put_fact('dev-1', 'message', 'codex', f's-{i}', f'm-{i}', f'{day}T02:00:00Z',
                           {'message_id': f'm-{i}', 'role': 'user', 'body': f'msg {i}', 'preview': f'msg {i}', 'final': 1})

        cat = session_catalog.SessionCatalog(self.db)
        for i in range(6):
            day = f'2026-11-{10 + i:02d}'
            cat.register(day, day, 'UTC', None)
        for _ in range(20):
            if not cat.step(max_keys=32):
                break
        # All 6 scopes must stay ready (previously _MAX_SCOPES=4 evicted 2!)
        for i in range(6):
            day = f'2026-11-{10 + i:02d}'
            q = cat.query(day, day, 'UTC', None, agent=None, query='', limit=50, offset=0, session_scope='all')
            self.assertEqual(q['projection']['state'], 'ready')
            self.assertEqual(q['session_count'], 1)
            self.assertEqual(q['sessions'][0]['native_id'], f's-{i}')

    def test_freshness_thresholds(self):
        runtime_dir = self.root / 'runtime'
        (runtime_dir / 'logs').mkdir(parents=True, exist_ok=True)
        status_file = runtime_dir / 'logs' / 'realtime-status.json'

        def check(age_s, status_val='ok', pending=0, backlog=False):
            finished = (datetime.now(timezone.utc) - timedelta(seconds=age_s)).isoformat()
            status_file.write_text(json.dumps({
                'status': status_val,
                'finished_at': finished,
                'realtime_pending': pending,
                'history_pending': 0,
                'received_waiting_ack': 0,
                'scan_backlog': backlog,
                'collector_device_id': 'dev-1',
                'scans': [],
            }), encoding='utf-8')
            with patch.dict(os.environ, {'AWB_RUNTIME_ROOT': str(runtime_dir)}):
                return freshness.status(self.db)['status']

        self.assertEqual(check(10), 'local_source_current')
        self.assertEqual(check(40), 'local_source_current')
        self.assertEqual(check(50), 'catching_up')
        self.assertEqual(check(115), 'catching_up')
        self.assertEqual(check(10, pending=2), 'catching_up')
        self.assertEqual(check(10, backlog=True), 'catching_up')
        self.assertEqual(check(125), 'transport_stale_or_error')
        self.assertEqual(check(5, status_val='error'), 'transport_stale_or_error')


if __name__ == '__main__':
    unittest.main()
