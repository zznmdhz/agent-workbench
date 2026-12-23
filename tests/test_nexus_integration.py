"""End-to-end tests for Nexus (Antigravity CLI) collection, merged usage, and isolated sessions."""
from __future__ import annotations

import json
import os
import sqlite3
from pathlib import Path
from uuid import uuid4

from fastapi.testclient import TestClient

from awb import api as api_mod
from awb import archive_views, raw_archive
from awb.collector import Outbox, scan_nexus
from awb.db import Database
from awb.ingest import receive_batch
from awb.models import Batch
from awb.session_catalog import catalog as session_catalog, install as install_catalog
from awb.usage_projection import UsageProjection, use_snapshot


def _create_fake_cli_root(tmp_path: Path) -> Path:
    root = tmp_path / "antigravity-cli"
    (root / "brain").mkdir(parents=True)
    db = sqlite3.connect(root / "conversation_summaries.db")
    db.execute(
        """CREATE TABLE conversation_summaries(
            conversation_id TEXT PRIMARY KEY,
            title TEXT,
            workspace_uris TEXT,
            step_count INTEGER,
            last_modified_time TEXT,
            parent_conversation_id TEXT,
            nesting_depth INTEGER
        )"""
    )
    entries = [
        (
            "cid-nexus-brain-1",
            "",
            json.dumps(["file:///private/var/folders/tmp/nexus_proactive_agy_abc123"]),
            4,
            "2026-12-18T06:51:28Z",
            None,
            0,
        ),
        (
            "cid-nexus-task-1",
            "",
            json.dumps(["file:///tmp/nexus-demo/202612_Demo/03_任务交付成果/01_测试任务"]),
            4,
            "2026-12-18T06:48:49Z",
            None,
            0,
        ),
        (
            "cid-rayneo-other-1",
            "",
            json.dumps(["file:///tmp/nexus-demo/RayNeoVoiceHub"]),
            4,
            "2026-12-18T06:40:00Z",
            None,
            0,
        ),
    ]
    db.executemany("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?)", entries)
    db.commit()
    db.close()

    def write_tr(cid: str, records: list[dict]) -> None:
        tf = root / "brain" / cid / ".system_generated" / "logs" / "transcript_full.jsonl"
        tf.parent.mkdir(parents=True, exist_ok=True)
        with tf.open("w", encoding="utf-8") as fh:
            for rec in records:
                fh.write(json.dumps(rec, ensure_ascii=False) + "\n")

    write_tr(
        "cid-nexus-brain-1",
        [
            {
                "step_index": 0,
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-18T06:51:28Z",
                "content": "<USER_REQUEST>\n# Nexus v2.0 主动大脑唤醒指令\n巡检事件队列\n</USER_REQUEST>",
            },
            {
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-18T06:51:35Z",
                "model": "gemini-4-neon-high",
                "input_tokens": 12000,
                "cache_read_tokens": 40000,
                "output_tokens": 800,
                "content": '```json\n{"status":"ok","summary":"已完成事件哨兵核查并同步项目状态"}\n```',
            },
        ],
    )
    write_tr(
        "cid-nexus-task-1",
        [
            {
                "step_index": 0,
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-18T06:48:49Z",
                "content": "<USER_REQUEST>\n请高质量完成以下任务：修复延锋 ITSM 附件清理脚本\n1. 阅读简报\n</USER_REQUEST>",
            },
            {
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-18T06:49:10Z",
                "model": "gemini-4-neon-medium",
                "input_tokens": 8000,
                "cache_read_tokens": 20000,
                "output_tokens": 1500,
                "content": "已完成脚本修复并输出成品。",
            },
        ],
    )
    write_tr(
        "cid-rayneo-other-1",
        [
            {
                "step_index": 0,
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-18T06:40:00Z",
                "content": "voice hub test",
            },
            {
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-18T06:40:05Z",
                "model": "gemini-4-neon-high",
                "input_tokens": 99999,
                "cache_read_tokens": 0,
                "output_tokens": 999,
                "content": "rayneo ignored",
            },
        ],
    )
    return root


