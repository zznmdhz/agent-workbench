"""End-to-end tests for UX Redesign v0.9 backend capabilities:
- Multi-dimensional trend breakdown (by_agent, by_kind)
- Overview pulse (period-over-period comparison, recent sessions, Nexus summary)
- Token sort, model filter, parent-subagent tree metadata, single-session summary & turn outline
- Global Cmd+K search & strictly read-only Nexus SQLite bridge (`nexus_bridge.py`)
"""

from __future__ import annotations

import json
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

from awb import (
    activity_projection,
    archive,
    budget,
    pricing,
    query_model,
    raw_archive,
    session_catalog,
    usage_projection,
)
from awb.api import create_app
from awb.auth import token_hash
from awb.db import Database


class UXRedesignAndNexusBridgeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.prev_cache = os.environ.get("AWB_QUERY_CACHE_DIR")
        self.prev_nexus = os.environ.get("AWB_NEXUS_DB_PATH")
        os.environ["AWB_QUERY_CACHE_DIR"] = str(self.root / "cache")

        self.nexus_db_path = self.root / "fake_nexus.sqlite"
        self._create_fake_nexus_db(self.nexus_db_path)
        os.environ["AWB_NEXUS_DB_PATH"] = str(self.nexus_db_path)

        self.db = Database(self.root / "awb-ux-test.db")
        self.db.initialize()
        archive.initialize(self.db)
        raw_archive.initialize(self.db)
        session_catalog.install(self.db)
        usage_projection.install(self.db)
        self._seed_awb_data()

    def tearDown(self):
        session_catalog.catalog(self.db).stop()
        usage_projection.projection(self.db).stop()
        pricing.invalidate_cache(self.db)
        budget.invalidate_cache(self.db)
        activity_projection.close(self.db)
        query_model.close(self.db)
        if self.prev_cache is None:
            os.environ.pop("AWB_QUERY_CACHE_DIR", None)
        else:
            os.environ["AWB_QUERY_CACHE_DIR"] = self.prev_cache
        if self.prev_nexus is None:
            os.environ.pop("AWB_NEXUS_DB_PATH", None)
        else:
            os.environ["AWB_NEXUS_DB_PATH"] = self.prev_nexus
        self.tmp.cleanup()

    def _create_fake_nexus_db(self, path: Path) -> None:
        conn = sqlite3.connect(path)
        conn.executescript(
            """
            CREATE TABLE projects (
                project_id TEXT PRIMARY KEY,
                slug TEXT,
                title TEXT,
                summary_md TEXT,
                status TEXT,
                priority TEXT,
                folder_path TEXT,
                channels_json TEXT,
                updated_ms INTEGER
            );
            CREATE TABLE tasks (
                task_id TEXT PRIMARY KEY,
                project_id TEXT,
                parent_task_id TEXT,
                title TEXT,
                summary_md TEXT,
                status TEXT,
                close_reason TEXT,
                owner_kind TEXT,
                harness_id TEXT,
                priority TEXT,
                folder_path TEXT,
                deliverables_json TEXT,
                result_summary_md TEXT,
                source_channel TEXT,
                task_role TEXT,
                stage_label TEXT,
                schedule_type TEXT,
                created_ms INTEGER,
                updated_ms INTEGER
            );
            CREATE TABLE task_runs (
                run_id TEXT PRIMARY KEY,
                task_id TEXT,
                project_id TEXT,
                harness_id TEXT,
                status TEXT,
                command_preview TEXT,
                log_path TEXT,
                output_summary TEXT,
                deliverables_json TEXT,
                retry_count INTEGER,
                token_usage_json TEXT,
                duration_ms INTEGER,
                error TEXT,
                started_ms INTEGER,
                finished_ms INTEGER
            );
            CREATE TABLE triage_audit (
                id TEXT PRIMARY KEY,
                trigger_mode TEXT,
                patrol_cadence TEXT,
                from_seq INTEGER,
                to_seq INTEGER,
                brain_model TEXT,
                duration_ms INTEGER,
                token_usage_json TEXT,
                actions_taken_json TEXT,
                skipped_items_json TEXT,
                error_text TEXT,
                status TEXT,
                created_at_ms INTEGER
            );
            CREATE TABLE watches (
                id TEXT PRIMARY KEY,
                project_id TEXT,
                task_id TEXT,
                watch_type TEXT,
                on_trigger_hint TEXT,
                status TEXT,
                triggered_seq INTEGER,
                close_reason TEXT,
                created_at_ms INTEGER,
                updated_at_ms INTEGER
            );
            CREATE TABLE source_gaps (
                id TEXT PRIMARY KEY,
                connector_id TEXT,
                gap_type TEXT,
                start_ts_ms INTEGER,
                end_ts_ms INTEGER,
                reason TEXT,
                created_at_ms INTEGER
            );
            CREATE TABLE outbox_events (
                outbox_id INTEGER PRIMARY KEY,
                status TEXT
            );
            """
        )
        # 2026-12-18T06:00:00Z = 1797573600000 ms
        ts_ms = 1797573600000
        deliverable_file = self.root / "deliverable_demo.md"
        deliverable_file.write_text("# Demo Deliverable\n", encoding="utf-8")
        task_folder = str(self.root / "NexusTaskFolder")

        conn.execute(
            "INSERT INTO projects VALUES (?,?,?,?,?,?,?,?,?)",
            ("prj_1", "itsm", "AI运维平台研发", "ITSM 智能门户", "active", "p1_high", task_folder, '["wechat"]', ts_ms),
        )
        conn.execute(
            "INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                "tsk_1", "prj_1", None, "输出架构巡检方案", "整理巡检报告", "completed", None, "ai",
                "antigravity", "p1_high", task_folder,
                json.dumps([{"filename": "deliverable_demo.md", "path": str(deliverable_file), "size_bytes": 19}]),
                "已完成方案编写", "wechat", "standalone", "", "unscheduled", ts_ms, ts_ms + 60000,
            ),
        )
        conn.execute(
            "INSERT INTO task_runs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                "run_1", "tsk_1", "prj_1", "antigravity", "succeeded", "agy run", "",
                "成功输出巡检方案成品",
                json.dumps([{"filename": "deliverable_demo.md", "path": str(deliverable_file), "size_bytes": 19}]),
                0,
                json.dumps({"input_tokens": 10000, "cache_read_tokens": 30000, "output_tokens": 2000, "total_tokens": 12000}),
                45000, "", ts_ms, ts_ms + 45000,
            ),
        )
        conn.execute(
            "INSERT INTO triage_audit VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                "trg_1", "patrol", "morning", 100, 105, "gemini-4-neon-high", 18000,
                json.dumps({"input_tokens": 5000, "cache_read_tokens": 15000, "output_tokens": 600}),
                json.dumps([{"action": "create_task", "target_title": "输出架构巡检方案", "summary": "根据早间微信消息自动建卡", "seq": 102}]),
                json.dumps([{"target": "wechat:group1", "seq": 101, "reason": "日常问候无待办事项"}]),
                "", "ok", ts_ms - 10000,
            ),
        )
        conn.commit()
        conn.close()

    def _put_fact(self, device, kind, agent, native_id, fact_id, occurred_at, payload):
        with self.db.tx() as c:
            archive._upsert_local(c, device, kind, agent, native_id, fact_id, occurred_at, payload)

    def _seed_awb_data(self) -> None:
        at = "2026-12-18T00:00:00Z"
        with self.db.tx() as c:
            c.execute(
                "INSERT INTO devices(id,name,os,environment,token_hash,registered_at) VALUES(?,?,?,?,?,?)",
                ("dev-1", "Mini", "Darwin", "test", token_hash("tok-1"), at),
            )
            c.execute(
                "INSERT INTO archive_devices(id,name,os,last_seen) VALUES(?,?,?,?)",
                ("dev-1", "Mini", "Darwin", at),
            )

        # Parent conversation (500K tokens, 2 turns + intermediate tool response)
        self._put_fact("dev-1", "session", "antigravity", "parent-1", "parent-1", "2026-12-18T02:00:00Z", {
            "title": "重构全局总览看板",
            "created_at": "2026-12-18T02:00:00Z",
            "session_kind": "interactive",
            "session_source": "desktop",
            "first_at": "2026-12-18T02:00:00Z",
            "last_at": "2026-12-18T02:05:00Z",
        })
        self._put_fact("dev-1", "message", "antigravity", "parent-1", "m1", "2026-12-18T02:00:00Z", {
            "message_id": "m1", "role": "user", "body": "第一轮：分析看板 UX 痛点", "preview": "第一轮：分析看板 UX 痛点", "final": 1,
        })
        self._put_fact("dev-1", "message", "antigravity", "parent-1", "m2", "2026-12-18T02:01:00Z", {
            "message_id": "m2", "role": "assistant", "body": "正在读取前端组件…", "preview": "正在读取前端组件…", "final": 0,
        })
        self._put_fact("dev-1", "message", "antigravity", "parent-1", "m3", "2026-12-18T02:02:00Z", {
            "message_id": "m3", "role": "assistant", "body": "已完成诊断报告。", "preview": "已完成诊断报告。", "final": 1,
        })
        self._put_fact("dev-1", "message", "antigravity", "parent-1", "m4", "2026-12-18T02:03:00Z", {
            "message_id": "m4", "role": "user", "body": "第二轮：开始实施 Bento 驾驶舱", "preview": "第二轮：开始实施 Bento 驾驶舱", "final": 1,
        })
        self._put_fact("dev-1", "message", "antigravity", "parent-1", "m5", "2026-12-18T02:05:00Z", {
            "message_id": "m5", "role": "assistant", "body": "重构已全部上线。", "preview": "重构已全部上线。", "final": 1,
        })
        self._put_fact("dev-1", "usage", "antigravity", "parent-1", "u1", "2026-12-18T02:02:00Z", {
            "raw_archive_version": 1, "quantity_semantics": "incremental", "usage_key": "ag",
            "native_fact_id": "u1", "source_time": "2026-12-18T02:02:00Z",
            "model": "gemini-4-neon-high", "input_tokens": 100_000, "cached_input_tokens": 400_000,
            "cache_creation_tokens": 0, "output_tokens": 10_000, "api_call_count": 1,
        })

        # Subagent child conversation (300K tokens)
        self._put_fact("dev-1", "session", "antigravity", "sub-1", "sub-1", "2026-12-18T02:01:10Z", {
            "title": "子代理：浏览器视觉巡检",
            "created_at": "2026-12-18T02:01:10Z",
            "session_kind": "internal",
            "session_source": "subagent",
            "parent_session_id": "parent-1",
            "first_at": "2026-12-18T02:01:10Z",
            "last_at": "2026-12-18T02:01:50Z",
        })
        self._put_fact("dev-1", "message", "antigravity", "sub-1", "sm1", "2026-12-18T02:01:10Z", {
            "message_id": "sm1", "role": "user", "body": "检查深色模式对比度", "preview": "检查深色模式对比度", "final": 1,
        })
        self._put_fact("dev-1", "usage", "antigravity", "sub-1", "u-sub1", "2026-12-18T02:01:40Z", {
            "raw_archive_version": 1, "quantity_semantics": "incremental", "usage_key": "ag",
            "native_fact_id": "u-sub1", "source_time": "2026-12-18T02:01:40Z",
            "model": "gemini-4-flash", "input_tokens": 300_000, "cached_input_tokens": 0,
            "cache_creation_tokens": 0, "output_tokens": 5_000, "api_call_count": 1,
        })

        # Second interactive conversation with higher tokens (900K tokens) to test tokens_desc sort
        self._put_fact("dev-1", "session", "codex", "codex-heavy", "codex-heavy", "2026-12-18T01:00:00Z", {
            "title": "高消耗后端压测会话",
            "created_at": "2026-12-18T01:00:00Z",
            "session_kind": "interactive",
            "session_source": "cli",
            "first_at": "2026-12-18T01:00:00Z",
            "last_at": "2026-12-18T01:10:00Z",
        })
        self._put_fact("dev-1", "message", "codex", "codex-heavy", "cm1", "2026-12-18T01:00:00Z", {
            "message_id": "cm1", "role": "user", "body": "执行压测分析", "preview": "执行压测分析", "final": 1,
        })
        self._put_fact("dev-1", "usage", "codex", "codex-heavy", "u-cx", "2026-12-18T01:05:00Z", {
            "raw_archive_version": 1, "quantity_semantics": "incremental", "usage_key": "cx",
            "native_fact_id": "u-cx", "source_time": "2026-12-18T01:05:00Z",
            "model": "gpt-6.2-astra", "input_tokens": 900_000, "cached_input_tokens": 0,
            "cache_creation_tokens": 0, "output_tokens": 20_000, "api_call_count": 1,
        })

        # Nexus CLI session matching fake_nexus.sqlite task_folder
        self._put_fact("dev-1", "session", "nexus", "nx-cli-1", "nx-cli-1", "2026-12-18T06:00:05Z", {
            "title": "[任务] 输出架构巡检方案",
            "cwd": str(self.root / "NexusTaskFolder"),
            "created_at": "2026-12-18T06:00:05Z",
            "session_kind": "internal",
            "session_source": "nexus_task",
            "first_at": "2026-12-18T06:00:05Z",
            "last_at": "2026-12-18T06:00:40Z",
        })

        proj = usage_projection.UsageProjection(self.db)
        proj.prepare()
        while not proj.step():
            pass

    def test_all_new_ux_and_nexus_endpoints(self):
        app = create_app(db_path=self.db.path)
        with TestClient(app) as client:
            # 1. Overview multi-dim trend breakdown
            ov = client.get("/v1/mvp/overview?day=2026-12-18&through=2026-12-18&tz=Asia/Hong_Kong").json()
            bucket = ov["usage"]["trend"][0]
            self.assertIn("by_agent", bucket)
            self.assertIn("by_kind", bucket)
            self.assertEqual(sum(bucket["by_agent"].values()), bucket["total_tokens"])
            self.assertEqual(sum(bucket["by_kind"].values()), bucket["total_tokens"])

            # 2. Overview pulse
            pulse_resp = client.get("/v1/mvp/overview/pulse?day=2026-12-18&through=2026-12-18&tz=Asia/Hong_Kong")
            self.assertEqual(pulse_resp.status_code, 200)
            pulse = pulse_resp.json()
            self.assertTrue(pulse["nexus"]["available"])
            self.assertEqual(pulse["nexus"]["summary"]["task_runs_total"], 1)

            # 3. Token sort + Subagent tree metadata + Model filter
            for _ in range(10):
                s_resp = client.get(
                    "/v1/mvp/activity/sessions?day=2026-12-18&through=2026-12-18&tz=Asia/Hong_Kong&sort=tokens_desc&exclude_nexus=true"
                )
                if s_resp.status_code == 200:
                    break
            self.assertEqual(s_resp.status_code, 200)
            sessions = s_resp.json()["sessions"]
            self.assertEqual(sessions[0]["native_id"], "codex-heavy")
            parent_row = next(r for r in sessions if r["native_id"] == "parent-1")
            self.assertEqual(parent_row["subagent_count"], 1)
            self.assertEqual(parent_row["subagent_total_tokens"], 305_000)
            self.assertEqual(parent_row["subagents"][0]["native_id"], "sub-1")

            # Model filter on session browser
            m_resp = client.get(
                "/v1/mvp/activity/sessions?day=2026-12-18&through=2026-12-18&tz=Asia/Hong_Kong&model=gpt-6.2-astra&exclude_nexus=true"
            )
            self.assertEqual(m_resp.status_code, 200)
            self.assertEqual(m_resp.json()["session_count"], 1)
            self.assertEqual(m_resp.json()["sessions"][0]["native_id"], "codex-heavy")

            # 4. Direct single-session summary & Turn Outline (even for hidden subagent!)
            sub_sum = client.get("/v1/mvp/activity/sessions/antigravity/sub-1/summary?device_id=dev-1")
            self.assertEqual(sub_sum.status_code, 200)
            self.assertEqual(sub_sum.json()["parent_session_id"], "parent-1")

            outline = client.get("/v1/mvp/activity/sessions/antigravity/parent-1/outline?device_id=dev-1&view=full")
            self.assertEqual(outline.status_code, 200)
            out_data = outline.json()
            self.assertEqual(out_data["turn_count"], 2)
            self.assertEqual(out_data["turns"][0]["intermediate_steps"], 1)
            self.assertEqual(len(out_data["subagents"]), 1)

            # 5. Nexus read-only white-box retrospection & AWB transcript correlation
            nx_resp = client.get("/v1/mvp/nexus/retrospect?day=2026-12-18&through=2026-12-18&tz=Asia/Hong_Kong")
            self.assertEqual(nx_resp.status_code, 200)
            nx = nx_resp.json()
            self.assertTrue(nx["available"])
            self.assertEqual(nx["summary"]["task_runs_total"], 1)
            self.assertEqual(nx["summary"]["deliverables_count"], 1)
            self.assertEqual(nx["summary"]["brain_with_actions"], 1)
            # Unified honest token total: 10000 + 30000 + 2000 = 42000
            self.assertEqual(nx["task_runs"][0]["tokens"]["total_tokens"], 42_000)
            self.assertEqual(nx["task_runs"][0]["awb_session"]["native_id"], "nx-cli-1")

            # 6. Global Cmd+K search across AWB + Nexus
            srch = client.get("/v1/mvp/search?q=巡检").json()
            self.assertGreaterEqual(len(srch["nexus"]), 1)
            srch_ux = client.get("/v1/mvp/search?q=Bento").json()
            self.assertGreaterEqual(len(srch_ux["sessions"]), 1)


if __name__ == "__main__":
    unittest.main()
