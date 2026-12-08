"""Regression tests for outbox drain efficiency, ACK prefix advancement,
Antigravity CHECKPOINT token capture, targeted realtime scanning, and boot-grace freshness.
"""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from awb import archive, archive_views, collector, db as db_mod, freshness, ingest, models, raw_archive, realtime


def _write_jsonl(path: Path, records: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as fh:
        for rec in records:
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")


class SyncRobustnessTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.db = db_mod.Database(self.root / "awb.db")
        self.db.initialize()
        raw_archive.initialize(self.db)

    def tearDown(self):
        self.tmp.cleanup()

    def test_outbox_pending_fills_unsent_gaps_before_replaying_receipted(self):
        outbox = collector.Outbox(self.root / "outbox.db")
        sid = str(uuid4())
        dev = str(uuid4())
        facts = [
            collector.make_event(
                sid, "s1", "file.observed", f"f-{i}", "1", i, "2026-12-07T01:00:00Z",
                {
                    "native_file_event_id": f"f-{i}",
                    "native_path": f"/tmp/a{i}.py",
                    "cwd": "/tmp",
                    "root_ref": None,
                    "relative_path": f"a{i}.py",
                    "relation": "referenced",
                    "operation_status": "observed",
                    "run_ref": None,
                    "evidence_refs": [],
                },
                dev, None,
            )
            if i % 2 == 0
            else collector.make_event(
                sid, "s1", "usage.observed", f"u-{i}", "1", i, "2026-12-07T01:00:00Z",
                {
                    "usage_key": "antigravity_request",
                    "quantity_semantics": "incremental",
                    "coverage_scope": "request",
                    "model": "gemini-4-neon-high",
                    "provider": "google",
                    "source_time": "2026-12-07T01:00:00Z",
                    "input_tokens": 100,
                    "cached_input_tokens": 200,
                    "cache_creation_tokens": 0,
                    "output_tokens": 50,
                    "total_tokens": 350,
                    "api_call_count": 1,
                },
                dev, None,
            )
            for i in range(10)
        ]
        outbox.append(sid, "loc-1", 10, "fp-1", "s1", facts)

        # Realtime lane picks traffic_class=10 rows (odd indices -> seqs 2,4,6,8,10)
        rt_batch = outbox.pending(limit=10, prefer_realtime=True)
        rt_seqs = [r["seq"] for r in rt_batch if json.loads(r["event_json"])["content"]["fact_kind"] == "usage.observed"]
        # Mark only realtime rows as receipted (waiting contiguous ACK because seq 1 is still unsent)
        outbox.settle(
            [{"seq": s, "status": "accepted", "receipt_id": f"r-{s}"} for s in rt_seqs],
            durable_ack=0,
        )

        # FIFO gap-fill (prefer_realtime=False) must pick ONLY unsent rows (receipt_id IS NULL) first!
        gap_batch = outbox.pending(limit=10, prefer_realtime=False)
        self.assertEqual(len(gap_batch), 5)
        self.assertTrue(all(r["receipt_id"] is None for r in gap_batch))

        # Mark those gap rows as receipted without advancing durable_ack (simulating server DB restore loss)
        outbox.settle(
            [{"seq": r["seq"], "status": "accepted", "receipt_id": f"r-{r['seq']}"} for r in gap_batch],
            durable_ack=0,
        )
        # Now no unsent rows remain -> prefer_realtime=False falls back to FIFO replay to self-heal!
        heal_batch = outbox.pending(limit=10, prefer_realtime=False)
        self.assertEqual([r["seq"] for r in heal_batch], list(range(1, 11)))

    def test_ingest_acks_advances_past_2000_contiguous_receipts_in_one_call(self):
        dev = str(uuid4())
        epoch = str(uuid4())
        now = "2026-12-07T01:00:00Z"
        with self.db.tx() as conn:
            conn.execute(
                "INSERT INTO devices(id,name,os,environment,token_hash,registered_at) VALUES(?,?,?,?,?,?)",
                (dev, "mini", "Darwin", "local", "hash-1", now),
            )
            conn.execute(
                "INSERT INTO streams(collector_id,epoch,durable_ack,projected_ack,server_epoch) VALUES(?,?,?,?,?)",
                (dev, epoch, 0, 0, str(uuid4())),
            )
            conn.executemany(
                "INSERT INTO deliveries(collector_id,epoch,seq,event_id,body_hash,status,receipt_id,received_at) VALUES(?,?,?,?,?,?,?,?)",
                [(dev, epoch, seq, f"ev-{seq}", "bh", "accepted", f"rcpt-{seq}", now) for seq in range(1, 2505)],
            )
            durable, projected = ingest._acks(conn, dev, epoch)
        self.assertEqual(durable, 2504)
        self.assertEqual(projected, 2504)

    def test_antigravity_checkpoint_usage_and_backfill_and_targeted_only_files(self):
        ag_root = self.root / "ag"
        c1 = ag_root / "brain" / "conv-1" / ".system_generated" / "logs" / "transcript_full.jsonl"
        c2 = ag_root / "brain" / "conv-2" / ".system_generated" / "logs" / "transcript_full.jsonl"
        _write_jsonl(c1, [
            {"type": "PLANNER_RESPONSE", "step_index": 1, "status": "DONE", "created_at": "2026-12-07T08:00:00Z",
             "model": "gemini-4-neon-high", "input_tokens": 1000, "cache_read_tokens": 5000, "output_tokens": 100},
            {"type": "CHECKPOINT", "step_index": 2, "status": "DONE", "created_at": "2026-12-07T08:05:00Z",
             "model": None, "input_tokens": 2660, "cache_read_tokens": 511339, "output_tokens": 6020},
            {"type": "CHECKPOINT", "step_index": 3, "status": "DONE", "created_at": "2026-12-07T08:06:00Z",
             "model": None, "input_tokens": None, "cache_read_tokens": None, "output_tokens": None},
        ])
        _write_jsonl(c2, [
            {"type": "PLANNER_RESPONSE", "step_index": 1, "status": "DONE", "created_at": "2026-12-07T08:10:00Z",
             "model": "gemini-4-neon-high", "input_tokens": 500, "cache_read_tokens": 0, "output_tokens": 50},
        ])
        outbox = collector.Outbox(self.root / "outbox.db")
        source = {"id": str(uuid4()), "agent": "antigravity", "root": str(ag_root), "content_policy": "full_content"}
        dev = str(uuid4())

        # only_files scans ONLY c1, not c2
        added = collector.scan_antigravity(source, outbox, dev, only_files=[c1])
        self.assertGreater(added, 0)
        rows = outbox.pending(limit=100)
        usage_events = [json.loads(r["event_json"])["content"] for r in rows if json.loads(r["event_json"])["content"]["fact_kind"] == "usage.observed"]
        self.assertEqual(len(usage_events), 2)
        self.assertEqual({u["payload"]["usage_key"] for u in usage_events}, {"antigravity_request", "antigravity_checkpoint"})
        self.assertTrue(all(u["native_session_id"] == "conv-1" for u in usage_events))
        chk = next(u for u in usage_events if u["payload"]["usage_key"] == "antigravity_checkpoint")
        self.assertEqual(chk["payload"]["total_tokens"], 2660 + 511339 + 6020)

        # Verify one-time checkpoint backfill works without touching live cursors
        outbox2 = collector.Outbox(self.root / "outbox2.db")
        # Pretend live cursor is already at EOF of c1
        st = c1.stat()
        outbox2.append(source["id"], str(c1), st.st_size, f"{st.st_dev}:{st.st_ino}", "conv-1", [])
        bf_added = collector.backfill_antigravity_checkpoint_usage_once(source, outbox2, dev)
        self.assertEqual(bf_added, 1)
        # Cursor unchanged
        cur = outbox2.cursor(source["id"], str(c1))
        self.assertEqual(cur["offset"], st.st_size)
        # Second call is a no-op due to marker
        self.assertEqual(collector.backfill_antigravity_checkpoint_usage_once(source, outbox2, dev), 0)

    def test_freshness_boot_grace_avoids_false_alarm_after_server_start(self):
        runtime_dir = self.root / "runtime"
        (runtime_dir / "logs").mkdir(parents=True, exist_ok=True)
        status_file = runtime_dir / "logs" / "realtime-status.json"
        now = datetime.now(timezone.utc)

        # Pre-boot ConnectError written 5s before server started 3s ago -> catching_up
        status_file.write_text(json.dumps({
            "status": "error",
            "error_class": "ConnectError",
            "finished_at": (now - timedelta(seconds=8)).isoformat(),
            "realtime_pending": 10,
            "history_pending": 0,
            "received_waiting_ack": 0,
            "collector_device_id": "dev-1",
            "scans": [],
        }), encoding="utf-8")
        with patch.dict(os.environ, {
            "AWB_RUNTIME_ROOT": str(runtime_dir),
            "AWB_SERVER_STARTED_AT": (now - timedelta(seconds=3)).isoformat(),
        }):
            res = freshness.status(self.db)
        self.assertEqual(res["status"], "catching_up")

        # Post-boot ConnectError (finished_at AFTER server started) -> genuine transport_stale_or_error
        status_file.write_text(json.dumps({
            "status": "error",
            "error_class": "ConnectError",
            "finished_at": (now - timedelta(seconds=1)).isoformat(),
            "realtime_pending": 10,
            "history_pending": 0,
            "received_waiting_ack": 0,
            "collector_device_id": "dev-1",
            "scans": [],
        }), encoding="utf-8")
        with patch.dict(os.environ, {
            "AWB_RUNTIME_ROOT": str(runtime_dir),
            "AWB_SERVER_STARTED_AT": (now - timedelta(seconds=5)).isoformat(),
        }):
            res2 = freshness.status(self.db)
        self.assertEqual(res2["status"], "transport_stale_or_error")

    def test_realtime_reconnect_backoff_scales_and_caps_within_boot_grace(self):
        self.assertEqual(realtime._sleep_seconds({"status": "ok", "realtime_pending": 5}, 0), 0.3)
        self.assertEqual(realtime._sleep_seconds({"status": "ok", "history_pending": 5}, 0), 0.5)
        self.assertEqual(realtime._sleep_seconds({"status": "ok"}, 0), 3.0)
        err = {"status": "error", "error_class": "ConnectError"}
        self.assertEqual([realtime._sleep_seconds(err, n) for n in (1, 2, 3, 4, 5, 10)],
                         [3.0, 6.0, 12.0, 24.0, 25.0, 25.0])
        other = {"status": "error", "error_class": "RuntimeError"}
        self.assertEqual([realtime._sleep_seconds(other, n) for n in (1, 2, 3, 4)],
                         [3.0, 6.0, 12.0, 15.0])

    def test_outbox_prune_acked_preserves_pending_and_dedupes_heads(self):
        outbox = collector.Outbox(self.root / "outbox-prune.db")
        sid = str(uuid4())
        dev = str(uuid4())
        facts = [
            collector.make_event(
                sid, f"s-{i}", "session.observed", "session", f"r-{i}", 0, "2026-12-07T01:00:00Z",
                {"title": f"Session {i}", "cwd": "/tmp", "created_at": "2026-12-07T01:00:00Z"},
                dev, None,
            )
            for i in range(12)
        ]
        outbox.append(sid, "loc-1", 12, "fp-1", "s-0", facts)
        # Settle seqs 1..8 as acked; leave 9..12 as pending!
        outbox.settle(
            [{"seq": s, "status": "accepted", "receipt_id": f"r-{s}"} for s in range(1, 9)],
            durable_ack=8,
        )
        # maybe_prune_and_vacuum must skip while pending rows exist
        skipped = outbox.maybe_prune_and_vacuum(keep_recent=2, prune_threshold=1)
        self.assertEqual(skipped.get("skipped"), "pending_rows")
        self.assertEqual(outbox.count_pending(), 4)

        # Direct prune_acked(keep_recent=2, vacuum=True) deletes ONLY old acked (seqs 1..6), NEVER pending (9..12)
        res = outbox.prune_acked(keep_recent=2, vacuum=True)
        self.assertEqual(res["deleted"], 6)
        self.assertTrue(res["vacuumed"])
        self.assertEqual(outbox.count_pending(), 4)
        with closing(outbox.connect()) as c:
            acked_seqs = [r[0] for r in c.execute("SELECT seq FROM outbox WHERE state='acked' ORDER BY seq")]
            pending_seqs = [r[0] for r in c.execute("SELECT seq FROM outbox WHERE state='pending' ORDER BY seq")]
        self.assertEqual(acked_seqs, [7, 8])
        self.assertEqual(pending_seqs, [9, 10, 11, 12])

        # Pruned session.observed event_id is still deduplicated via acked_fact_heads!
        self.assertTrue(outbox.has_event(facts[0]["event_id"]))
        readded = outbox.append(sid, "loc-1", 12, "fp-1", "s-0", [facts[0]], advance_cursor=False)
        self.assertEqual(readded, 0)
        self.assertEqual(outbox.count_pending(), 4)

        # Once all rows settle, maybe_prune_and_vacuum prunes & vacuums cleanly
        outbox.settle(
            [{"seq": s, "status": "accepted", "receipt_id": f"r-{s}"} for s in range(9, 13)],
            durable_ack=12,
        )
        auto = outbox.maybe_prune_and_vacuum(keep_recent=2, prune_threshold=1)
        self.assertEqual(auto["deleted"], 4)
        self.assertTrue(auto["vacuumed"])
        with closing(outbox.connect()) as c:
            self.assertEqual([r[0] for r in c.execute("SELECT seq FROM outbox ORDER BY seq")], [11, 12])

    def test_ingest_acks_bridges_permanent_autoincrement_gap_but_never_skips_quarantine(self):
        dev = str(uuid4())
        epoch = str(uuid4())
        now = "2026-12-08T01:00:00Z"
        with self.db.tx() as conn:
            conn.execute(
                "INSERT INTO devices(id,name,os,environment,token_hash,registered_at) VALUES(?,?,?,?,?,?)",
                (dev, "mini", "Darwin", "local", "hash-2", now),
            )
            conn.execute(
                "INSERT INTO streams(collector_id,epoch,durable_ack,projected_ack,server_epoch) VALUES(?,?,?,?,?)",
                (dev, epoch, 10, 10, str(uuid4())),
            )
            # Deliveries exist at 15..20, leaving a permanent void at 11..14
            conn.executemany(
                "INSERT INTO deliveries(collector_id,epoch,seq,event_id,body_hash,status,receipt_id,received_at) VALUES(?,?,?,?,?,?,?,?)",
                [(dev, epoch, seq, f"ev-{seq}", "bh", "accepted", f"rcpt-{seq}", now) for seq in range(15, 21)],
            )
            # Without min_unacked_seq, durable_ack stays stuck at 10
            durable_stuck, _ = ingest._acks(conn, dev, epoch)
            self.assertEqual(durable_stuck, 10)
            # With min_unacked_seq=15, the empty void 11..14 is bridged and 15..20 advance cleanly
            durable_healed, projected_healed = ingest._acks(conn, dev, epoch, min_unacked_seq=15)
            self.assertEqual(durable_healed, 20)
            self.assertEqual(projected_healed, 20)

        # Safety check: never skip a quarantined_pending delivery inside the range
        epoch2 = str(uuid4())
        with self.db.tx() as conn:
            conn.execute(
                "INSERT INTO streams(collector_id,epoch,durable_ack,projected_ack,server_epoch) VALUES(?,?,?,?,?)",
                (dev, epoch2, 10, 10, str(uuid4())),
            )
            conn.execute(
                "INSERT INTO deliveries(collector_id,epoch,seq,event_id,body_hash,status,receipt_id,received_at) VALUES(?,?,?,?,?,?,?,?)",
                (dev, epoch2, 12, "ev-q12", "bh", "quarantined_pending", "rcpt-q12", now),
            )
            conn.execute(
                "INSERT INTO deliveries(collector_id,epoch,seq,event_id,body_hash,status,receipt_id,received_at) VALUES(?,?,?,?,?,?,?,?)",
                (dev, epoch2, 15, "ev-a15", "bh", "accepted", "rcpt-a15", now),
            )
            durable_safe, _ = ingest._acks(conn, dev, epoch2, min_unacked_seq=15)
            self.assertEqual(durable_safe, 10)

        # Outbox.min_unacked_seq() returns the minimum seq of non-acked rows
        outbox = collector.Outbox(self.root / "outbox-gap.db")
        self.assertIsNone(outbox.min_unacked_seq())
        sid = str(uuid4())
        facts = [
            collector.make_event(
                sid, f"s-{i}", "session.observed", "session", f"r-{i}", 0, now,
                {"title": f"S{i}", "cwd": "/tmp", "created_at": now}, dev, None,
            )
            for i in range(4)
        ]
        outbox.append(sid, "loc-gap", 4, "fp-gap", "s-0", facts)
        self.assertEqual(outbox.min_unacked_seq(), 1)
        outbox.settle(
            [{"seq": 1, "status": "accepted", "receipt_id": "r1"},
             {"seq": 2, "status": "accepted", "receipt_id": "r2"}],
            durable_ack=2,
        )
        self.assertEqual(outbox.min_unacked_seq(), 3)

    def test_freshness_boot_grace_handles_ready_at_unreachable_and_stale_sleep(self):
        runtime_dir = self.root / "runtime2"
        (runtime_dir / "logs").mkdir(parents=True, exist_ok=True)
        status_file = runtime_dir / "logs" / "realtime-status.json"
        now = datetime.now(timezone.utc)

        # ConnectTimeout right before AWB_SERVER_READY_AT, within 45s grace -> catching_up
        status_file.write_text(json.dumps({
            "status": "error",
            "error_class": "ConnectTimeout",
            "finished_at": (now - timedelta(seconds=36)).isoformat(),
            "realtime_pending": 5,
            "history_pending": 0,
            "received_waiting_ack": 0,
            "collector_device_id": "dev-1",
            "scans": [],
        }), encoding="utf-8")
        with patch.dict(os.environ, {
            "AWB_RUNTIME_ROOT": str(runtime_dir),
            "AWB_SERVER_READY_AT": (now - timedelta(seconds=35)).isoformat(),
        }):
            res = freshness.status(self.db)
        self.assertEqual(res["status"], "catching_up")

        # Stale ok status written before sleep/shutdown -> catching_up during boot grace
        status_file.write_text(json.dumps({
            "status": "ok",
            "error_class": None,
            "finished_at": (now - timedelta(seconds=600)).isoformat(),
            "realtime_pending": 0,
            "history_pending": 0,
            "received_waiting_ack": 0,
            "collector_device_id": "dev-1",
            "scans": [],
        }), encoding="utf-8")
        with patch.dict(os.environ, {
            "AWB_RUNTIME_ROOT": str(runtime_dir),
            "AWB_SERVER_READY_AT": (now - timedelta(seconds=10)).isoformat(),
        }):
            res_sleep = freshness.status(self.db)
        self.assertEqual(res_sleep["status"], "catching_up")

        # Post-ready ConnectError -> genuine transport_stale_or_error
        status_file.write_text(json.dumps({
            "status": "error",
            "error_class": "ConnectError",
            "finished_at": (now - timedelta(seconds=2)).isoformat(),
            "realtime_pending": 5,
            "history_pending": 0,
            "received_waiting_ack": 0,
            "collector_device_id": "dev-1",
            "scans": [],
        }), encoding="utf-8")
        with patch.dict(os.environ, {
            "AWB_RUNTIME_ROOT": str(runtime_dir),
            "AWB_SERVER_READY_AT": (now - timedelta(seconds=10)).isoformat(),
        }):
            res_err = freshness.status(self.db)
        self.assertEqual(res_err["status"], "transport_stale_or_error")

    def test_archive_views_missing_cache_is_scoped_to_selected_date_range(self):
        archive.initialize(self.db)
        dev = str(uuid4())
        src = str(uuid4())
        epoch = str(uuid4())
        with self.db.tx() as conn:
            conn.execute(
                "INSERT INTO devices(id,name,os,environment,token_hash,registered_at) VALUES(?,?,?,?,?,?)",
                (dev, "mini", "Darwin", "local", "h", "2026-11-01T00:00:00Z"),
            )
            conn.execute(
                "INSERT INTO sources(id,device_id,agent,profile,capability_json,created_at) VALUES(?,?,?,?,?,?)",
                (src, dev, "hermes", "default", json.dumps({"content_policy": "full_content"}), "2026-11-01T00:00:00Z"),
            )
        old_usage = {
            "usage_key": "k-old",
            "quantity_semantics": "aggregate",
            "coverage_scope": "session_model",
            "model": "deepseek-v4-flash",
            "input_tokens": 1000,
            "output_tokens": 200,
            "cached_input_tokens": 500,
            "cache_read_tokens": 500,
            "cache_write_tokens": None,
            "api_call_count": 3,
            "first_seen": "2026-11-10T01:00:00Z",
            "last_seen": "2026-11-10T01:10:00Z",
            "total_tokens": 1200,
        }
        new_usage = {
            "usage_key": "k-new",
            "quantity_semantics": "aggregate",
            "coverage_scope": "session_model",
            "model": "deepseek-v4.1-flash",
            "input_tokens": 2000,
            "output_tokens": 300,
            "cached_input_tokens": 1500,
            "cache_read_tokens": 1500,
            "cache_write_tokens": 0,
            "api_call_count": 5,
            "first_seen": "2026-12-08T01:00:00Z",
            "last_seen": "2026-12-08T01:10:00Z",
            "total_tokens": 2300,
        }
        obs = {"observed_at": "2026-12-08T01:10:00Z", "adapter_version": "test", "source_locator": {"kind": "source_cursor", "value": "loc"}}
        entries = []
        for idx, (sid, at, payload) in enumerate([
            ("s-old", "2026-11-10T01:10:00Z", old_usage),
            ("s-new", "2026-12-08T01:10:00Z", new_usage),
        ], start=1):
            ev = collector.make_event(src, sid, "usage.observed", payload["usage_key"], "1", None, at, payload, dev, None)
            entries.append({"seq": idx, "observation": obs, "event": ev})
        batch = models.Batch(batch_id=uuid4(), collector_id=dev, outbox_epoch=epoch, entries=entries, min_unacked_seq=1)
        ingest.receive_batch(self.db, dev, batch)

        today_view = archive_views.usage(self.db, "2026-12-08", "2026-12-08", "Asia/Shanghai")
        self.assertGreater(today_view["sources"]["hermes"]["total_tokens"], 0)
        self.assertEqual(today_view["sources"]["hermes"]["missing_cache_write"], 0)
        self.assertEqual(today_view["sources"]["hermes"]["all_time_missing_cache_write"], 1)

        old_view = archive_views.usage(self.db, "2026-11-10", "2026-11-10", "Asia/Shanghai")
        self.assertGreater(old_view["sources"]["hermes"]["total_tokens"], 0)
        self.assertEqual(old_view["sources"]["hermes"]["missing_cache_write"], 1)
        self.assertEqual(old_view["sources"]["hermes"]["all_time_missing_cache_write"], 1)


if __name__ == "__main__":
    unittest.main()