def test_nexus_scan_ingest_merged_usage_and_isolated_sessions(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("AWB_QUERY_CACHE_DIR", str(tmp_path / "cache"))
    cli_root = _create_fake_cli_root(tmp_path)
    db_path = tmp_path / "awb.db"
    db = Database(db_path)
    db.initialize()
    raw_archive.initialize(db)
    install_catalog(db)

    dev_id = str(uuid4())
    nexus_source_id = str(uuid4())
    at = "2026-12-18T06:00:00Z"
    with db.tx() as conn:
        conn.execute(
            "INSERT INTO devices(id,name,os,environment,token_hash,registered_at) VALUES(?,?,?,?,?,?)",
            (dev_id, "test-mini", "Darwin", "local", "hash-nexus-test", at),
        )
        conn.execute(
            "INSERT INTO sources(id,device_id,agent,profile,execution_surface,capability_json,created_at) VALUES(?,?,?,?,?,?,?)",
            (nexus_source_id, dev_id, "nexus", "default", "cli", json.dumps({"content_policy": "full_content"}), at),
        )

    outbox = Outbox(tmp_path / "outbox.db")
    source_cfg = {
        "id": nexus_source_id,
        "agent": "nexus",
        "root": str(cli_root),
        "content_policy": "full_content",
        "environment_id": None,
    }
    added = scan_nexus(source_cfg, outbox, dev_id)
    assert added > 0

    # Ensure RayNeoVoiceHub was strictly excluded from outbox
    pending = outbox.pending(200)
    native_ids = {json.loads(r["event_json"])["content"]["native_session_id"] for r in pending}
    assert native_ids == {"cid-nexus-brain-1", "cid-nexus-task-1"}

    batch = Batch.model_validate(
        {
            "batch_id": str(uuid4()),
            "collector_id": dev_id,
            "outbox_epoch": outbox.epoch(),
            "entries": [
                {
                    "seq": row["seq"],
                    "observation": json.loads(row["observation_json"]),
                    "event": json.loads(row["event_json"]),
                }
                for row in pending
            ],
        }
    )
    receive_batch(db, dev_id, batch)

    proj = UsageProjection(db)
    proj.prepare()
    assert proj.step()
    expected_total = (12000 + 40000 + 800) + (8000 + 20000 + 1500)

    # 1. Overview / Usage (merged total) includes both Nexus runs and exact models!
    with use_snapshot(db):
        usage_all = archive_views.usage(db, "2026-12-18", "2026-12-18", "Asia/Hong_Kong")
        assert usage_all["summary"]["total_tokens"] == expected_total
        model_names = {m["model"] for m in usage_all["models"]}
        assert model_names == {"gemini-4-neon-high", "gemini-4-neon-medium"}
        assert usage_all["sources"]["nexus"]["total_tokens"] == expected_total

        # 2. Filtered by agent=nexus returns exact Nexus stats
        usage_nx = archive_views.usage(db, "2026-12-18", "2026-12-18", "Asia/Hong_Kong", agent="nexus")
        assert usage_nx["summary"]["total_tokens"] == expected_total
        assert usage_nx["summary"]["requests"] == 2

    # 3. Session Browser with exclude_nexus=True returns 0 Nexus sessions
    cat = session_catalog(db)
    res_excl = None
    for _ in range(10):
        res_excl = archive_views.browser(
            db, "2026-12-18", "2026-12-18", "Asia/Hong_Kong",
            session_scope="all", exclude_nexus=True,
        )
        if "sessions" in res_excl:
            break
        cat.step()
    assert res_excl is not None and res_excl["session_count"] == 0

    # 4. Nexus dedicated sessions query returns both task and brain runs with clean titles & filtering
    res_nx = archive_views.browser(
        db, "2026-12-18", "2026-12-18", "Asia/Hong_Kong",
        agent="nexus", session_scope="all",
    )
    assert res_nx["session_count"] == 2
    by_id = {s["native_id"]: s for s in res_nx["sessions"]}
    assert by_id["cid-nexus-task-1"]["title"].startswith("[任务] 修复延锋 ITSM 附件清理脚本")
    assert by_id["cid-nexus-task-1"]["session_source"] == "nexus_task"
    assert by_id["cid-nexus-brain-1"]["title"].startswith("[大脑] 已完成事件哨兵核查并同步项目状态")
    assert by_id["cid-nexus-brain-1"]["session_source"] == "nexus_brain"

    # 5. Filter strictly by session_source=nexus_task vs nexus_brain
    res_task = archive_views.browser(
        db, "2026-12-18", "2026-12-18", "Asia/Hong_Kong",
        agent="nexus", session_scope="all", session_source="nexus_task",
    )
    assert res_task["session_count"] == 1
    assert res_task["sessions"][0]["native_id"] == "cid-nexus-task-1"

    res_brain = archive_views.browser(
        db, "2026-12-18", "2026-12-18", "Asia/Hong_Kong",
        agent="nexus", session_scope="all", session_source="nexus_brain",
    )
    assert res_brain["session_count"] == 1
    assert res_brain["sessions"][0]["native_id"] == "cid-nexus-brain-1"

    # 6. Verify FastAPI HTTP endpoints accept agent=nexus, exclude_nexus, session_source
    app = api_mod.create_app(db_path=db_path)
    with TestClient(app) as client:
        me = client.get("/auth/me").json()
        headers = {"x-awb-csrf": me["csrf"]}
        src_resp = client.post(
            "/v1/sources/register",
            headers=headers,
            json={
                "id": str(uuid4()),
                "device_id": dev_id,
                "agent": "nexus",
                "profile": "secondary",
                "execution_surface": "cli",
                "content_policy": "full_content",
            },
        )
        assert src_resp.status_code == 200, src_resp.text
        http_excl = client.get(
            "/v1/mvp/activity/sessions?day=2026-12-18&through=2026-12-18&tz=Asia/Hong_Kong&session_scope=all&exclude_nexus=true"
        )
        assert http_excl.status_code == 200
        assert http_excl.json()["session_count"] == 0
        http_task = client.get(
            "/v1/mvp/activity/sessions?day=2026-12-18&through=2026-12-18&tz=Asia/Hong_Kong&agent=nexus&session_scope=all&session_source=nexus_task"
        )
        assert http_task.status_code == 200
        assert http_task.json()["session_count"] == 1
