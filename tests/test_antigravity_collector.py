"""Focused tests for Antigravity ingestion/views, sources migration, and Outbox concurrency."""
from __future__ import annotations

import json
import os
import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from awb import archive_views, raw_archive, session_identity
from awb.collector import Outbox, make_event, queue_capture_upgrade, scan_antigravity
from awb.db import Database
from awb.ingest import receive_batch
from awb.models import Batch, Envelope
from awb.session_catalog import catalog as session_catalog, install as install_catalog
from awb.usage_projection import UsageProjection, use_snapshot


class AntigravityCollectorTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.old_cache = os.environ.get("AWB_QUERY_CACHE_DIR")
        os.environ["AWB_QUERY_CACHE_DIR"] = str(self.root / "cache")

    def tearDown(self):
        if self.old_cache is None:
            os.environ.pop("AWB_QUERY_CACHE_DIR", None)
        else:
            os.environ["AWB_QUERY_CACHE_DIR"] = self.old_cache
        self.tmp.cleanup()

    def test_legacy_sources_migration_preserves_data_and_fk_integrity(self):
        db_path = self.root / "legacy.db"
        at = "2026-11-15T10:00:00Z"
        dev_id = str(uuid4())
        codex_sid = str(uuid4())
        hermes_sid = str(uuid4())
        ag_sid = str(uuid4())

        # Create a legacy database with old CHECK(agent IN ('codex','hermes')) on sources.
        with sqlite3.connect(db_path) as conn:
            conn.executescript("""
                CREATE TABLE schema_version(version INTEGER NOT NULL);
                INSERT INTO schema_version VALUES(1);
                CREATE TABLE devices(
                  id TEXT PRIMARY KEY, name TEXT NOT NULL, os TEXT NOT NULL, environment TEXT NOT NULL,
                  token_hash TEXT UNIQUE NOT NULL, registered_at TEXT NOT NULL, last_heartbeat TEXT,
                  last_scan TEXT, pending_count INTEGER NOT NULL DEFAULT 0, last_error TEXT,
                  revoked_at TEXT
                );
                CREATE TABLE sources(
                  id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES devices(id),
                  agent TEXT NOT NULL CHECK(agent IN ('codex','hermes')),
                  profile TEXT NOT NULL, execution_surface TEXT NOT NULL DEFAULT 'unknown',
                  capability_json TEXT NOT NULL DEFAULT '{}', last_scan TEXT, last_event TEXT, last_error TEXT,
                  created_at TEXT NOT NULL, UNIQUE(device_id,agent,profile)
                );
                CREATE TABLE sessions(
                  id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id),
                  native_id TEXT NOT NULL, agent TEXT NOT NULL, device_id TEXT,
                  title TEXT, cwd TEXT, created_at TEXT, last_activity TEXT,
                  content_policy TEXT NOT NULL DEFAULT 'full_content', archived INTEGER NOT NULL DEFAULT 0,
                  UNIQUE(source_id,native_id)
                );
            """)
            conn.execute(
                "INSERT INTO devices(id,name,os,environment,token_hash,registered_at) VALUES(?,?,?,?,?,?)",
                (dev_id, "MacMini", "Darwin", "test", "hash-1", at),
            )
            conn.execute(
                "INSERT INTO sources(id,device_id,agent,profile,created_at) VALUES(?,?,?,?,?)",
                (codex_sid, dev_id, "codex", "default", at),
            )
            conn.execute(
                "INSERT INTO sources(id,device_id,agent,profile,created_at) VALUES(?,?,?,?,?)",
                (hermes_sid, dev_id, "hermes", "default", at),
            )
            conn.execute(
                "INSERT INTO sessions(id,source_id,native_id,agent,device_id,title,created_at) VALUES(?,?,?,?,?,?,?)",
                ("sess-1", codex_sid, "native-1", "codex", dev_id, "Existing Codex", at),
            )
            conn.commit()

        db = Database(db_path)
        db.initialize()
        # Idempotent re-initialize.
        db.initialize()

        with db.tx() as conn:
            sources = conn.execute("SELECT id,agent FROM sources ORDER BY agent").fetchall()
            self.assertEqual([(r["id"], r["agent"]) for r in sources], [(codex_sid, "codex"), (hermes_sid, "hermes")])
            self.assertEqual(conn.execute("SELECT title FROM sessions WHERE id='sess-1'").fetchone()[0], "Existing Codex")
            conn.execute(
                "INSERT INTO sources(id,device_id,agent,profile,created_at) VALUES(?,?,?,?,?)",
                (ag_sid, dev_id, "antigravity", "default", at),
            )
            self.assertEqual(conn.execute("PRAGMA foreign_key_check").fetchall(), [])

    def _build_mock_antigravity_root(self) -> tuple[Path, Path]:
        ag_root = self.root / "antigravity"
        (ag_root / "annotations").mkdir(parents=True, exist_ok=True)
        # Create conversation_summaries.db
        with sqlite3.connect(ag_root / "conversation_summaries.db") as conn:
            conn.executescript("""
                CREATE TABLE conversation_summaries(
                  conversation_id TEXT PRIMARY KEY,
                  title TEXT NOT NULL DEFAULT '',
                  workspace_uris TEXT NOT NULL DEFAULT '',
                  parent_conversation_id TEXT NOT NULL DEFAULT '',
                  nesting_depth INTEGER NOT NULL DEFAULT 0,
                  agent_name TEXT NOT NULL DEFAULT '',
                  last_modified_time TEXT NOT NULL DEFAULT '',
                  last_user_input_time TEXT NOT NULL DEFAULT ''
                );
            """)
            conn.execute(
                "INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?,?)",
                (
                    "conv-main",
                    "Main Antigravity Session",
                    '["file:///tmp/my%20project"]',
                    "",
                    0,
                    "",
                    "2026-12-05T10:05:00Z",
                    "2026-12-05T10:00:00Z",
                ),
            )
            conn.execute(
                "INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?,?)",
                (
                    "conv-sub",
                    "",
                    '["file:///tmp/my%20project"]',
                    "conv-main",
                    1,
                    "researcher",
                    "2026-12-05T10:03:00Z",
                    "",
                ),
            )
            conn.commit()

        # Fallback title in annotations pbtxt for conv-sub
        (ag_root / "annotations" / "conv-sub.pbtxt").write_text(
            'title:"Subagent Research Task"  last_user_view_time:{seconds:1796477835}\n',
            encoding="utf-8",
        )

        # Transcript for conv-main (with trailing RUNNING step!)
        main_log = ag_root / "brain" / "conv-main" / ".system_generated" / "logs" / "transcript_full.jsonl"
        main_log.parent.mkdir(parents=True, exist_ok=True)
        main_records = [
            {
                "step_index": 0,
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-05T10:00:00Z",
                "content": "<USER_REQUEST>\nBuild feature with Bearer abcdef12345678901234567890\n</USER_REQUEST>",
            },
            {
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-05T10:01:00Z",
                "model": "gemini-4-neon-high",
                "input_tokens": 1000,
                "cache_read_tokens": 2000,
                "output_tokens": 150,
                "tool_calls": [
                    {"name": "write_file", "args": {"Path": "/tmp/my project/new_file.py", "Content": "x=1"}},
                    {"name": "edit_file", "args": {"Path": "/tmp/my project/app.py", "Target": "a", "Replacement": "b"}},
                    {"name": "read_file", "args": {"Path": "/tmp/my project/README.md"}},
                ],
            },
            {
                "step_index": 2,
                "type": "GENERIC",
                "status": "DONE",
                "created_at": "2026-12-05T10:01:30Z",
                "content": "Tool output noise that should not become a message",
            },
            {
                "step_index": 3,
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-05T10:02:00Z",
                "model": "gemini-4-neon-high",
                "input_tokens": 500,
                "cache_read_tokens": 4000,
                "output_tokens": 300,
                "content": "All done!",
            },
            {
                "step_index": 4,
                "type": "PLANNER_RESPONSE",
                "status": "ERROR",
                "created_at": "2026-12-05T10:02:30Z",
                "model": "gemini-4-neon-high",
                "input_tokens": 200,
                "cache_read_tokens": 100,
                "output_tokens": 10,
            },
            {
                "step_index": 5,
                "type": "PLANNER_RESPONSE",
                "status": "RUNNING",
                "created_at": "2026-12-05T10:03:00Z",
                "model": "gemini-4-neon-high",
                "input_tokens": 999,
                "cache_read_tokens": 0,
                "output_tokens": 0,
            },
        ]
        main_log.write_text(
            "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in main_records),
            encoding="utf-8",
        )

        # Transcript for conv-sub
        sub_log = ag_root / "brain" / "conv-sub" / ".system_generated" / "logs" / "transcript_full.jsonl"
        sub_log.parent.mkdir(parents=True, exist_ok=True)
        sub_records = [
            {
                "step_index": 0,
                "type": "SYSTEM_MESSAGE",
                "status": "DONE",
                "created_at": "2026-12-05T10:01:10Z",
                "content": "System prompt message",
            },
            {
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-05T10:01:50Z",
                "model": "gemini-4-neon-high",
                "input_tokens": 400,
                "cache_read_tokens": 600,
                "output_tokens": 50,
                "content": "Subagent finished.",
            },
        ]
        sub_log.write_text(
            "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in sub_records),
            encoding="utf-8",
        )
        return ag_root, main_log

    def _deliver_outbox(self, db: Database, device_id: str, outbox: Outbox) -> int:
        delivered = 0
        while True:
            pending = outbox.pending(100)
            if not pending:
                break
            entries = []
            for row in pending:
                event = json.loads(row["event_json"])
                Envelope.model_validate(event)
                entries.append({
                    "seq": row["seq"],
                    "observation": json.loads(row["observation_json"]),
                    "event": event,
                })
            batch = Batch.model_validate({
                "batch_id": str(uuid4()),
                "collector_id": device_id,
                "outbox_epoch": outbox.epoch(),
                "entries": entries,
            })
            result = receive_batch(db, device_id, batch)
            outbox.settle(result["receipts"], result["durable_ack_seq"])
            delivered += len(entries)
        return delivered

    def test_antigravity_end_to_end_ingestion_projection_and_views(self):
        ag_root, main_log = self._build_mock_antigravity_root()
        db = Database(self.root / "awb.db")
        db.initialize()
        raw_archive.initialize(db)
        outbox = Outbox(self.root / "outbox.db")

        device_id = str(uuid4())
        source_id = str(uuid4())
        at = "2026-12-05T10:00:00Z"
        with db.tx() as conn:
            conn.execute(
                "INSERT INTO devices(id,name,os,environment,token_hash,registered_at) VALUES(?,?,?,?,?,?)",
                (device_id, "TestMac", "Darwin", "test", "tok-hash", at),
            )
            conn.execute(
                "INSERT INTO sources(id,device_id,agent,profile,capability_json,created_at) VALUES(?,?,?,?,?,?)",
                (source_id, device_id, "antigravity", "default", json.dumps({"content_policy": "full_content"}), at),
            )

        source = {
            "id": source_id,
            "agent": "antigravity",
            "profile": "default",
            "root": str(ag_root),
            "content_policy": "full_content",
            "environment_id": None,
        }

        # First scan: step 5 (RUNNING) must be deferred; all other facts queued.
        added1 = scan_antigravity(source, outbox, device_id)
        self.assertGreater(added1, 0)
        # Verify step 5 was NOT queued yet.
        pending_events = [json.loads(r["event_json"]) for r in outbox.pending(200)]
        self.assertFalse(any(e["content"]["native_fact_id"] == "step:5" for e in pending_events))

        # Deliver first scan to server DB.
        self._deliver_outbox(db, device_id, outbox)

        # Second scan with no changes: MUST be 100% idempotent (0 new facts).
        added2 = scan_antigravity(source, outbox, device_id)
        self.assertEqual(added2, 0)

        # Complete trailing step 5 (RUNNING -> DONE) in transcript.
        lines = main_log.read_text(encoding="utf-8").splitlines()
        step5 = json.loads(lines[-1])
        step5["status"] = "DONE"
        step5["input_tokens"] = 300
        step5["cache_read_tokens"] = 500
        step5["output_tokens"] = 40
        step5["content"] = "Follow-up complete"
        lines[-1] = json.dumps(step5, ensure_ascii=False)
        main_log.write_text("\n".join(lines) + "\n", encoding="utf-8")

        # Third scan picks up completed step 5 (and updated session record_bytes) cleanly.
        added3 = scan_antigravity(source, outbox, device_id)
        self.assertGreater(added3, 0)
        self._deliver_outbox(db, device_id, outbox)

        # Fourth scan: 0 new facts (zero double-counting).
        self.assertEqual(scan_antigravity(source, outbox, device_id), 0)

        # Build UsageProjection and verify all read-side views!
        worker = UsageProjection(db)
        worker.prepare()
        self.assertTrue(worker.step())

        # Expected token totals:
        # conv-main: step1(1000,2000,150) + step3(500,4000,300) + step4(200,100,10) + step5(300,500,40)
        #            = fresh 2000, cached 6600, output 500, requests 4
        # conv-sub:  step1(400,600,50) = fresh 400, cached 600, output 50, requests 1
        # Total: fresh=2400, cached=7200, input=9600, output=550, total=10150, requests=5
        with use_snapshot(db):
            usage_res = archive_views.usage(db, "2026-12-05", "2026-12-05", "UTC")
            model_res = archive_views.model_report(db, "2026-12-05", "2026-12-05", "UTC")
            req_res = archive_views.requests(db, "antigravity", "conv-main", "2026-12-05", "2026-12-05", "UTC")

        self.assertEqual(usage_res["summary"]["fresh_input_tokens"], 2400)
        self.assertEqual(usage_res["summary"]["cached_input_tokens"], 7200)
        self.assertEqual(usage_res["summary"]["input_tokens"], 9600)
        self.assertEqual(usage_res["summary"]["output_tokens"], 550)
        self.assertEqual(usage_res["summary"]["total_tokens"], 10150)
        self.assertEqual(usage_res["summary"]["requests"], 5)
        self.assertEqual(usage_res["sources"]["antigravity"]["status"], "archived")
        self.assertEqual(usage_res["sources"]["antigravity"]["total_tokens"], 10150)
        self.assertEqual(usage_res["session_counts"], {"interactive": 1, "internal": 1, "unknown": 0, "total": 2})

        self.assertEqual(len(model_res["models"]), 1)
        self.assertEqual(model_res["models"][0]["agent"], "antigravity")
        self.assertEqual(model_res["models"][0]["model"], "gemini-4-neon-high")
        self.assertEqual(model_res["models"][0]["total_tokens"], 10150)
        self.assertEqual(len(model_res["points"]), 5)

        self.assertEqual(req_res["count"], 4)
        self.assertEqual(req_res["precision"], "request")

        # Activity view (estimated turn duration from USER_INPUT 10:00:00 -> PLANNER_RESPONSE 10:02:00 = 120s)
        act_res = archive_views.activity(db, "2026-12-05", "2026-12-05", "UTC", agent="antigravity")
        self.assertEqual(act_res["by_agent"]["antigravity"]["agent_ms"], 120000)

        # Browser views: conversation vs internal vs all (cold path + SessionCatalog recent path)
        conv_browser = archive_views.browser(
            db, "2026-12-05", "2026-12-05", "UTC", agent="antigravity", sort="oldest", session_scope="conversation"
        )
        self.assertEqual(conv_browser["session_count"], 1)
        self.assertEqual(conv_browser["sessions"][0]["native_id"], "conv-main")
        self.assertEqual(conv_browser["sessions"][0]["title"], "Main Antigravity Session")
        self.assertEqual(conv_browser["sessions"][0]["session_kind"], "interactive")

        internal_browser = archive_views.browser(
            db, "2026-12-05", "2026-12-05", "UTC", agent="antigravity", sort="oldest", session_scope="internal"
        )
        self.assertEqual(internal_browser["session_count"], 1)
        self.assertEqual(internal_browser["sessions"][0]["native_id"], "conv-sub")
        self.assertEqual(internal_browser["sessions"][0]["title"], "Subagent Research Task")
        self.assertEqual(internal_browser["sessions"][0]["session_kind"], "internal")

        install_catalog(db)
        cat = session_catalog(db)
        cat.register("2026-12-05", "2026-12-05", "UTC", None)
        for _ in range(4):
            cat.step(max_keys=32)
        recent_all = archive_views.browser(
            db, "2026-12-05", "2026-12-05", "UTC", agent="antigravity", session_scope="all"
        )
        self.assertEqual(recent_all["session_count"], 2)
        self.assertEqual(recent_all["counts"]["antigravity"], 2)

        # Conversation view: USER_REQUEST stripped, Bearer redacted, GENERIC/SYSTEM_MESSAGE omitted
        convo = archive_views.conversation(db, "antigravity", "conv-main", device_id=device_id)
        self.assertEqual(convo["count"], 3)  # step:0 user, step:3 assistant, step:5 assistant
        self.assertEqual(convo["items"][0]["role"], "user")
        self.assertNotIn("<USER_REQUEST>", convo["items"][0]["body"])
        self.assertNotIn("abcdef1234567890", convo["items"][0]["body"])
        self.assertIn("[REDACTED]", convo["items"][0]["body"])
        self.assertEqual(convo["items"][0]["content_state"], "redacted")
        self.assertEqual(convo["items"][1]["body"], "All done!")
        self.assertEqual(convo["items"][2]["body"], "Follow-up complete")

        # Inspector view: cwd, record_bytes, sources, structured file_events
        insp = archive_views.inspector(db, "antigravity", "conv-main", device_id=device_id)
        self.assertEqual(insp["cwd"], "/tmp/my project")
        self.assertEqual(insp["record_bytes"], main_log.stat().st_size)
        self.assertEqual([s["path"] for s in insp["sources"]], [str(main_log.resolve())])
        self.assertEqual(insp["unique_file_count"], 2)
        self.assertEqual(insp["possible_file_count"], 1)
        self.assertEqual(
            {(e["relation"], e["native_path"]) for e in insp["file_events"]},
            {
                ("created", "/tmp/my project/new_file.py"),
                ("modified", "/tmp/my project/app.py"),
                ("referenced", "/tmp/my project/README.md"),
            },
        )

        # created_counts + session_metadata cache invalidation check
        counts1 = session_identity.created_counts(db, "2026-12-05", "2026-12-05", "UTC", agent="antigravity")
        self.assertEqual(counts1["created"], {"interactive": 1, "internal": 1, "unknown": 0, "total": 2})
        self.assertEqual(counts1["interactive_sources"], {"desktop": 1})
        # Cache hit call
        counts2 = session_identity.created_counts(db, "2026-12-05", "2026-12-05", "UTC", agent="antigravity")
        self.assertEqual(counts2["created"], counts1["created"])

        # Add a third session and verify cache invalidates immediately!
        extra_ev = make_event(
            source_id, "conv-extra", "session.observed", "session", "1", 0, "2026-12-05T11:00:00Z",
            {"title": "Extra", "created_at": "2026-12-05T11:00:00Z", "session_source": "desktop"},
            device_id, None,
        )
        outbox.append(source_id, "extra", 1, "fp", "conv-extra", [extra_ev])
        self._deliver_outbox(db, device_id, outbox)
        counts3 = session_identity.created_counts(db, "2026-12-05", "2026-12-05", "UTC", agent="antigravity")
        self.assertEqual(counts3["created"], {"interactive": 2, "internal": 1, "unknown": 0, "total": 3})

    def test_outbox_concurrent_write_stress_zero_sqlite_busy(self):
        outbox_path = self.root / "stress-outbox.db"
        outbox = Outbox(outbox_path)
        # Also open a second Outbox instance against the same file to test cross-connection busy_timeout!
        outbox_peer = Outbox(outbox_path)
        sid = str(uuid4())
        dev = str(uuid4())
        config = {"sources": [{"id": sid, "agent": "antigravity", "content_policy": "full_content"}]}
        # Mark capture upgrade done so fast read-only path is exercised too.
        outbox.mark_once("full-capture-v1:" + sid)
        self.assertEqual(queue_capture_upgrade(config, outbox), 0)

        errors: list[Exception] = []

        def writer_worker(ob: Outbox, worker_idx: int):
            try:
                for i in range(40):
                    ev = make_event(
                        sid, f"sess-{worker_idx}", "message.observed", f"m:{worker_idx}:{i}", "1", i,
                        "2026-12-05T10:00:00Z",
                        {"native_message_id": f"m:{worker_idx}:{i}", "role": "user", "input_origin": "human",
                         "content_state": "full", "omission_reason": None, "body": f"msg {worker_idx}-{i}",
                         "source_text_char_count": 8, "finalized": True},
                        dev, None,
                    )
                    ob.append(sid, f"loc-{worker_idx}", i + 1, "fp", f"sess-{worker_idx}", [ev])
                    if i % 10 == 0:
                        queue_capture_upgrade(config, ob)
            except Exception as exc:
                errors.append(exc)

        def settler_worker(ob: Outbox):
            try:
                for _ in range(50):
                    rows = ob.pending(20)
                    if rows:
                        max_seq = max(r["seq"] for r in rows)
                        receipts = [
                            {"seq": r["seq"], "status": "accepted", "receipt_id": f"rcpt-{r['seq']}"}
                            for r in rows
                        ]
                        ob.settle(receipts, max_seq)
            except Exception as exc:
                errors.append(exc)

        threads = [
            threading.Thread(target=writer_worker, args=(outbox, 1)),
            threading.Thread(target=writer_worker, args=(outbox_peer, 2)),
            threading.Thread(target=settler_worker, args=(outbox,)),
        ]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=30)

        self.assertEqual(errors, [])
        # Settle any remaining rows and verify compaction.
        while True:
            rem = outbox.pending(100)
            if not rem:
                break
            max_seq = max(r["seq"] for r in rem)
            outbox.settle(
                [{"seq": r["seq"], "status": "accepted", "receipt_id": f"rcpt-final-{r['seq']}"} for r in rem],
                max_seq,
            )
        with outbox.connect() as conn:
            total = conn.execute("SELECT COUNT(*) FROM outbox").fetchone()[0]
            uncompacted = conn.execute(
                "SELECT COUNT(*) FROM outbox WHERE state='acked' AND (event_json<>'{}' OR observation_json<>'{}')"
            ).fetchone()[0]
        self.assertEqual(total, 80)
        self.assertEqual(uncompacted, 0)

    def test_realtime_skips_noop_append_and_closes_hermes_first(self):
        from awb.realtime import scan

        hermes_db = self.root / "state.db"
        with sqlite3.connect(hermes_db) as conn:
            conn.executescript("""
                CREATE TABLE sessions(id TEXT,title TEXT,cwd TEXT,started_at REAL,source TEXT);
                CREATE TABLE messages(id INTEGER,session_id TEXT,role TEXT,content TEXT,timestamp REAL);
            """)
            conn.execute("INSERT INTO sessions VALUES('s1','Hello',NULL,1796477000,'desktop')")
            conn.execute("INSERT INTO messages VALUES(1,'s1','user','hi',1796477001)")
            conn.commit()

        outbox = Outbox(self.root / "rt-outbox.db")
        sid = str(uuid4())
        dev = str(uuid4())
        src = {"id": sid, "agent": "hermes", "root": str(hermes_db), "content_policy": "stats_only"}
        outbox.append(sid, "realtime-messages-v1", 0, "realtime", None, [])

        r1 = scan(src, outbox, dev)
        self.assertGreater(r1["queued"], 0)
        self.assertEqual(r1["scanned_message_id"], 1)

        # Second scan with no new messages: outbox.append must NOT be called for the locator cursor no-op!
        real_append = outbox.append
        calls = []

        def spy_append(*args, **kwargs):
            calls.append(args)
            return real_append(*args, **kwargs)

        with patch.object(outbox, "append", side_effect=spy_append):
            r2 = scan(src, outbox, dev)
        self.assertEqual(r2["queued"], 0)
        # Only realtime-session:s1 append (if any) ran, NOT the no-op locator append!
        self.assertFalse(any(a[1] == "realtime-messages-v1" for a in calls))


if __name__ == "__main__":
    unittest.main()
