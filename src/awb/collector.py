"""Read-only source adapters and durable local outbox.

The collector never modifies Codex or Hermes files. Its own SQLite file is
separate from both source stores. A scan commits facts and cursor advancement
in one transaction, then transport sends committed outbox rows.
"""

from __future__ import annotations

import json
import base64
import os
import re
import sqlite3
import time
from contextlib import closing, contextmanager
from pathlib import Path
from threading import RLock
from typing import Any, Iterable
from urllib.parse import unquote, urlsplit
from uuid import uuid4

import httpx

from .codec import event_id, iso_utc, sha256, unicode_codepoints, utc_ms
from .capture import CAPTURE_VERSION, native_payload, explicit_references, artifact_payloads
from .filecheck import check_local, safe_relative
from .resources import sample_local

OUTBOX_SCHEMA = """
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cursors(source_id TEXT NOT NULL, locator TEXT NOT NULL,
  offset INTEGER NOT NULL, fingerprint TEXT, session_id TEXT, turn_id TEXT,cwd TEXT,
  patch_calls_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY(source_id,locator));
CREATE TABLE IF NOT EXISTS outbox(seq INTEGER PRIMARY KEY AUTOINCREMENT,event_id TEXT UNIQUE NOT NULL,
  source_id TEXT NOT NULL, event_json TEXT NOT NULL, observation_json TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending', receipt_id TEXT, reason TEXT);
CREATE TABLE IF NOT EXISTS deadletters(seq INTEGER PRIMARY KEY,event_id TEXT NOT NULL,
  event_json TEXT NOT NULL, reason TEXT NOT NULL, receipt_id TEXT NOT NULL,
  retained_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS fact_revisions(
  source_id TEXT NOT NULL,native_session_id TEXT NOT NULL,fact_kind TEXT NOT NULL,
  native_fact_id TEXT NOT NULL,revision_seq INTEGER NOT NULL,
  semantic_hash TEXT NOT NULL,event_id TEXT NOT NULL,
  PRIMARY KEY(source_id,native_session_id,fact_kind,native_fact_id));
CREATE TABLE IF NOT EXISTS content_backfills(
  source_id TEXT PRIMARY KEY,agent TEXT NOT NULL,requested_at TEXT NOT NULL,
  status TEXT NOT NULL,units_total INTEGER NOT NULL DEFAULT 0,
  units_done INTEGER NOT NULL DEFAULT 0,facts_queued INTEGER NOT NULL DEFAULT 0,
  finished_at TEXT,error TEXT,scope_json TEXT NOT NULL DEFAULT '{}',last_locator TEXT);
CREATE TABLE IF NOT EXISTS blocked_sessions(
  source_id TEXT NOT NULL,native_session_id TEXT NOT NULL,blocked_at TEXT NOT NULL,
  PRIMARY KEY(source_id,native_session_id));
CREATE TABLE IF NOT EXISTS acked_fact_heads(
  source_id TEXT NOT NULL,native_session_id TEXT NOT NULL,fact_kind TEXT NOT NULL,
  native_fact_id TEXT NOT NULL,event_id TEXT NOT NULL,
  PRIMARY KEY(source_id,native_session_id,fact_kind,native_fact_id));
CREATE INDEX IF NOT EXISTS ix_acked_fact_heads_event_id ON acked_fact_heads(event_id);
"""
HERMES_MESSAGE_FIELDS = {"id", "session_id", "role", "content", "timestamp", "tool_calls", "tool_call_id",
                         "tool_name", "finish_reason", "reasoning", "reasoning_content", "model",
                         "provider", "token_count", "input_tokens", "output_tokens", "attachments",
                         "parent_message_id", "turn_id", "run_id", "message_id", "reasoning_details", "codex_reasoning_items",
                         "codex_message_items", "platform_message_id", "observed", "_compressed_summary",
                         "active", "compacted", "api_content", "display_kind", "display_metadata", "display_identity",
                         "display_order", "message_uid", "absorbed_message_uids", "tool_call_uids", "tool_call_uid",
                         "effect_disposition"}
HERMES_SESSION_FIELDS = {"id", "source", "started_at", "ended_at", "cwd", "model", "title",
                         "parent_session_id", "parent_id", "run_id", "session_id", "end_reason",
                         "input_tokens", "output_tokens", "cache_read_tokens", "reasoning_tokens", "cache_write_tokens",
                         "created_source", "user_id", "chat_id", "chat_type", "thread_id", "display_name", "origin_json",
                         "system_prompt", "system_prompt_hash", "message_count", "tool_call_count", "git_branch", "git_repo_root",
                         "billing_provider", "billing_mode", "estimated_cost_usd", "actual_cost_usd", "cost_status",
                         "cost_source", "pricing_version", "title_source", "last_activity_at", "last_activity_description",
                         "last_activity_provenance", "api_call_count", "profile_name", "transport_profile", "rewind_count",
                         "archived", "auto_archived", "pinned", "hidden", "last_read_at", "tool_names"}
_OUTBOX_TRANSPORT_LOCK = RLock()


def _now() -> str:
    return iso_utc(time.time()) or ""


def _redact(value: str) -> tuple[str, bool]:
    if len(re.findall(r"(?m)^[A-Z_][A-Z0-9_]*=", value)) >= 3:
        return "[OMITTED: environment dump]", True
    patterns = [
        r"(?i)(?:sk[-_]|ghp_|gho_|ghu_|github_pat_)[A-Za-z0-9_-]{16,}",
        r"(?i)Bearer\s+[A-Za-z0-9._~+/-]{16,}",
        r"(?i)(https?://)[^/\s:@]+:[^/\s@]+@",
        r"(?i)(?:api[_-]?key|token|password|secret)\s*[:=]\s*['\"]?[^\s'\";,]{8,}",
        r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----",
    ]
    changed = False
    for pattern in patterns:
        value, n = re.subn(pattern, "[REDACTED]", value)
        changed |= n > 0
    return value, changed


def _backfill_scope(start_at: str | None, end_at: str | None,
                    native_session_ids: list[str] | None, cwd_prefix: str | None) -> dict:
    """Dates bound message time; cwd is the full, source-reported working directory."""
    start = iso_utc(start_at) if start_at else None
    end = iso_utc(end_at) if end_at else None
    if (start_at and not start) or (end_at and not end):
        raise ValueError("Backfill dates must include a timezone")
    if start and end and utc_ms(start) >= utc_ms(end):
        raise ValueError("Backfill end must be after start")
    if cwd_prefix and not Path(cwd_prefix).is_absolute():
        raise ValueError("Backfill working directory must be an absolute path")
    ids = sorted(set(native_session_ids or []))
    if any(not isinstance(value, str) or not value for value in ids):
        raise ValueError("Native session IDs must be nonempty strings")
    return {"start_at": start, "end_at": end,
            "native_session_ids": ids, "cwd_prefix": cwd_prefix}


def _in_backfill_scope(scope: dict, session_id: str | None, cwd: str | None,
                       at: str | None) -> bool:
    if not session_id:
        return False
    ids = scope.get("native_session_ids") or []
    if ids and session_id not in ids:
        return False
    if session_id in (scope.get("blocked_native_session_ids") or []):
        return False
    prefix = scope.get("cwd_prefix")
    if prefix:
        if not cwd:
            return False
        native = cwd.replace("\\", "/").rstrip("/").casefold()
        wanted = prefix.replace("\\", "/").rstrip("/").casefold()
        if native != wanted and not native.startswith(wanted + "/"):
            return False
    ms = utc_ms(at)
    if ms is None:
        return not (scope.get("start_at") or scope.get("end_at"))
    start = scope.get("start_at")
    end = scope.get("end_at")
    return not ((start and ms < utc_ms(start)) or (end and ms >= utc_ms(end)))


def _patch_intent_paths(patch_input: str) -> list[tuple[str, str]]:
    result = []
    for line in patch_input.splitlines():
        match = re.fullmatch(r"\*\*\* (Add|Update) File: (.+)", line.strip())
        if match:
            result.append(("created" if match[1] == "Add" else "modified", match[2]))
    return result


def _successful_patch_files(intended_paths: list[tuple[str, str]], tool_output: str) -> list[tuple[str, str]]:
    """Trust only successful apply_patch results paired with matching patch intent."""
    if not re.match(r"\AExit code: 0\s*(?:\r?\n)", tool_output):
        return []
    if "Success. Updated the following files:" not in tool_output:
        return []
    intended = {(relation, path.replace("\\", "/").casefold())
                for relation, path in intended_paths}
    result = []
    success_section = tool_output.split("Success. Updated the following files:", 1)[1]
    for line in success_section.splitlines():
        match = re.fullmatch(r"([AM]) (.+)", line.strip())
        if not match:
            continue
        relation = "created" if match[1] == "A" else "modified"
        path = match[2]
        if (relation, path.replace("\\", "/").casefold()) in intended:
            result.append((relation, path))
    return result


def _source_cwd_file_ref(source_id: str, cwd: str | None, native_path: str) -> tuple[str | None, str | None]:
    """Map only a lexically contained patch path; do not inspect today's file."""
    if not cwd or not os.path.isabs(cwd) or not os.path.isabs(native_path):
        return None, None
    root = os.path.normpath(cwd)
    target = os.path.normpath(native_path)
    try:
        if os.path.normcase(os.path.commonpath((root, target))) != os.path.normcase(root):
            return None, None
        relative = os.path.relpath(target, root).replace("\\", "/")
        if relative == ".":
            return None, None
        relative = safe_relative(relative)
    except (OSError, ValueError):
        return None, None
    return "cwd:" + sha256([source_id, os.path.normcase(root)]), relative


def make_event(source_id: str, native_session_id: str, kind: str, native_fact_id: str,
               revision: str, order: int | None, occurred_at: str | None,
               payload: dict[str, Any], device_id: str | None, environment_id: str | None,
               quality: dict[str, str | None] | None = None) -> dict:
    content = {
        "source_instance_id": source_id, "native_session_id": native_session_id,
        "fact_kind": kind, "native_fact_id": native_fact_id,
        "revision_key": revision, "source_order": order, "occurred_at": occurred_at,
        "supersedes_event_id": None,
        "quality": quality or {"certainty": "recorded", "rule_id": None, "reason": None},
        "execution": {"physical_device_id": device_id, "environment_id": environment_id, "basis": "source_metadata" if device_id else "unknown"},
        "payload": payload,
    }
    return {"schema_version": 1, "event_id": event_id(content), "body_hash": sha256(content), "content": content}


def transport_facts(fact):
    """Fragment large canonical facts, never truncate them or bypass HTTP limits."""
    raw = json.dumps(fact, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(raw) <= 700000:
        return [fact]
    c = fact["content"]
    count = (len(raw) + 262143) // 262144
    return [make_event(c["source_instance_id"], c["native_session_id"], "capture.fragment",
                       f"{fact['event_id']}:{i}", fact["body_hash"], c["source_order"], c["occurred_at"],
                       {"target_event_id": fact["event_id"], "target_body_hash": fact["body_hash"],
                        "fragment_index": i, "fragment_count": count, "byte_length": len(raw),
                        "data_base64": base64.b64encode(raw[i*262144:(i+1)*262144]).decode("ascii")},
                       c["execution"]["physical_device_id"], c["execution"]["environment_id"])
            for i in range(count)]


def _capture_artifacts(source, session_id, references, cwd, before, at, device_id):
    if source.get("capture_artifact_blobs") is False:
        return
    for ref in references:
        for payload in artifact_payloads(ref, cwd, source, _redact):
            identity = f"artifact:{before}:{sha256(ref)}:{payload.get('chunk_index', 'unavailable')}"
            yield make_event(source["id"], session_id, "artifact.observed", identity,
                             sha256(payload), before, at, payload, device_id, source.get("environment_id"))


class Outbox:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.path = path
        self._write_lock = RLock()
        with self._write_lock, closing(self.connect()) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript(OUTBOX_SCHEMA)
        with self._write_tx() as db:
            if "turn_id" not in {row[1] for row in db.execute("PRAGMA table_info(cursors)")}:
                db.execute("ALTER TABLE cursors ADD COLUMN turn_id TEXT")
            if "cwd" not in {row[1] for row in db.execute("PRAGMA table_info(cursors)")}:
                db.execute("ALTER TABLE cursors ADD COLUMN cwd TEXT")
            if "patch_calls_json" not in {row[1] for row in db.execute("PRAGMA table_info(cursors)")}:
                db.execute("ALTER TABLE cursors ADD COLUMN patch_calls_json TEXT NOT NULL DEFAULT '{}' ")
            if "scope_json" not in {row[1] for row in db.execute("PRAGMA table_info(content_backfills)")}:
                db.execute("ALTER TABLE content_backfills ADD COLUMN scope_json TEXT NOT NULL DEFAULT '{}' ")
            if "last_locator" not in {row[1] for row in db.execute("PRAGMA table_info(content_backfills)")}:
                db.execute("ALTER TABLE content_backfills ADD COLUMN last_locator TEXT")
            if not db.execute("SELECT 1 FROM meta WHERE key='epoch'").fetchone():
                db.execute("INSERT INTO meta VALUES('epoch',?)", (str(uuid4()),))
            if 'traffic_class' not in {r[1] for r in db.execute('PRAGMA table_info(outbox)')}:
                db.execute('ALTER TABLE outbox ADD COLUMN traffic_class INTEGER')
            # One bounded metadata migration; immutable payloads/seq are unchanged.
            for row in db.execute("SELECT seq,event_json FROM outbox WHERE state='pending' AND traffic_class IS NULL ORDER BY seq"):
                try: lane = self.traffic_class(json.loads(row['event_json']))
                except (ValueError,KeyError,TypeError): lane = 100
                db.execute('UPDATE outbox SET traffic_class=? WHERE seq=?',(lane,row['seq']))
            db.execute('CREATE INDEX IF NOT EXISTS ix_outbox_realtime ON outbox(state,traffic_class,seq)')
            db.execute("CREATE INDEX IF NOT EXISTS ix_outbox_needs_compaction ON outbox(seq) WHERE state='acked' AND (event_json<>'{}' OR observation_json<>'{}')")
            self._compact_acked(db)

    def connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.path, timeout=30, isolation_level=None)
        conn.execute("PRAGMA busy_timeout=30000")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA cache_size=-16384")
        conn.execute("PRAGMA temp_store=MEMORY")
        conn.execute("PRAGMA secure_delete=ON")
        conn.row_factory = sqlite3.Row
        return conn

    @contextmanager
    def _write_tx(self):
        with self._write_lock, closing(self.connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            try:
                yield db
                db.execute("COMMIT")
            except BaseException:
                if db.in_transaction:
                    db.execute("ROLLBACK")
                raise

    def epoch(self) -> str:
        with closing(self.connect()) as db:
            return db.execute("SELECT value FROM meta WHERE key='epoch'").fetchone()[0]

    def has_marker(self, key: str) -> bool:
        with closing(self.connect()) as db:
            return db.execute("SELECT 1 FROM meta WHERE key=?", (key,)).fetchone() is not None

    def has_event(self, event_id_value: str) -> bool:
        with closing(self.connect()) as db:
            return (
                db.execute("SELECT 1 FROM outbox WHERE event_id=?", (event_id_value,)).fetchone() is not None
                or db.execute("SELECT 1 FROM acked_fact_heads WHERE event_id=?", (event_id_value,)).fetchone() is not None
            )

    def mark_once(self, key: str) -> None:
        with self._write_tx() as db:
            db.execute("INSERT OR IGNORE INTO meta(key,value) VALUES(?,?)", (key, _now()))

    @staticmethod
    def _semantic_hash(fact: dict) -> str:
        content = dict(fact["content"])
        content.pop("revision_key", None)
        content.pop("supersedes_event_id", None)
        payload = dict(content["payload"])
        payload.pop("content_revision", None)
        content["payload"] = payload
        return sha256(content)

    @staticmethod
    def _revise(fact: dict, revision_seq: int, previous_event_id: str) -> dict:
        content = dict(fact["content"])
        content["revision_key"] = f"collector:{revision_seq}"
        content["supersedes_event_id"] = previous_event_id
        content["payload"] = {**content["payload"], "content_revision": revision_seq}
        return {"schema_version": 1, "event_id": event_id(content),
                "body_hash": sha256(content), "content": content}

    def _compact_acked(self, db: sqlite3.Connection, seqs: Iterable[int] | None = None) -> None:
        """Keep dedupe identities but remove acknowledged local event bodies.

        Old outboxes predate the revision registry. Register their latest
        message fingerprint before erasing the acknowledged payload.
        """
        if seqs is not None:
            seq_list = sorted({int(s) for s in seqs})
            if not seq_list:
                return
            rows = []
            for start in range(0, len(seq_list), 500):
                chunk = seq_list[start:start + 500]
                placeholders = ",".join("?" for _ in chunk)
                rows.extend(db.execute(
                    f"""SELECT seq,event_id,event_json FROM outbox
                    WHERE seq IN ({placeholders}) AND state='acked'
                      AND (event_json<>'{{}}' OR observation_json<>'{{}}') ORDER BY seq""",
                    chunk,
                ).fetchall())
        else:
            if db.execute(
                "SELECT 1 FROM outbox INDEXED BY ix_outbox_needs_compaction WHERE state='acked' AND (event_json<>'{}' OR observation_json<>'{}') LIMIT 1"
            ).fetchone() is None:
                return
            rows = db.execute("""SELECT seq,event_id,event_json FROM outbox INDEXED BY ix_outbox_needs_compaction
                WHERE state='acked' AND (event_json<>'{}' OR observation_json<>'{}') ORDER BY seq""").fetchall()
        for row in rows:
            try:
                fact = json.loads(row["event_json"])
                c = fact["content"]
            except (ValueError, KeyError, TypeError):
                continue
            if c.get("fact_kind") == "message.observed":
                key = (c["source_instance_id"], c["native_session_id"],
                       c["fact_kind"], c["native_fact_id"])
                revision_key = c.get("revision_key", "1")
                suffix = revision_key.split(":", 1)[1] if revision_key.startswith("collector:") else ""
                revision_seq = int(suffix) if suffix.isdigit() else 1
                previous = db.execute("""SELECT revision_seq FROM fact_revisions WHERE
                    source_id=? AND native_session_id=? AND fact_kind=? AND native_fact_id=?""", key).fetchone()
                if previous is None or revision_seq >= previous[0]:
                    db.execute("""INSERT INTO fact_revisions VALUES(?,?,?,?,?,?,?)
                        ON CONFLICT(source_id,native_session_id,fact_kind,native_fact_id)
                        DO UPDATE SET revision_seq=excluded.revision_seq,
                        semantic_hash=excluded.semantic_hash,event_id=excluded.event_id""",
                               (*key, revision_seq, self._semantic_hash(fact), fact["event_id"]))
            elif c.get("fact_kind") in {"session.observed", "usage.observed", "native.observed"}:
                db.execute("""INSERT INTO acked_fact_heads VALUES(?,?,?,?,?)
                    ON CONFLICT(source_id,native_session_id,fact_kind,native_fact_id)
                    DO UPDATE SET event_id=excluded.event_id""",
                           (c["source_instance_id"], c["native_session_id"],
                            c["fact_kind"], c["native_fact_id"], fact["event_id"]))
        if rows:
            db.executemany(
                "UPDATE outbox SET event_json='{}',observation_json='{}' WHERE seq=?",
                [(row["seq"],) for row in rows],
            )

    def _versioned_message(self, db: sqlite3.Connection, fact: dict) -> dict | None:
        """Register immutable message revisions in the same transaction as the outbox row.

        Existing v0.2 outboxes have no revision registry. Their original event is
        used as the baseline on the first re-scan, so a newly allowed body never
        reuses an old event ID with different bytes.
        """
        c = fact["content"]
        key = (c["source_instance_id"], c["native_session_id"],
               c["fact_kind"], c["native_fact_id"])
        incoming_hash = self._semantic_hash(fact)
        previous = db.execute("""SELECT revision_seq,semantic_hash,event_id FROM fact_revisions
            WHERE source_id=? AND native_session_id=? AND fact_kind=? AND native_fact_id=?""", key).fetchone()
        if previous is None:
            original = db.execute("SELECT event_json FROM outbox WHERE event_id=?", (fact["event_id"],)).fetchone()
            if original:
                old_fact = json.loads(original["event_json"])
                previous = (1, self._semantic_hash(old_fact) if "content" in old_fact else "",
                            fact["event_id"])
                db.execute("""INSERT INTO fact_revisions VALUES(?,?,?,?,?,?,?)""",
                           (*key, *previous))
        if previous:
            if previous[1] == incoming_hash:
                return None
            revision_seq = int(previous[0]) + 1
            fact = self._revise(fact, revision_seq, previous[2])
            db.execute("""UPDATE fact_revisions SET revision_seq=?,semantic_hash=?,event_id=?
                WHERE source_id=? AND native_session_id=? AND fact_kind=? AND native_fact_id=?""",
                       (revision_seq, incoming_hash, fact["event_id"], *key))
        else:
            db.execute("INSERT INTO fact_revisions VALUES(?,?,?,?,?,?,?)",
                       (*key, 1, incoming_hash, fact["event_id"]))
        return fact

    def append(self, source_id: str, locator: str, offset: int, fingerprint: str,
               session_id: str | None, facts: Iterable[dict], turn_id: str | None = None,
               advance_cursor: bool = True, patch_calls: dict | None = None,
               cwd: str | None = None) -> int:
        count = 0
        with self._write_tx() as db:
            for fact in facts:
                native_session_id = fact["content"]["native_session_id"]
                if db.execute("SELECT 1 FROM blocked_sessions WHERE source_id=? AND native_session_id=?",
                              (source_id, native_session_id)).fetchone():
                    continue
                if fact["content"]["fact_kind"] == "message.observed":
                    fact = self._versioned_message(db, fact)
                    if fact is None:
                        continue
                for wire_fact in transport_facts(fact):
                    if (db.execute("SELECT 1 FROM outbox WHERE event_id=?", (wire_fact["event_id"],)).fetchone()
                            or db.execute("SELECT 1 FROM acked_fact_heads WHERE event_id=?", (wire_fact["event_id"],)).fetchone()):
                        continue
                    observation = {"observed_at": _now(), "adapter_version": CAPTURE_VERSION,
                                   "source_locator": {"kind": "source_cursor", "value": sha256([source_id, locator])}}
                    inserted = db.execute("INSERT INTO outbox(event_id,source_id,event_json,observation_json,traffic_class) VALUES(?,?,?,?,?)",
                                        (wire_fact["event_id"], source_id, json.dumps(wire_fact, ensure_ascii=False), json.dumps(observation),self.traffic_class(fact))).rowcount
                    count += inserted
            if advance_cursor:
                db.execute("""INSERT INTO cursors(source_id,locator,offset,fingerprint,session_id,turn_id,cwd,patch_calls_json)
                    VALUES(?,?,?,?,?,?,?,?)
                    ON CONFLICT(source_id,locator) DO UPDATE SET offset=excluded.offset,
                    fingerprint=excluded.fingerprint,session_id=excluded.session_id,
                    turn_id=excluded.turn_id,cwd=excluded.cwd,patch_calls_json=excluded.patch_calls_json""",
                    (source_id, locator, offset, fingerprint, session_id, turn_id,cwd,
                     json.dumps(patch_calls or {}, ensure_ascii=False)))
        return count

    def is_blocked(self, source_id: str, native_session_id: str) -> bool:
        with closing(self.connect()) as db:
            return db.execute("SELECT 1 FROM blocked_sessions WHERE source_id=? AND native_session_id=?",
                              (source_id, native_session_id)).fetchone() is not None

    def block_session(self, source_id: str, native_session_id: str) -> dict:
        """Prevent new local facts and scrub unsent facts after owner deletion.

        Sequence numbers stay in place so the durable stream can still advance.
        A queued row becomes a harmless tombstoned session observation; the
        server-side tombstone ignores it. Quarantined rows remain quarantined
        because their old sequence may already be recorded by the server.
        """
        rewritten = quarantined = 0
        with _OUTBOX_TRANSPORT_LOCK, self._write_tx() as db:
            db.execute("INSERT OR IGNORE INTO blocked_sessions VALUES(?,?,?)",
                       (source_id, native_session_id, _now()))
            rows = db.execute("SELECT seq,event_json,state,receipt_id FROM outbox WHERE source_id=? AND state<>'acked'",
                              (source_id,)).fetchall()
            for row in rows:
                if row['state']=='pending' and row['receipt_id']:
                    # Already persisted remotely above the contiguous ACK gap:
                    # its sequence/body identity must not be rewritten.
                    continue
                try:
                    prior = json.loads(row["event_json"])
                    content = prior["content"]
                except (ValueError, KeyError, TypeError):
                    continue
                if content.get("native_session_id") != native_session_id:
                    continue
                execution = content.get("execution") or {}
                safe = make_event(source_id, native_session_id, "session.observed",
                                  f"owner_deleted:{row['seq']}", "1", None, _now(),
                                  {"title": None, "cwd": None},
                                  execution.get("physical_device_id"),
                                  execution.get("environment_id"))
                db.execute("""UPDATE outbox SET event_id=?,event_json=?,reason='owner_deleted'
                    WHERE seq=?""", (safe["event_id"], json.dumps(safe, ensure_ascii=False), row["seq"]))
                db.execute("DELETE FROM deadletters WHERE seq=?", (row["seq"],))
                if row["state"] == "quarantined":
                    quarantined += 1
                else:
                    rewritten += 1
        return {"rewritten_pending": rewritten, "quarantined_needs_repair": quarantined}

    def cursor(self, source_id: str, locator: str) -> sqlite3.Row | None:
        with closing(self.connect()) as db:
            return db.execute("SELECT * FROM cursors WHERE source_id=? AND locator=?", (source_id, locator)).fetchone()

    def backfill_codex_token_components_once(self, source_ids: list[str]) -> None:
        """Retain the old marker API without rewinding live message cursors.

        The targeted metadata migration in run_cycle now handles old counters
        and patch evidence without replaying private message bodies.
        """
        if not source_ids:
            return
        with self._write_tx() as db:
            db.execute("INSERT OR IGNORE INTO meta(key,value) VALUES('codex_token_components_v1',?)", (_now(),))

    def preview_content_backfill(self, sources: list[dict], *, start_at: str | None = None,
                                 end_at: str | None = None,
                                 native_session_ids: list[str] | None = None,
                                 cwd_prefix: str | None = None,
                                 blocked_native_session_ids: dict[str, list[str]] | None = None) -> dict:
        scope = _backfill_scope(start_at, end_at, native_session_ids, cwd_prefix)
        blocked_native_session_ids = blocked_native_session_ids or {}
        if not sources:
            raise ValueError("Select at least one source")
        if len({source["id"] for source in sources}) != len(sources):
            raise ValueError("Duplicate source selection")
        items = []
        for source in sources:
            source_scope = {**scope, "blocked_native_session_ids": sorted(set(
                blocked_native_session_ids.get(source["id"], [])))}
            if source.get("content_policy") != "full_content":
                raise ValueError("Historical text requires full_content policy for every selected source")
            agent = source.get("agent")
            if agent == "codex":
                root = Path(source["root"]).expanduser().resolve()
                if not root.is_dir():
                    raise FileNotFoundError("Codex session root unavailable")
                units = 0
                eligible = 0
                for file in sorted(root.rglob("*.jsonl")):
                    primary = codex_primary_session_meta(file)
                    if primary is None:
                        continue
                    units += 1
                    native_id = primary["id"]
                    cwd = primary["cwd"]
                    with file.open("rb") as stream:
                        for line in stream:
                            if not line.endswith(b"\n"):
                                break
                            try:
                                record = json.loads(line)
                            except (UnicodeError, json.JSONDecodeError):
                                continue
                            payload = record.get("payload") or {}
                            if record.get("type") == "response_item" and payload.get("type") == "message":
                                if payload.get("role") not in {"user", "assistant"} or not _in_backfill_scope(
                                        source_scope, native_id, cwd, iso_utc(record.get("timestamp"))):
                                    continue
                                role, body = _codex_text(payload)
                                if role in {"user", "assistant"} and body is not None:
                                    eligible += 1
            elif agent == "hermes":
                path = Path(source["root"]).expanduser().resolve()
                if path.is_dir():
                    path /= "state.db"
                if not path.is_file():
                    raise FileNotFoundError("Hermes state database unavailable")
                units = eligible = 0
                with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=10)) as db:
                    db.row_factory = sqlite3.Row
                    for session in db.execute("SELECT id,cwd FROM sessions ORDER BY id"):
                        units += 1
                        for message in db.execute("SELECT role,timestamp FROM messages WHERE session_id=?", (session["id"],)):
                            if message["role"] in {"user", "assistant"} and _in_backfill_scope(
                                    source_scope, session["id"], session["cwd"], iso_utc(message["timestamp"])):
                                eligible += 1
            elif agent in {"antigravity", "nexus"}:
                root = Path(source["root"]).expanduser().resolve()
                if not root.is_dir():
                    raise FileNotFoundError(f"{agent} root unavailable")
                summaries = _nexus_summaries(root, source) if agent == "nexus" else _antigravity_summaries(root)
                brain_dir = root / "brain"
                units = eligible = 0
                if agent == "nexus":
                    files = _nexus_transcript_files(root, summaries)
                else:
                    files = sorted(brain_dir.glob("*/.system_generated/logs/transcript_full.jsonl"), key=str) if brain_dir.is_dir() else []
                for file in files:
                    if not file.is_file():
                        continue
                    conv_id = file.parents[2].name
                    units += 1
                    cwd = _antigravity_cwd(summaries.get(conv_id, {}).get("workspace_uris"))
                    with file.open("rb") as stream:
                        for line in stream:
                            if not line.endswith(b"\n"):
                                break
                            try:
                                record = json.loads(line)
                            except (UnicodeError, json.JSONDecodeError):
                                continue
                            if not isinstance(record, dict):
                                continue
                            typ = record.get("type")
                            if typ == "USER_INPUT" or (
                                    typ == "PLANNER_RESPONSE" and isinstance(record.get("content"), str) and record.get("content") != ""):
                                if _in_backfill_scope(source_scope, conv_id, cwd, iso_utc(record.get("created_at"))):
                                    eligible += 1
            else:
                raise ValueError("Unsupported source agent")
            items.append({"source_id": source["id"], "agent": agent,
                          "units": units, "eligible_messages": eligible,
                          "blocked_sessions": len(source_scope["blocked_native_session_ids"])})
        return {"scope": scope, "items": items,
                "eligible_messages": sum(item["eligible_messages"] for item in items),
                "warning": "Only selected native source records are read; retained source logs are never changed. "
                           "Previously deleted sessions remain blocked by server tombstones."}

    def request_content_backfill(self, sources: list[dict], *, start_at: str | None = None,
                                 end_at: str | None = None,
                                 native_session_ids: list[str] | None = None,
                                 cwd_prefix: str | None = None,
                                 blocked_native_session_ids: dict[str, list[str]] | None = None) -> dict:
        preview = self.preview_content_backfill(
            sources, start_at=start_at, end_at=end_at,
            native_session_ids=native_session_ids, cwd_prefix=cwd_prefix,
            blocked_native_session_ids=blocked_native_session_ids)
        queued = []
        with self._write_tx() as db:
            for item in preview["items"]:
                existing = db.execute("SELECT status FROM content_backfills WHERE source_id=?",
                                      (item["source_id"],)).fetchone()
                if existing and existing["status"] in {"queued", "running"}:
                    raise ValueError("A historical content backfill is already running for a selected source")
                source_scope = {**preview["scope"], "blocked_native_session_ids": sorted(set(
                    (blocked_native_session_ids or {}).get(item["source_id"], [])))}
                db.execute("""INSERT INTO content_backfills(source_id,agent,requested_at,status,
                    units_total,scope_json) VALUES(?,?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET
                    agent=excluded.agent,requested_at=excluded.requested_at,status='queued',
                    units_total=excluded.units_total,units_done=0,facts_queued=0,
                    finished_at=NULL,error=NULL,scope_json=excluded.scope_json,last_locator=NULL""",
                           (item["source_id"], item["agent"], _now(), "queued", item["units"],
                            json.dumps(source_scope, ensure_ascii=False)))
                queued.append(item["source_id"])
        return {**preview, "queued_source_ids": queued}

    def content_backfill_status(self) -> list[dict]:
        with closing(self.connect()) as db:
            return [dict(row) for row in db.execute("""SELECT source_id,agent,requested_at,status,
                units_total,units_done,facts_queued,finished_at,error,scope_json
                FROM content_backfills ORDER BY requested_at DESC""")]

    def pending_content_backfills(self) -> list[dict]:
        with closing(self.connect()) as db:
            return [dict(row) for row in db.execute("""SELECT * FROM content_backfills
                WHERE status IN ('queued','running') ORDER BY requested_at""")]

    def advance_content_backfill(self, source_id: str, locator: str, added: int) -> None:
        with self._write_tx() as db:
            db.execute("""UPDATE content_backfills SET status='running',last_locator=?,
                units_done=units_done+1,units_total=MAX(units_total,units_done+1),
                facts_queued=facts_queued+? WHERE source_id=?
                AND status IN ('queued','running')""", (locator, added, source_id))

    def finish_content_backfill(self, source_id: str, error: str | None = None) -> None:
        with self._write_tx() as db:
            db.execute("""UPDATE content_backfills SET status=?,finished_at=?,error=?
                WHERE source_id=? AND status IN ('queued','running')""",
                       ("failed" if error else "completed", _now(), error, source_id))

    @staticmethod
    def traffic_class(fact: dict) -> int:
        c=fact['content'];kind=c['fact_kind'];p=c['payload']
        if kind=='message.observed':return 10 if p.get('role') in {'user','assistant'} else 50
        if kind in {'session.observed','usage.observed','run.observed'}:return 10
        if kind=='native.observed':
            try:
                if json.loads(p.get('native_json','{}')).get('type')=='session_model_usage':return 10
            except (ValueError,TypeError):pass
        if kind=='capture.fragment':
            # Old fragments carry no routing header. The first fragment can
            # identify a message; keeping all fragments together is preferable.
            return 20
        return 90

    def pending(self, limit: int = 100, byte_budget: int | None = None,
                prefer_realtime: bool = False) -> list[dict]:
        with closing(self.connect()) as db:
            if prefer_realtime:
                cursor = db.execute(
                    "SELECT * FROM outbox WHERE state='pending' AND receipt_id IS NULL ORDER BY traffic_class,seq LIMIT ?",
                    (limit,),
                )
            else:
                # Fill lowest-seq unsent gaps first without re-sending already-received rows.
                # Fall back to FIFO replay of receipted-but-unacked rows only when no unsent rows
                # remain (self-healing if the server DB lost deliveries above durable_ack).
                cursor = db.execute(
                    "SELECT * FROM outbox WHERE state='pending' AND receipt_id IS NULL ORDER BY seq LIMIT ?",
                    (limit,),
                ).fetchall()
                if not cursor:
                    cursor = db.execute(
                        "SELECT * FROM outbox WHERE state='pending' ORDER BY seq LIMIT ?",
                        (limit,),
                    )
            if byte_budget is None:
                return [dict(row) for row in (cursor if isinstance(cursor, list) else cursor.fetchall())]
            pending = []
            used_bytes = 0
            for row in cursor:
                row_bytes = len(row["event_json"].encode("utf-8")) + len(row["observation_json"].encode("utf-8")) + 256
                if pending and used_bytes + row_bytes > byte_budget:
                    break
                pending.append(dict(row))
                used_bytes += row_bytes
            return pending

    def count_pending(self) -> int:
        with closing(self.connect()) as db:
            return db.execute("SELECT COUNT(*) FROM outbox WHERE state='pending'").fetchone()[0]

    def min_unacked_seq(self) -> int | None:
        with closing(self.connect()) as db:
            row = db.execute("SELECT MIN(seq) FROM outbox WHERE state<>'acked'").fetchone()
            return int(row[0]) if row and row[0] is not None else None

    def settle(self, receipts: list[dict], durable_ack: int) -> None:
        acked_seqs: set[int] = set()
        with self._write_tx() as db:
            for r in receipts:
                if ((r["status"] in {"accepted", "duplicate", "ignored_tombstoned"}
                     and r["seq"] <= durable_ack) or r["status"] == "quarantined_resolved"):
                    db.execute("UPDATE outbox SET state='acked',receipt_id=? WHERE seq=?", (r["receipt_id"], r["seq"]))
                    db.execute("DELETE FROM deadletters WHERE seq=?", (r["seq"],))
                    acked_seqs.add(int(r["seq"]))
                elif r["status"] == "quarantined_pending":
                    row = db.execute("SELECT event_id,event_json FROM outbox WHERE seq=?", (r["seq"],)).fetchone()
                    if row:
                        db.execute("INSERT OR IGNORE INTO deadletters VALUES(?,?,?,?,?,?)",
                                   (r["seq"], row["event_id"], row["event_json"], r.get("reason") or "unknown", r["receipt_id"], _now()))
                        db.execute("UPDATE outbox SET state='quarantined',receipt_id=?,reason=? WHERE seq=?",
                                   (r["receipt_id"], r.get("reason"), r["seq"]))
                elif r['status'] in {'accepted','duplicate','ignored_tombstoned'}:
                    # Persist delivery evidence, NOT a non-contiguous ACK.
                    # Bodies stay intact and FIFO retry remains possible.
                    db.execute("UPDATE outbox SET receipt_id=?,reason='received_waiting_contiguous_ack' WHERE seq=? AND state='pending'",(r['receipt_id'],r['seq']))
            promoted = [row[0] for row in db.execute(
                "SELECT seq FROM outbox WHERE state='pending' AND receipt_id IS NOT NULL AND seq<=?", (durable_ack,))]
            if promoted:
                db.execute("UPDATE outbox SET state='acked',reason=NULL WHERE state='pending' AND receipt_id IS NOT NULL AND seq<=?", (durable_ack,))
                acked_seqs.update(promoted)
            self._compact_acked(db, seqs=acked_seqs)

    def prune_acked(self, *, keep_recent: int = 2000, vacuum: bool = False) -> dict:
        """Delete old acknowledged outbox rows while NEVER touching pending or quarantined rows.

        Always preserves at least `keep_recent` (minimum 1) newest acked rows so
        `last_acknowledged_sequence` stays valid. Runs WAL checkpoint + VACUUM when
        requested to reclaim disk space safely under transport/write locks.
        """
        keep = max(1, int(keep_recent))
        deleted = 0
        vacuumed = False
        with _OUTBOX_TRANSPORT_LOCK:
            with self._write_tx() as db:
                self._compact_acked(db)
                row = db.execute("SELECT MAX(seq) FROM outbox WHERE state='acked'").fetchone()
                max_acked = int(row[0]) if row and row[0] is not None else None
                if max_acked is not None:
                    cutoff = max_acked - keep
                    if cutoff > 0:
                        deleted = db.execute(
                            "DELETE FROM outbox WHERE state='acked' AND seq<=?",
                            (cutoff,),
                        ).rowcount
            if vacuum:
                with self._write_lock, closing(self.connect()) as db:
                    db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                    db.execute("VACUUM")
                    db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                    vacuumed = True
        return {"deleted": deleted, "vacuumed": vacuumed}

    def maybe_prune_and_vacuum(self, *, keep_recent: int = 2000, prune_threshold: int = 500,
                               vacuum_min_bytes: int = 32 * 1024 * 1024) -> dict:
        """Auto-prune old acked rows and VACUUM only when no pending rows remain."""
        with closing(self.connect()) as db:
            pending_count = db.execute("SELECT COUNT(*) FROM outbox WHERE state='pending'").fetchone()[0]
            if pending_count > 0:
                return {"deleted": 0, "vacuumed": False, "skipped": "pending_rows"}
            acked_count = db.execute("SELECT COUNT(*) FROM outbox WHERE state='acked'").fetchone()[0]
            freelist = db.execute("PRAGMA freelist_count").fetchone()[0]
        try:
            size_bytes = self.path.stat().st_size
        except OSError:
            size_bytes = 0
        need_prune = acked_count > (max(1, int(keep_recent)) + max(1, int(prune_threshold)))
        need_vacuum = need_prune or (size_bytes >= vacuum_min_bytes and freelist > 0)
        if not need_prune and not need_vacuum:
            return {"deleted": 0, "vacuumed": False}
        return self.prune_acked(keep_recent=keep_recent, vacuum=need_vacuum)


def _codex_text(item: dict) -> tuple[str | None, str | None]:
    role = item.get("role")
    if role not in {"user", "assistant", "system", "developer"}:
        return None, None
    chunks = []
    for content in item.get("content", []):
        if isinstance(content, dict) and content.get("type") in {"input_text", "output_text", "text"}:
            chunks.append(content.get("text", ""))
    return role, "\n".join(chunks)


def codex_primary_session_meta(file: Path) -> dict | None:
    """A JSONL file belongs to its first native session, even with inherited meta.

    Spawned Codex logs can embed a later parent `session_meta`. Treating that
    record as an identity switch incorrectly credits child work to the parent.
    """
    with file.open("rb") as stream:
        while True:
            before = stream.tell()
            line = stream.readline()
            if not line or not line.endswith(b"\n"):
                return None
            if b"session_meta" not in line:
                continue
            try:
                record = json.loads(line)
            except (UnicodeError, json.JSONDecodeError):
                continue
            if record.get("type") != "session_meta":
                continue
            payload = record.get("payload") or {}
            native_id = payload.get("id")
            if isinstance(native_id, str) and native_id:
                return {"id": native_id, "cwd": payload.get("cwd"),
                        "offset": before, "created_at": iso_utc(record.get("timestamp"))}


def scan_codex(source: dict, outbox: Outbox, device_id: str, *,
               backfill_scope: dict | None = None, after_locator: str | None = None,
               max_units: int | None = None, progress: dict | None = None,
               migration_only: bool = False) -> int:
    root = Path(source["root"]).expanduser().resolve()
    if not root.is_dir():
        raise FileNotFoundError("Codex session root unavailable")
    sid = source["id"]
    policy = source.get("content_policy", "stats_only")
    count = 0
    backfill = backfill_scope is not None or migration_only
    files = [file for file in sorted(root.rglob("*.jsonl")) if file.is_file()
             and (after_locator is None or str(file.relative_to(root)) > after_locator)]
    if progress is not None:
        progress["has_more"] = max_units is not None and len(files) > max_units
        progress["units"] = min(len(files), max_units) if max_units is not None else len(files)
    if max_units is not None:
        files = files[:max_units]
    for file in files:
        if not file.is_file():
            continue
        primary = codex_primary_session_meta(file)
        if primary is None:
            continue
        locator = str(file.relative_to(root))
        stat = file.stat()
        fingerprint = f"{stat.st_dev}:{stat.st_ino}"
        cursor = None if backfill else outbox.cursor(sid, locator)
        offset = cursor["offset"] if cursor and cursor["fingerprint"] == fingerprint and stat.st_size >= cursor["offset"] else 0
        session_id = primary["id"]
        if outbox.is_blocked(sid, session_id):
            if backfill_scope is not None:
                outbox.advance_content_backfill(sid, locator, 0)
            continue
        previous_identity_matches = bool(offset and cursor["session_id"] == session_id)
        turn_id = cursor["turn_id"] if previous_identity_matches else None
        patch_calls = json.loads(cursor["patch_calls_json"]) if previous_identity_matches else {}
        cwd = primary["cwd"]
        counter_id = f"{session_id}:{sha256([sid, locator])}"
        facts = []
        with file.open("rb") as stream:
            stream.seek(offset)
            while True:
                before = stream.tell()
                line = stream.readline()
                if not line or not line.endswith(b"\n"):
                    stream.seek(before)
                    break
                offset = stream.tell()
                try:
                    record = json.loads(line)
                except (UnicodeError, json.JSONDecodeError):
                    if not migration_only and policy != "excluded":
                        facts.append(make_event(sid, session_id, "gap.observed", f"invalid:{before}", "1", before, None,
                                                {"reason": "invalid_native_json", "byte_length": len(line), "line_hash": sha256(list(line))},
                                                device_id, source.get("environment_id")))
                    continue
                if not isinstance(record, dict):
                    record = {"type": "non_object_record", "native_value": record}
                typ = record.get("type")
                payload = record.get("payload") if isinstance(record.get("payload"), dict) else {}
                at = iso_utc(record.get("timestamp"))
                if typ == "session_meta":
                    if (before == primary["offset"] and not migration_only and (not backfill or
                            _in_backfill_scope(backfill_scope, session_id, cwd, at))):
                        from .session_identity import identity
                        session_payload = {"title": None, "cwd": cwd, "created_at": at,
                                           **identity('codex', {'session_source': payload.get('source'), 'created_at': at})}
                        if policy == "full_content":
                            session_payload["native"] = native_payload(record, _redact)
                        facts.append(make_event(sid, session_id, "session.observed", "session", sha256(session_payload), before, at,
                                                session_payload, device_id, source.get("environment_id")))
                if not session_id or policy == "excluded":
                    continue
                if (policy == "full_content" and not migration_only
                        and not (typ == "response_item" and payload.get("type") == "message"
                                 and payload.get("role") in {"user", "assistant", "system", "developer"})
                        and not (typ == "session_meta" and before == primary["offset"])
                        and (backfill_scope is None or _in_backfill_scope(backfill_scope, session_id, cwd, at))):
                    facts.append(make_event(sid, session_id, "native.observed", f"native:{before}",
                                            sha256(native_payload(record, _redact)), before, at,
                                            native_payload(record, _redact), device_id, source.get("environment_id")))
                if (policy == "full_content" and not migration_only and
                        (backfill_scope is None or _in_backfill_scope(backfill_scope, session_id, cwd, at))):
                    facts.extend(_capture_artifacts(source, session_id, explicit_references(record), cwd, before, at, device_id))
                if typ == "event_msg" and payload.get("type") == "task_started":
                    turn_id = payload.get("turn_id") or None
                elif typ == "event_msg" and payload.get("type") == "task_complete":
                    completed_turn_id = payload.get("turn_id")
                else:
                    completed_turn_id = None
                if typ == "response_item" and payload.get("type") == "message":
                    if migration_only:
                        continue
                    if backfill_scope is not None and (not _in_backfill_scope(
                                                           backfill_scope, session_id, cwd, at)):
                        continue
                    role, body = _codex_text(payload)
                    if role is None or body is None:
                        continue
                    original_chars = unicode_codepoints(body)
                    if policy == "stats_only" or role not in {"user", "assistant"}:
                        state, reason, body = "stats_only", "source_policy", None
                    else:
                        body, changed = _redact(body)
                        state, reason = ("redacted" if changed else "full"), None
                    facts.append(make_event(sid, session_id, "message.observed", str(before), "1", before, at,
                                            {"native_message_id": str(before), "role": role,
                                             "input_origin": "human" if role == "user" else "agent",
                                             "content_state": state, "omission_reason": reason, "body": body,
                                             "source_text_char_count": original_chars, "finalized": True,
                                             "native_turn_id": turn_id,
                                             **({"native": native_payload(record, _redact)} if policy == "full_content" else {})},
                                            device_id, source.get("environment_id")))
                elif typ == "response_item" and payload.get("type") == "custom_tool_call" and payload.get("name") == "apply_patch":
                    call_id = payload.get("call_id")
                    patch_input = payload.get("input")
                    paths = _patch_intent_paths(patch_input) if isinstance(patch_input, str) else []
                    if isinstance(call_id, str) and paths:
                        patch_calls[call_id] = {"paths": paths, "session_id": session_id,
                                                "cwd": cwd, "turn_id": turn_id}
                        if len(patch_calls) > 100:
                            patch_calls.pop(next(iter(patch_calls)))
                elif typ == "response_item" and payload.get("type") == "custom_tool_call_output":
                    call_id = payload.get("call_id")
                    patch_call = patch_calls.pop(call_id, None) if isinstance(call_id, str) else None
                    output = payload.get("output")
                    if patch_call and isinstance(output, str) and (backfill_scope is None or _in_backfill_scope(
                            backfill_scope, patch_call["session_id"], patch_call["cwd"], at)):
                        for relation, native_path in _successful_patch_files(patch_call["paths"], output):
                            path = Path(native_path)
                            if not path.is_absolute():
                                if not patch_call["cwd"]:
                                    continue
                                path = Path(patch_call["cwd"]) / path
                            # Preserve the source-reported path rather than consulting today's
                            # filesystem (which might have moved since the patch completed).
                            resolved = os.path.normpath(str(path))
                            if policy == "full_content" and not migration_only:
                                facts.extend(_capture_artifacts(source, session_id, [resolved], patch_call["cwd"], before, at, device_id))
                            root_ref, relative_path = _source_cwd_file_ref(
                                sid, patch_call["cwd"], resolved)
                            native_file_id = f"apply_patch:{call_id}:{sha256([relation, resolved])}"
                            facts.append(make_event(sid, patch_call["session_id"], "file.observed",
                                                    native_file_id, "1", before, at,
                                                    {"native_file_event_id": native_file_id,
                                                     "native_path": resolved, "cwd": patch_call["cwd"],
                                                     "root_ref": root_ref, "relative_path": relative_path,
                                                     "relation": relation, "operation_status": "succeeded",
                                                     "run_ref": patch_call["turn_id"],
                                                     "evidence_refs": [{"kind": "codex_apply_patch",
                                                                        "call_id": call_id,
                                                                        "source_order": before}]},
                                                    device_id, source.get("environment_id"),
                                                    {"certainty": "derived",
                                                     "rule_id": "codex_apply_patch_success_v1",
                                                     "reason": "Matched a successful apply_patch result to its call"}))
                elif not backfill and typ == "event_msg" and payload.get("type") in {"task_started", "task_complete"}:
                    status = "running" if payload["type"] == "task_started" else "completed"
                    native_turn_id = payload.get("turn_id")
                    if native_turn_id:
                        facts.append(make_event(sid, session_id, "run.observed", native_turn_id, status, before, at,
                                                {"native_turn_id": native_turn_id, "status": status,
                                                 "start_at": iso_utc(payload.get("started_at")) or (at if status == "running" else None),
                                                 "end_at": (iso_utc(payload.get("completed_at")) or at) if status == "completed" else None,
                                                 "duration_ms": payload.get("duration_ms"),
                                                 "duration_basis": "source" if payload.get("duration_ms") is not None else None,
                                                 "model_attribution": {"kind": "unknown"}},
                                                device_id, source.get("environment_id")))
                elif (not backfill or migration_only) and typ == "event_msg" and payload.get("type") == "token_count":
                    usage = payload.get("info") or {}
                    totals = usage.get("total_token_usage") or {}
                    total = totals.get("total_tokens")
                    if isinstance(total, int):
                        facts.append(make_event(sid, session_id, "usage.observed", f"counter:{before}", "1", before, at,
                                                {"usage_key": "codex_total", "quantity_semantics": "cumulative_snapshot",
                                                 "coverage_scope": "session", "counter_id": counter_id, "epoch_id": counter_id,
                                                 "source_time": at, "total_tokens": total}, device_id, source.get("environment_id")))
                    components = (("input_tokens", "codex_input"),
                                  ("output_tokens", "codex_output"),
                                  ("cached_input_tokens", "codex_cached_input"))
                    for source_field, usage_key in components:
                        component = totals.get(source_field)
                        if isinstance(component, int) and component >= 0:
                            facts.append(make_event(sid, session_id, "usage.observed", f"{usage_key}:{before}", "1", before, at,
                                                    {"usage_key": usage_key, "quantity_semantics": "cumulative_snapshot",
                                                     "coverage_scope": "session", "counter_id": counter_id, "epoch_id": counter_id,
                                                     "source_time": at, "total_tokens": component},
                                                    device_id, source.get("environment_id")))
                if completed_turn_id and completed_turn_id == turn_id:
                    turn_id = None
        added = outbox.append(sid, locator, offset, fingerprint, session_id, facts,
                              turn_id=turn_id, advance_cursor=not backfill,
                              patch_calls=patch_calls, cwd=cwd)
        count += added
        if backfill_scope is not None:
            outbox.advance_content_backfill(sid, locator, added)
    return count


def hermes_usage_payload(row: dict) -> dict:
    """Preserve native counters and billing identity; never infer missing calls."""
    identity=[row.get(k) for k in ('model','billing_provider','billing_base_url','billing_mode','task')]
    incoming,outgoing=row.get('input_tokens'),row.get('output_tokens')
    return {'usage_key':sha256(identity),'quantity_semantics':'aggregate','coverage_scope':'session_model',
            'model':row.get('model'),'provider':row.get('billing_provider'),
            'billing_mode':row.get('billing_mode'),'task':row.get('task'),
            'input_tokens':incoming,'output_tokens':outgoing,'cached_input_tokens':row.get('cache_read_tokens'),
            'cache_read_tokens':row.get('cache_read_tokens'),'cache_write_tokens':row.get('cache_write_tokens'),
            'reasoning_output_tokens':row.get('reasoning_tokens'),'api_call_count':row.get('api_call_count'),
            'first_seen':iso_utc(row.get('first_seen')),'last_seen':iso_utc(row.get('last_seen')),
            'total_tokens':incoming+outgoing if incoming is not None and outgoing is not None else None}


def hermes_content_size_event(conn, source, native_id, device_id, message_columns):
    """Count original UTF-8 fields at source; never export bodies in this fact."""
    from .session_identity import HERMES_SIZE_FACT

    if source.get('content_policy') == 'excluded' or not {'content','tool_calls'} <= message_columns:
        return None
    newest, size = conn.execute('''SELECT max(id),
        sum(length(CAST(coalesce(content,'') AS BLOB))+length(CAST(coalesce(tool_calls,'') AS BLOB)))
        FROM messages WHERE session_id=?''', (native_id,)).fetchone()
    if newest is None or size is None:
        return None
    payload = {'payload_bytes':size}
    return make_event(source['id'], native_id, 'session.observed', HERMES_SIZE_FACT,
                      sha256([newest, size]), newest, None, payload, device_id, source.get('environment_id'))


def scan_hermes(source: dict, outbox: Outbox, device_id: str, *,
                backfill_scope: dict | None = None, after_locator: str | None = None,
                max_units: int | None = None, progress: dict | None = None) -> int:
    path = Path(source["root"]).expanduser().resolve()
    if path.is_dir():
        path = path / "state.db"
    if not path.is_file():
        raise FileNotFoundError("Hermes state database unavailable")
    sid = source["id"]
    policy = source.get("content_policy", "stats_only")
    backfill = backfill_scope is not None
    count = 0
    uri = path.as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True, timeout=10)) as source_db:
        source_db.row_factory = sqlite3.Row
        session_available = {r[1] for r in source_db.execute("PRAGMA table_info(sessions)")}
        message_available = {r[1] for r in source_db.execute("PRAGMA table_info(messages)")}
        tables = {r[0] for r in source_db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        session_columns = sorted(HERMES_SESSION_FIELDS & session_available)
        message_columns = sorted(HERMES_MESSAGE_FIELDS & message_available)
        sessions = source_db.execute("SELECT " + ",".join(session_columns) + " FROM sessions ORDER BY started_at,id").fetchall()
        if backfill:
            sessions = sorted((s for s in sessions if after_locator is None or "session:" + str(s["id"]) > after_locator),
                              key=lambda s: "session:" + str(s["id"]))
        if not backfill and max_units is not None:
            marker = 'hermes_rotation:'+sid
            native_sessions=len(sessions)
            with closing(outbox.connect()) as meta:
                checkpoint=meta.execute("SELECT value FROM meta WHERE key=?",(marker,)).fetchone()
            sessions.sort(key=lambda s:str(s["id"]))
            if checkpoint:
                sessions=[s for s in sessions if str(s["id"])>checkpoint[0]]+[s for s in sessions if str(s["id"])<=checkpoint[0]]
        visited=0
        def rotated(session_id):
            nonlocal visited
            if not backfill and max_units is not None:
                with outbox._write_tx() as meta:
                    meta.execute("INSERT OR REPLACE INTO meta VALUES(?,?)",(marker,str(session_id)))
                    visited+=1
                    previous=meta.execute('select value from meta where key=?',(marker+':coverage',)).fetchone()
                    prior=json.loads(previous[0]) if previous else {}
                    last=prior.get('through','')
                    coverage=dict(through=str(session_id),visits=visited,native_sessions=native_sessions,
                        completed_passes=int(prior.get('completed_passes',0))+int(bool(last) and str(session_id)<=last),at=_now())
                    meta.execute("INSERT OR REPLACE INTO meta VALUES(?,?)",(marker+':coverage',json.dumps(coverage)))
        if progress is not None:
            progress["has_more"] = max_units is not None and len(sessions) > max_units
            progress["units"] = min(len(sessions), max_units) if max_units is not None else len(sessions)
        if max_units is not None:
            sessions = sessions[:max_units]
        for s in sessions:
            locator = "session:" + str(s["id"])
            if outbox.is_blocked(sid, s["id"]):
                if backfill:
                    outbox.advance_content_backfill(sid, locator, 0)
                rotated(s["id"])
                continue
            cursor = None if backfill else outbox.cursor(sid, locator)
            order = int(cursor["offset"]) if cursor else 0
            prior_order = order
            facts = []
            at = iso_utc(s["started_at"])
            session_payload = {"title": s["title"], "cwd": s["cwd"], "created_at": at,
                               "session_source": s['source'] if 'source' in s.keys() else None,
                               "parent_session_id": s['parent_session_id'] if 'parent_session_id' in s.keys() else None}
            if policy == "full_content":
                session_payload["native"] = {**native_payload(dict(s), _redact),
                                             "omitted_native_columns": sorted(session_available - HERMES_SESSION_FIELDS),
                                             "unavailable_native_tables": [] if "session_model_usage" in tables else ["session_model_usage"]}
            if not backfill or _in_backfill_scope(backfill_scope, s["id"], s["cwd"], at):
                facts.append(make_event(sid, s["id"], "session.observed", "session", sha256(session_payload), 0, at,
                                        session_payload, device_id, source.get("environment_id")))
            if policy != "excluded":
                messages = source_db.execute("SELECT " + ",".join(message_columns) + " FROM messages WHERE session_id=? AND id>? ORDER BY id",
                                             (s["id"], 0 if backfill else order)).fetchall()
                for m in messages:
                    order = max(order, int(m["id"]))
                    occurred_at = iso_utc(m["timestamp"])
                    if backfill and (not _in_backfill_scope(
                            backfill_scope, s["id"], s["cwd"], occurred_at)):
                        continue
                    body = m["content"] or ""
                    if not isinstance(body, str):
                        body = ""
                    if policy == "full_content":
                        facts.extend(_capture_artifacts(source, s["id"], explicit_references(dict(m)), s["cwd"], int(m["id"]), occurred_at, device_id))
                    original_chars = unicode_codepoints(body)
                    if policy == "stats_only":
                        state, reason, body = "stats_only", "source_policy", None
                    else:
                        body, changed = _redact(body)
                        state, reason = ("redacted" if changed else "full"), None
                    facts.append(make_event(sid, s["id"], "message.observed", str(m["id"]), "1", int(m["id"]),
                                            occurred_at,
                                            {"native_message_id": str(m["id"]), "role": m["role"],
                                             "input_origin": "human" if m["role"] == "user" else "agent",
                                             "content_state": state, "omission_reason": reason, "body": body,
                                             "source_text_char_count": original_chars, "finalized": True,
                                             **({"native": {**native_payload(dict(m), _redact), "omitted_native_columns": sorted(message_available - HERMES_MESSAGE_FIELDS)}} if policy == "full_content" else {})},
                                            device_id, source.get("environment_id")))
                if (policy == "full_content" and "session_model_usage" in tables and
                        (not backfill or _in_backfill_scope(backfill_scope, s["id"], s["cwd"], None))):
                    allowed_usage = {"session_id", "model", "billing_provider", "billing_mode", "task", "api_call_count",
                                     "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens",
                                     "estimated_cost_usd", "actual_cost_usd", "cost_status", "cost_source", "first_seen", "last_seen"}
                    usage_columns = sorted(allowed_usage & {r[1] for r in source_db.execute("PRAGMA table_info(session_model_usage)")})
                    for native_usage in source_db.execute("SELECT " + ",".join(usage_columns) + " FROM session_model_usage WHERE session_id=?", (s["id"],)):
                        usage_dict = dict(native_usage)
                        native = native_payload({"type": "session_model_usage", "payload": usage_dict}, _redact)
                        native_id = "usage:" + sha256([usage_dict.get(k) for k in ("model", "billing_provider", "billing_mode", "task")])
                        facts.append(make_event(sid, s["id"], "native.observed", native_id, sha256(native), None,
                                                None, native, device_id, source.get("environment_id")))
                fields=('model','billing_provider','billing_base_url','billing_mode','task','input_tokens','output_tokens',
                        'cache_read_tokens','reasoning_tokens','cache_write_tokens','api_call_count','first_seen','last_seen')
                available={r[1] for r in source_db.execute('PRAGMA table_info(session_model_usage)')} if 'session_model_usage' in tables else set()
                select=','.join(k if k in available else 'NULL AS '+k for k in fields)
                usage_rows = [] if backfill or "session_model_usage" not in tables else source_db.execute(
                    'SELECT '+select+' FROM session_model_usage WHERE session_id=?',(s['id'],)).fetchall()
                for u in usage_rows:
                    payload = hermes_usage_payload(dict(u))
                    facts.append(make_event(sid, s["id"], "usage.observed", payload['usage_key'],
                                            sha256(payload), None, None, payload, device_id,
                                            source.get("environment_id"),
                                            {"certainty": "recorded", "rule_id": "hermes_session_model_aggregate",
                                             "reason": "Native model counters; only attribute to buckets containing their complete native bounds"}))
            if not backfill and order > prior_order:
                size_fact = hermes_content_size_event(source_db, source, s['id'], device_id, message_available)
                if size_fact:
                    facts.append(size_fact)
            # Release the SQLite writer between chunks. Advance coverage only once every chunk is durable.
            added=0
            for offset in range(0,len(facts),16):
                added+=outbox.append(sid,locator,order,"hermes-db",s["id"],facts[offset:offset+16],advance_cursor=False)
            if not backfill:
                outbox.append(sid,locator,order,"hermes-db",s["id"],(),advance_cursor=True)
            rotated(s["id"])
            count += added
            if backfill:
                outbox.advance_content_backfill(sid, locator, added)
    return count


_ANTIGRAVITY_SUMMARY_FIELDS = (
    "conversation_id", "title", "workspace_uris", "parent_conversation_id",
    "nesting_depth", "agent_name", "last_modified_time", "last_user_input_time",
)


def _antigravity_summaries(root: Path) -> dict[str, dict]:
    summary_db = root / "conversation_summaries.db"
    if not summary_db.is_file():
        return {}
    result: dict[str, dict] = {}
    conn = None
    try:
        try:
            conn = sqlite3.connect(summary_db.as_uri() + "?mode=ro", uri=True, timeout=3)
            conn.execute("SELECT 1").fetchone()
        except sqlite3.OperationalError:
            if conn is not None:
                conn.close()
            conn = sqlite3.connect(summary_db.as_uri() + "?mode=ro&immutable=1", uri=True, timeout=3)
        with closing(conn):
            conn.execute("PRAGMA query_only=ON")
            conn.row_factory = sqlite3.Row
            tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if "conversation_summaries" in tables:
                available = {r[1] for r in conn.execute("PRAGMA table_info(conversation_summaries)")}
                cols = [c for c in _ANTIGRAVITY_SUMMARY_FIELDS if c in available]
                if "conversation_id" in cols:
                    for row in conn.execute("SELECT " + ",".join(cols) + " FROM conversation_summaries"):
                        cid = row["conversation_id"]
                        if isinstance(cid, str) and cid:
                            result[cid] = {k: row[k] for k in cols}
            if "conversation_parents" in tables:
                for row in conn.execute("SELECT conversation_id, parent_id FROM conversation_parents"):
                    cid, pid = row[0], row[1]
                    if isinstance(cid, str) and cid and isinstance(pid, str) and pid:
                        entry = result.setdefault(cid, {"conversation_id": cid})
                        if not entry.get("parent_conversation_id"):
                            entry["parent_conversation_id"] = pid
    except (sqlite3.Error, OSError):
        return result
    return result


def _is_nexus_workspace(workspace_uris: Any) -> bool:
    if not workspace_uris:
        return False
    raw = json.dumps(workspace_uris, ensure_ascii=False) if isinstance(workspace_uris, list) else str(workspace_uris)
    lower = unquote(raw).lower()
    return (
        "nexus_proactive_agy_" in lower
        or "nexus_agy_brain_" in lower
        or "/nexusprojects" in lower
        or "/personal/nexus" in lower
        or "/runtime/nexus" in lower
    )


def _nexus_session_source(cwd: str | None, workspace_uris: Any = None) -> str:
    combined = f"{cwd or ''} {unquote(str(workspace_uris or ''))}".lower()
    if "nexusprojects" in combined:
        return "nexus_task"
    if "nexus_proactive_agy_" in combined or "nexus_agy_brain_" in combined:
        return "nexus_brain"
    return "nexus_cli"


def _nexus_summaries(root: Path, source: dict | None = None) -> dict[str, dict]:
    """Read Nexus-scoped conversations from Antigravity CLI conversation_summaries.db."""
    summary_db = root / "conversation_summaries.db"
    result: dict[str, dict] = {}
    if summary_db.is_file():
        conn = None
        try:
            try:
                conn = sqlite3.connect(summary_db.as_uri() + "?mode=ro", uri=True, timeout=3)
                conn.execute("SELECT 1").fetchone()
            except sqlite3.OperationalError:
                if conn is not None:
                    conn.close()
                conn = sqlite3.connect(summary_db.as_uri() + "?mode=ro&immutable=1", uri=True, timeout=3)
            with closing(conn):
                conn.execute("PRAGMA query_only=ON")
                conn.row_factory = sqlite3.Row
                tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                if "conversation_summaries" in tables:
                    available = {r[1] for r in conn.execute("PRAGMA table_info(conversation_summaries)")}
                    cols = [c for c in _ANTIGRAVITY_SUMMARY_FIELDS if c in available]
                    if "conversation_id" in cols and "workspace_uris" in available:
                        query = (
                            "SELECT " + ",".join(cols) +
                            " FROM conversation_summaries WHERE lower(coalesce(workspace_uris,'')) LIKE '%nexus%'"
                        )
                        for row in conn.execute(query):
                            cid = row["conversation_id"]
                            ws = row["workspace_uris"]
                            if isinstance(cid, str) and cid and _is_nexus_workspace(ws):
                                result[cid] = {k: row[k] for k in cols}
        except (sqlite3.Error, OSError):
            pass
    # Also check recent Nexus brain_runs NDJSON files in case a brand-new run has not
    # yet been indexed into conversation_summaries.db.
    brain_logs = (source or {}).get("nexus_brain_logs")
    if isinstance(brain_logs, str) and brain_logs.strip():
        log_dir = Path(brain_logs).expanduser()
        if log_dir.is_dir():
            try:
                ndjson_files = sorted(log_dir.glob("*_agy.ndjson"), key=lambda p: p.name, reverse=True)[:50]
                for log_file in ndjson_files:
                    try:
                        with log_file.open("r", encoding="utf-8", errors="replace") as fh:
                            first = fh.readline()
                        if not first:
                            continue
                        obj = json.loads(first)
                        cid = obj.get("conversation_id")
                        if isinstance(cid, str) and cid and cid not in result:
                            cwd = (obj.get("init") or {}).get("cwd") if isinstance(obj.get("init"), dict) else None
                            ws = [f"file://{cwd}"] if isinstance(cwd, str) and cwd else ["file:///tmp/nexus_proactive_agy_live"]
                            result[cid] = {"conversation_id": cid, "workspace_uris": json.dumps(ws)}
                    except (OSError, ValueError, TypeError):
                        continue
            except OSError:
                pass
    return result


def _nexus_transcript_files(root: Path, summaries: dict[str, dict]) -> list[Path]:
    brain_dir = root / "brain"
    if not brain_dir.is_dir():
        return []
    files: list[Path] = []
    for conv_id in sorted(summaries.keys()):
        tf = brain_dir / conv_id / ".system_generated" / "logs" / "transcript_full.jsonl"
        if tf.is_file():
            files.append(tf)
    return files


def _clean_single_line(text: str, limit: int = 96) -> str:
    cleaned = re.sub(r"\s+", " ", text or "").strip()
    if len(cleaned) > limit:
        return cleaned[:limit - 1].rstrip() + "…"
    return cleaned


def _extract_nexus_title(file: Path, session_source: str, cwd: str | None) -> str | None:
    """Derive a concise, human-readable title for Nexus task & brain runs."""
    user_text = ""
    last_response = ""
    try:
        with file.open("rb") as stream:
            for idx, line in enumerate(stream):
                if idx > 15:
                    break
                if not line.endswith(b"\n"):
                    break
                try:
                    rec = json.loads(line)
                except (UnicodeError, json.JSONDecodeError):
                    continue
                if isinstance(rec, dict) and rec.get("type") == "USER_INPUT" and isinstance(rec.get("content"), str):
                    user_text = _strip_user_request(rec["content"])
                    break
            # Read tail (up to 64 KiB) to extract final planner response summary
            size = stream.seek(0, os.SEEK_END)
            tail_start = max(0, size - 65536)
            stream.seek(tail_start)
            if tail_start > 0:
                stream.readline()
            for line in stream:
                if not line.endswith(b"\n"):
                    break
                try:
                    rec = json.loads(line)
                except (UnicodeError, json.JSONDecodeError):
                    continue
                if isinstance(rec, dict) and rec.get("type") == "PLANNER_RESPONSE" and isinstance(rec.get("content"), str) and rec["content"].strip():
                    last_response = rec["content"].strip()
    except OSError:
        return None

    if session_source == "nexus_task":
        m = re.search(r"请高质量完成以下任务[：:]\s*([^\r\n]+)", user_text)
        if m:
            return "[任务] " + _clean_single_line(m.group(1), 88)
        if cwd:
            folder = Path(cwd).name
            folder = re.sub(r"^\d+_", "", folder).replace("_", " ").strip()
            if folder:
                return "[任务] " + _clean_single_line(folder, 88)
        if user_text:
            first_line = next((ln.strip().lstrip("# ") for ln in user_text.splitlines() if ln.strip()), "")
            if first_line:
                return "[任务] " + _clean_single_line(first_line, 88)
        return "[任务] Nexus 任务执行"

    if session_source == "nexus_brain":
        # Prefer explicit summary from final JSON output
        if last_response:
            m_sum = re.search(r'"summary"\s*:\s*"((?:[^"\\]|\\.)+)"', last_response)
            if m_sum:
                try:
                    decoded = json.loads(f'"{m_sum.group(1)}"')
                except ValueError:
                    decoded = m_sum.group(1)
                if decoded.strip():
                    return "[大脑] " + _clean_single_line(decoded, 88)
            titles = re.findall(r'"title"\s*:\s*"((?:[^"\\]|\\.)+)"', last_response)
            if titles:
                uniq: list[str] = []
                for raw_t in titles:
                    try:
                        t = json.loads(f'"{raw_t}"').strip()
                    except ValueError:
                        t = raw_t.strip()
                    if t and t not in uniq:
                        uniq.append(t)
                    if len(uniq) >= 2:
                        break
                if uniq:
                    return "[大脑分诊] " + _clean_single_line(" / ".join(uniq), 84)
        if "主动大脑唤醒指令" in user_text:
            return "[大脑] 主动大脑巡检"
        if "跨源认知分诊" in user_text:
            return "[大脑] 跨源认知分诊"
        first_line = next((ln.strip().lstrip("# ") for ln in user_text.splitlines() if ln.strip()), "")
        if first_line:
            return "[大脑] " + _clean_single_line(first_line, 88)
        return "[大脑] Nexus 后台分析"

    first_line = next((ln.strip().lstrip("# ") for ln in user_text.splitlines() if ln.strip()), "")
    if first_line:
        return "[Nexus] " + _clean_single_line(first_line, 88)
    return "[Nexus] CLI 运行"


def _unescape_pbtxt(raw: str) -> str:
    out = bytearray()
    i = 0
    n = len(raw)
    simple = {"n": b"\n", "r": b"\r", "t": b"\t", "\\": b"\\", '"': b'"', "'": b"'"}
    while i < n:
        ch = raw[i]
        if ch == "\\" and i + 1 < n:
            nxt = raw[i + 1]
            if nxt in simple:
                out.extend(simple[nxt])
                i += 2
                continue
            if "0" <= nxt <= "7":
                oct_digits = raw[i + 1:i + 4]
                j = 0
                while j < len(oct_digits) and "0" <= oct_digits[j] <= "7":
                    j += 1
                out.append(int(oct_digits[:j], 8) & 0xFF)
                i += 1 + j
                continue
        out.extend(ch.encode("utf-8"))
        i += 1
    return out.decode("utf-8", errors="replace")


def _antigravity_annotation_title(root: Path, conv_id: str) -> str | None:
    path = root / "annotations" / f"{conv_id}.pbtxt"
    if not path.is_file():
        return None
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    match = re.search(r'title:"((?:[^"\\]|\\.)*)"', text)
    if not match:
        return None
    title = _unescape_pbtxt(match.group(1)).strip()
    return title or None


def _antigravity_cwd(workspace_uris: Any) -> str | None:
    uris: list[str] = []
    if isinstance(workspace_uris, list):
        uris = [u for u in workspace_uris if isinstance(u, str)]
    elif isinstance(workspace_uris, str):
        raw = workspace_uris.strip()
        if raw.startswith("["):
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, list):
                    uris = [u for u in parsed if isinstance(u, str)]
            except (ValueError, TypeError):
                uris = []
        elif raw:
            uris = [raw]
    for uri in uris:
        if uri.startswith("file://"):
            decoded = unquote(urlsplit(uri).path)
            if decoded:
                return decoded
    return None


def _strip_user_request(text: str) -> str:
    match = re.fullmatch(r"<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?</USER_REQUEST>", text.strip())
    return match.group(1) if match else text


def _antigravity_first_created_at(file: Path) -> str | None:
    try:
        with file.open("rb") as stream:
            for _ in range(32):
                line = stream.readline()
                if not line or not line.endswith(b"\n"):
                    break
                try:
                    rec = json.loads(line)
                except (UnicodeError, json.JSONDecodeError):
                    continue
                if isinstance(rec, dict):
                    at = iso_utc(rec.get("created_at"))
                    if at:
                        return at
    except OSError:
        return None
    return None


def _antigravity_has_swarm_marker(file: Path) -> bool:
    try:
        with file.open("rb") as stream:
            for _ in range(16):
                line = stream.readline()
                if not line or not line.endswith(b"\n"):
                    break
                try:
                    rec = json.loads(line)
                except (UnicodeError, json.JSONDecodeError):
                    continue
                if not isinstance(rec, dict):
                    continue
                rec_type = rec.get("type")
                if rec_type in {"USER_INPUT", "SYSTEM_MESSAGE"}:
                    content = rec.get("content")
                    if isinstance(content, str) and (
                        "<swarm_worker>" in content
                        or "You have just started. Your assignment (recorded on the board as #" in content
                    ):
                        return True
                    if rec_type == "USER_INPUT":
                        return False
    except OSError:
        return False
    return False


def _antigravity_file_tool_events(tool_calls: Any, cwd: str | None) -> list[tuple[str, str, str]]:
    if not isinstance(tool_calls, list):
        return []
    events: list[tuple[str, str, str]] = []
    for tc in tool_calls:
        if not isinstance(tc, dict):
            continue
        raw_name = tc.get("name")
        if not isinstance(raw_name, str) or not raw_name:
            continue
        name = raw_name.rsplit(":", 1)[-1]
        args = tc.get("args")
        if isinstance(args, str):
            try:
                args = json.loads(args)
            except (ValueError, TypeError):
                args = None
        if not isinstance(args, dict):
            continue
        raw_path = None
        relation = None
        if name in {"write_file", "write_to_file"}:
            raw_path = args.get("Path") or args.get("TargetFile")
            relation = "modified" if (args.get("Overwrite") or args.get("Append")) else "created"
        elif name in {"edit_file", "replace_file_content", "multi_replace_file_content"}:
            raw_path = args.get("Path") or args.get("TargetFile")
            relation = "modified"
        elif name in {"read_file", "view_file"}:
            raw_path = args.get("Path") or args.get("AbsolutePath")
            relation = "referenced"
        elif name == "delete_file":
            raw_path = args.get("Path")
            relation = "deleted"
        if not isinstance(raw_path, str) or not raw_path.strip() or not relation:
            continue
        path = Path(raw_path.strip())
        if not path.is_absolute():
            if not cwd:
                continue
            path = Path(cwd) / path
        resolved = os.path.normpath(str(path))
        events.append((name, relation, resolved))
    return events


def scan_antigravity(source: dict, outbox: Outbox, device_id: str, *,
                     backfill_scope: dict | None = None, after_locator: str | None = None,
                     max_units: int | None = None, progress: dict | None = None,
                     only_files: list[Path] | None = None) -> int:
    from .session_identity import identity

    root = Path(source["root"]).expanduser().resolve()
    if not root.is_dir():
        raise FileNotFoundError("Antigravity root unavailable")
    sid = source["id"]
    policy = source.get("content_policy", "stats_only")
    backfill = backfill_scope is not None
    summaries = _antigravity_summaries(root)
    brain_dir = root / "brain"
    if only_files is not None:
        all_files = sorted(only_files, key=str)
    else:
        all_files = sorted(brain_dir.glob("*/.system_generated/logs/transcript_full.jsonl"), key=str) if brain_dir.is_dir() else []
    files = [f for f in all_files if f.is_file() and (after_locator is None or str(f) > after_locator)]
    if progress is not None:
        progress["has_more"] = max_units is not None and len(files) > max_units
        progress["units"] = min(len(files), max_units) if max_units is not None else len(files)
    if max_units is not None:
        files = files[:max_units]
    count = 0
    for file in files:
        if not file.is_file():
            continue
        conv_id = file.parents[2].name
        if not conv_id:
            continue
        locator = str(file)
        if outbox.is_blocked(sid, conv_id):
            if backfill:
                outbox.advance_content_backfill(sid, locator, 0)
            continue
        st = file.stat()
        fingerprint = f"{st.st_dev}:{st.st_ino}"
        cursor = None if backfill else outbox.cursor(sid, locator)
        offset = cursor["offset"] if cursor and cursor["fingerprint"] == fingerprint and st.st_size >= cursor["offset"] else 0
        summary = summaries.get(conv_id, {})
        title = (summary.get("title") or "").strip() if isinstance(summary.get("title"), str) else ""
        title = title or _antigravity_annotation_title(root, conv_id)
        cwd = _antigravity_cwd(summary.get("workspace_uris"))
        raw_parent = summary.get("parent_conversation_id")
        parent_session_id = raw_parent.strip() if isinstance(raw_parent, str) and raw_parent.strip() else None
        raw_depth = summary.get("nesting_depth")
        nesting_depth = int(raw_depth) if isinstance(raw_depth, int) and not isinstance(raw_depth, bool) else 0
        is_subagent = bool(parent_session_id or nesting_depth > 0 or _antigravity_has_swarm_marker(file))
        session_source = "subagent" if is_subagent else "desktop"

        parsed_lines: list[tuple[int, int, dict | None, bytes]] = []
        with file.open("rb") as stream:
            stream.seek(offset)
            while True:
                before = stream.tell()
                line = stream.readline()
                if not line or not line.endswith(b"\n"):
                    break
                after = stream.tell()
                try:
                    rec = json.loads(line)
                except (UnicodeError, json.JSONDecodeError):
                    parsed_lines.append((before, after, None, line))
                else:
                    parsed_lines.append((before, after, rec if isinstance(rec, dict) else {"type": "NON_OBJECT"}, line))

        last_non_running = -1
        for idx, (_, _, rec, _) in enumerate(parsed_lines):
            if rec is None or rec.get("status") != "RUNNING":
                last_non_running = idx
        to_process = parsed_lines[:last_non_running + 1] if last_non_running >= 0 else []
        new_offset = to_process[-1][1] if to_process else offset

        created_at = _antigravity_first_created_at(file)
        if created_at is None:
            for _, _, rec, _ in to_process:
                if rec:
                    created_at = iso_utc(rec.get("created_at"))
                    if created_at:
                        break

        facts: list[dict] = []
        if policy != "excluded" and (not backfill or _in_backfill_scope(backfill_scope, conv_id, cwd, created_at)):
            session_payload = {
                "title": title,
                "cwd": cwd,
                "created_at": created_at,
                "session_source": session_source,
                "parent_session_id": parent_session_id,
                "record_bytes": int(st.st_size),
                "sources": [locator],
                **identity("antigravity", {
                    "session_source": session_source,
                    "parent_session_id": parent_session_id,
                    "created_at": created_at,
                }),
            }
            facts.append(make_event(
                sid, conv_id, "session.observed", "session", sha256(session_payload),
                0, created_at, session_payload, device_id, source.get("environment_id"),
            ))

        if policy != "excluded":
            for before, _, rec, raw_line in to_process:
                if rec is None:
                    facts.append(make_event(
                        sid, conv_id, "gap.observed", f"invalid:{before}", "1", before, None,
                        {"reason": "invalid_native_json", "byte_length": len(raw_line), "line_hash": sha256(list(raw_line))},
                        device_id, source.get("environment_id"),
                    ))
                    continue
                at = iso_utc(rec.get("created_at"))
                if backfill and not _in_backfill_scope(backfill_scope, conv_id, cwd, at):
                    continue
                raw_step = rec.get("step_index")
                step_index = raw_step if type(raw_step) is int and raw_step >= 0 else before
                rec_type = rec.get("type")

                if rec_type == "USER_INPUT":
                    raw_body = rec.get("content")
                    body_text = _strip_user_request(raw_body) if isinstance(raw_body, str) else ""
                    original_chars = unicode_codepoints(body_text)
                    if policy == "stats_only":
                        state, reason, body = "stats_only", "source_policy", None
                    else:
                        body, changed = _redact(body_text)
                        state, reason = ("redacted" if changed else "full"), None
                    msg_id = f"step:{step_index}"
                    msg_payload: dict[str, Any] = {
                        "native_message_id": msg_id,
                        "role": "user",
                        "input_origin": "human",
                        "content_state": state,
                        "omission_reason": reason,
                        "body": body,
                        "source_text_char_count": original_chars,
                        "finalized": True,
                    }
                    if policy == "full_content":
                        msg_payload["native"] = native_payload(rec, _redact)
                    facts.append(make_event(
                        sid, conv_id, "message.observed", msg_id, "1", before, at,
                        msg_payload, device_id, source.get("environment_id"),
                    ))

                elif rec_type == "PLANNER_RESPONSE":
                    raw_content = rec.get("content")
                    tool_calls = rec.get("tool_calls") if isinstance(rec.get("tool_calls"), list) else []
                    has_content = isinstance(raw_content, str) and raw_content != ""
                    if has_content:
                        original_chars = unicode_codepoints(raw_content)
                        if policy == "stats_only":
                            state, reason, body = "stats_only", "source_policy", None
                        else:
                            body, changed = _redact(raw_content)
                            state, reason = ("redacted" if changed else "full"), None
                        msg_id = f"step:{step_index}"
                        msg_payload = {
                            "native_message_id": msg_id,
                            "role": "assistant",
                            "input_origin": "agent",
                            "content_state": state,
                            "omission_reason": reason,
                            "body": body,
                            "source_text_char_count": original_chars,
                            "finalized": bool(not tool_calls),
                        }
                        if policy == "full_content":
                            msg_payload["native"] = native_payload(rec, _redact)
                        facts.append(make_event(
                            sid, conv_id, "message.observed", msg_id, "1", before, at,
                            msg_payload, device_id, source.get("environment_id"),
                        ))
                    elif policy == "full_content" and tool_calls:
                        compact = {
                            "type": rec_type,
                            "step_index": step_index,
                            "status": rec.get("status"),
                            "timestamp": rec.get("created_at"),
                            "model": rec.get("model"),
                            "tool_calls": [{"name": tc.get("name")} for tc in tool_calls if isinstance(tc, dict)],
                        }
                        native = native_payload(compact, _redact)
                        facts.append(make_event(
                            sid, conv_id, "native.observed", f"native:step:{step_index}", sha256(native),
                            before, at, native, device_id, source.get("environment_id"),
                        ))

                    if not backfill:
                        raw_inp = rec.get("input_tokens")
                        raw_out = rec.get("output_tokens")
                        raw_cache = rec.get("cache_read_tokens")
                        inp = raw_inp if type(raw_inp) is int and raw_inp >= 0 else 0
                        out = raw_out if type(raw_out) is int and raw_out >= 0 else 0
                        cache_read = raw_cache if type(raw_cache) is int and raw_cache >= 0 else 0
                        if inp > 0 or out > 0 or cache_read > 0:
                            usage_payload = {
                                "usage_key": "antigravity_request",
                                "quantity_semantics": "incremental",
                                "coverage_scope": "request",
                                "model": rec.get("model") or "unknown",
                                "provider": "google",
                                "source_time": at,
                                "input_tokens": inp,
                                "cached_input_tokens": cache_read,
                                "cache_creation_tokens": 0,
                                "output_tokens": out,
                                "total_tokens": inp + cache_read + out,
                                "api_call_count": 1,
                            }
                            facts.append(make_event(
                                sid, conv_id, "usage.observed", f"step:{step_index}", "1",
                                before, at, usage_payload, device_id, source.get("environment_id"),
                            ))

                    if not backfill or policy == "full_content":
                        for tc_idx, (tool_name, relation, resolved) in enumerate(_antigravity_file_tool_events(tool_calls, cwd)):
                            if policy == "full_content" and relation != "referenced" and source.get("artifact_roots") and os.path.isfile(resolved):
                                facts.extend(_capture_artifacts(source, conv_id, [resolved], cwd, before, at, device_id))
                            root_ref, relative_path = _source_cwd_file_ref(sid, cwd, resolved)
                            native_file_id = f"ag_tool:{step_index}:{tc_idx}:{sha256([relation, resolved])}"
                            facts.append(make_event(
                                sid, conv_id, "file.observed", native_file_id, "1", before, at,
                                {
                                    "native_file_event_id": native_file_id,
                                    "native_path": resolved,
                                    "cwd": cwd,
                                    "root_ref": root_ref,
                                    "relative_path": relative_path,
                                    "relation": relation,
                                    "operation_status": "observed",
                                    "run_ref": None,
                                    "evidence_refs": [{
                                        "kind": "antigravity_tool_call",
                                        "tool": tool_name,
                                        "step_index": step_index,
                                        "source_order": before,
                                    }],
                                },
                                device_id, source.get("environment_id"),
                                {"certainty": "recorded", "rule_id": "antigravity_file_tool_v1",
                                 "reason": "Structured file tool call in Antigravity transcript"},
                            ))

                elif rec_type == "CHECKPOINT":
                    if not backfill:
                        raw_inp = rec.get("input_tokens")
                        raw_out = rec.get("output_tokens")
                        raw_cache = rec.get("cache_read_tokens")
                        inp = raw_inp if type(raw_inp) is int and raw_inp >= 0 else 0
                        out = raw_out if type(raw_out) is int and raw_out >= 0 else 0
                        cache_read = raw_cache if type(raw_cache) is int and raw_cache >= 0 else 0
                        if inp > 0 or out > 0 or cache_read > 0:
                            usage_payload = {
                                "usage_key": "antigravity_checkpoint",
                                "quantity_semantics": "incremental",
                                "coverage_scope": "request",
                                "model": rec.get("model") or "unknown",
                                "provider": "google",
                                "source_time": at,
                                "input_tokens": inp,
                                "cached_input_tokens": cache_read,
                                "cache_creation_tokens": 0,
                                "output_tokens": out,
                                "total_tokens": inp + cache_read + out,
                                "api_call_count": 1,
                            }
                            facts.append(make_event(
                                sid, conv_id, "usage.observed", f"step:{step_index}", "1",
                                before, at, usage_payload, device_id, source.get("environment_id"),
                            ))

                elif rec_type in {"SYSTEM_MESSAGE", "ERROR_MESSAGE"} and policy == "full_content":
                    content_val = rec.get("content")
                    lean_content = content_val[:4000] if isinstance(content_val, str) else None
                    compact = {
                        "type": rec_type,
                        "step_index": step_index,
                        "status": rec.get("status"),
                        "timestamp": rec.get("created_at"),
                        "source": rec.get("source"),
                        "content": lean_content,
                    }
                    native = native_payload(compact, _redact)
                    facts.append(make_event(
                        sid, conv_id, "native.observed", f"native:step:{step_index}", sha256(native),
                        before, at, native, device_id, source.get("environment_id"),
                    ))

        if (not backfill and cursor is not None and new_offset == offset
                and (not facts or (len(facts) == 1 and outbox.has_event(facts[0]["event_id"])))):
            added = 0
        else:
            added = outbox.append(
                sid, locator, new_offset, fingerprint, conv_id, facts,
                advance_cursor=not backfill, cwd=cwd,
            )
        count += added
        if backfill:
            outbox.advance_content_backfill(sid, locator, added)
    return count


def scan_nexus(source: dict, outbox: Outbox, device_id: str, *,
               backfill_scope: dict | None = None, after_locator: str | None = None,
               max_units: int | None = None, progress: dict | None = None,
               only_files: list[Path] | None = None) -> int:
    """Scan Nexus-scoped Antigravity CLI transcripts (`~/.gemini/antigravity-cli`)."""
    from .session_identity import identity

    root = Path(source["root"]).expanduser().resolve()
    if not root.is_dir():
        raise FileNotFoundError("Antigravity CLI root unavailable for Nexus")
    sid = source["id"]
    policy = source.get("content_policy", "stats_only")
    backfill = backfill_scope is not None
    summaries = _nexus_summaries(root, source)
    if only_files is not None:
        all_files = sorted(only_files, key=str)
    else:
        all_files = _nexus_transcript_files(root, summaries)
    files = [f for f in all_files if f.is_file() and (after_locator is None or str(f) > after_locator)]
    if progress is not None:
        progress["has_more"] = max_units is not None and len(files) > max_units
        progress["units"] = min(len(files), max_units) if max_units is not None else len(files)
    if max_units is not None:
        files = files[:max_units]
    count = 0
    for file in files:
        if not file.is_file():
            continue
        conv_id = file.parents[2].name
        if not conv_id:
            continue
        locator = str(file)
        if outbox.is_blocked(sid, conv_id):
            if backfill:
                outbox.advance_content_backfill(sid, locator, 0)
            continue
        st = file.stat()
        fingerprint = f"{st.st_dev}:{st.st_ino}"
        cursor = None if backfill else outbox.cursor(sid, locator)
        offset = cursor["offset"] if cursor and cursor["fingerprint"] == fingerprint and st.st_size >= cursor["offset"] else 0
        # Fast-skip already fully scanned unchanged files without re-reading disk
        if not backfill and cursor is not None and offset == st.st_size:
            continue
        summary = summaries.get(conv_id, {})
        ws_uris = summary.get("workspace_uris")
        cwd = _antigravity_cwd(ws_uris)
        session_source = _nexus_session_source(cwd, ws_uris)
        title = (summary.get("title") or "").strip() if isinstance(summary.get("title"), str) else ""
        title = title or _antigravity_annotation_title(root, conv_id) or _extract_nexus_title(file, session_source, cwd)
        raw_parent = summary.get("parent_conversation_id")
        parent_session_id = raw_parent.strip() if isinstance(raw_parent, str) and raw_parent.strip() else None

        parsed_lines: list[tuple[int, int, dict | None, bytes]] = []
        with file.open("rb") as stream:
            stream.seek(offset)
            while True:
                before = stream.tell()
                line = stream.readline()
                if not line or not line.endswith(b"\n"):
                    break
                after = stream.tell()
                try:
                    rec = json.loads(line)
                except (UnicodeError, json.JSONDecodeError):
                    parsed_lines.append((before, after, None, line))
                else:
                    parsed_lines.append((before, after, rec if isinstance(rec, dict) else {"type": "NON_OBJECT"}, line))

        last_non_running = -1
        for idx, (_, _, rec, _) in enumerate(parsed_lines):
            if rec is None or rec.get("status") != "RUNNING":
                last_non_running = idx
        to_process = parsed_lines[:last_non_running + 1] if last_non_running >= 0 else []
        new_offset = to_process[-1][1] if to_process else offset

        created_at = _antigravity_first_created_at(file)
        if created_at is None:
            for _, _, rec, _ in to_process:
                if rec:
                    created_at = iso_utc(rec.get("created_at"))
                    if created_at:
                        break

        facts: list[dict] = []
        if policy != "excluded" and (not backfill or _in_backfill_scope(backfill_scope, conv_id, cwd, created_at)):
            session_payload = {
                "title": title,
                "cwd": cwd,
                "created_at": created_at,
                "session_source": session_source,
                "parent_session_id": parent_session_id,
                "record_bytes": int(st.st_size),
                "sources": [locator],
                **identity("nexus", {
                    "session_source": session_source,
                    "parent_session_id": parent_session_id,
                    "created_at": created_at,
                }),
            }
            facts.append(make_event(
                sid, conv_id, "session.observed", "session", sha256(session_payload),
                0, created_at, session_payload, device_id, source.get("environment_id"),
            ))

        if policy != "excluded":
            for before, _, rec, raw_line in to_process:
                if rec is None:
                    facts.append(make_event(
                        sid, conv_id, "gap.observed", f"invalid:{before}", "1", before, None,
                        {"reason": "invalid_native_json", "byte_length": len(raw_line), "line_hash": sha256(list(raw_line))},
                        device_id, source.get("environment_id"),
                    ))
                    continue
                at = iso_utc(rec.get("created_at"))
                if backfill and not _in_backfill_scope(backfill_scope, conv_id, cwd, at):
                    continue
                raw_step = rec.get("step_index")
                step_index = raw_step if type(raw_step) is int and raw_step >= 0 else before
                rec_type = rec.get("type")

                if rec_type == "USER_INPUT":
                    raw_body = rec.get("content")
                    body_text = _strip_user_request(raw_body) if isinstance(raw_body, str) else ""
                    original_chars = unicode_codepoints(body_text)
                    if policy == "stats_only":
                        state, reason, body = "stats_only", "source_policy", None
                    else:
                        body, changed = _redact(body_text)
                        state, reason = ("redacted" if changed else "full"), None
                    msg_id = f"step:{step_index}"
                    msg_payload: dict[str, Any] = {
                        "native_message_id": msg_id,
                        "role": "user",
                        "input_origin": "human",
                        "content_state": state,
                        "omission_reason": reason,
                        "body": body,
                        "source_text_char_count": original_chars,
                        "finalized": True,
                    }
                    if policy == "full_content":
                        msg_payload["native"] = native_payload(rec, _redact)
                    facts.append(make_event(
                        sid, conv_id, "message.observed", msg_id, "1", before, at,
                        msg_payload, device_id, source.get("environment_id"),
                    ))

                elif rec_type == "PLANNER_RESPONSE":
                    raw_content = rec.get("content")
                    tool_calls = rec.get("tool_calls") if isinstance(rec.get("tool_calls"), list) else []
                    has_content = isinstance(raw_content, str) and raw_content != ""
                    if has_content:
                        original_chars = unicode_codepoints(raw_content)
                        if policy == "stats_only":
                            state, reason, body = "stats_only", "source_policy", None
                        else:
                            body, changed = _redact(raw_content)
                            state, reason = ("redacted" if changed else "full"), None
                        msg_id = f"step:{step_index}"
                        msg_payload = {
                            "native_message_id": msg_id,
                            "role": "assistant",
                            "input_origin": "agent",
                            "content_state": state,
                            "omission_reason": reason,
                            "body": body,
                            "source_text_char_count": original_chars,
                            "finalized": bool(not tool_calls),
                        }
                        if policy == "full_content":
                            msg_payload["native"] = native_payload(rec, _redact)
                        facts.append(make_event(
                            sid, conv_id, "message.observed", msg_id, "1", before, at,
                            msg_payload, device_id, source.get("environment_id"),
                        ))
                    elif policy == "full_content" and tool_calls:
                        compact = {
                            "type": rec_type,
                            "step_index": step_index,
                            "status": rec.get("status"),
                            "timestamp": rec.get("created_at"),
                            "model": rec.get("model"),
                            "tool_calls": [{"name": tc.get("name")} for tc in tool_calls if isinstance(tc, dict)],
                        }
                        native = native_payload(compact, _redact)
                        facts.append(make_event(
                            sid, conv_id, "native.observed", f"native:step:{step_index}", sha256(native),
                            before, at, native, device_id, source.get("environment_id"),
                        ))

                    if not backfill:
                        raw_inp = rec.get("input_tokens")
                        raw_out = rec.get("output_tokens")
                        raw_cache = rec.get("cache_read_tokens")
                        inp = raw_inp if type(raw_inp) is int and raw_inp >= 0 else 0
                        out = raw_out if type(raw_out) is int and raw_out >= 0 else 0
                        cache_read = raw_cache if type(raw_cache) is int and raw_cache >= 0 else 0
                        if inp > 0 or out > 0 or cache_read > 0:
                            usage_payload = {
                                "usage_key": "antigravity_request",
                                "quantity_semantics": "incremental",
                                "coverage_scope": "request",
                                "model": rec.get("model") or "unknown",
                                "provider": "google",
                                "source_time": at,
                                "input_tokens": inp,
                                "cached_input_tokens": cache_read,
                                "cache_creation_tokens": 0,
                                "output_tokens": out,
                                "total_tokens": inp + cache_read + out,
                                "api_call_count": 1,
                            }
                            facts.append(make_event(
                                sid, conv_id, "usage.observed", f"step:{step_index}", "1",
                                before, at, usage_payload, device_id, source.get("environment_id"),
                            ))

                    if not backfill or policy == "full_content":
                        for tc_idx, (tool_name, relation, resolved) in enumerate(_antigravity_file_tool_events(tool_calls, cwd)):
                            if policy == "full_content" and relation != "referenced" and source.get("artifact_roots") and os.path.isfile(resolved):
                                facts.extend(_capture_artifacts(source, conv_id, [resolved], cwd, before, at, device_id))
                            root_ref, relative_path = _source_cwd_file_ref(sid, cwd, resolved)
                            native_file_id = f"ag_tool:{step_index}:{tc_idx}:{sha256([relation, resolved])}"
                            facts.append(make_event(
                                sid, conv_id, "file.observed", native_file_id, "1", before, at,
                                {
                                    "native_file_event_id": native_file_id,
                                    "native_path": resolved,
                                    "cwd": cwd,
                                    "root_ref": root_ref,
                                    "relative_path": relative_path,
                                    "relation": relation,
                                    "operation_status": "observed",
                                    "run_ref": None,
                                    "evidence_refs": [{
                                        "kind": "antigravity_tool_call",
                                        "tool": tool_name,
                                        "step_index": step_index,
                                        "source_order": before,
                                    }],
                                },
                                device_id, source.get("environment_id"),
                                {"certainty": "recorded", "rule_id": "antigravity_file_tool_v1",
                                 "reason": "Structured file tool call in Antigravity CLI (Nexus) transcript"},
                            ))

                elif rec_type == "CHECKPOINT":
                    if not backfill:
                        raw_inp = rec.get("input_tokens")
                        raw_out = rec.get("output_tokens")
                        raw_cache = rec.get("cache_read_tokens")
                        inp = raw_inp if type(raw_inp) is int and raw_inp >= 0 else 0
                        out = raw_out if type(raw_out) is int and raw_out >= 0 else 0
                        cache_read = raw_cache if type(raw_cache) is int and raw_cache >= 0 else 0
                        if inp > 0 or out > 0 or cache_read > 0:
                            usage_payload = {
                                "usage_key": "antigravity_checkpoint",
                                "quantity_semantics": "incremental",
                                "coverage_scope": "request",
                                "model": rec.get("model") or "unknown",
                                "provider": "google",
                                "source_time": at,
                                "input_tokens": inp,
                                "cached_input_tokens": cache_read,
                                "cache_creation_tokens": 0,
                                "output_tokens": out,
                                "total_tokens": inp + cache_read + out,
                                "api_call_count": 1,
                            }
                            facts.append(make_event(
                                sid, conv_id, "usage.observed", f"step:{step_index}", "1",
                                before, at, usage_payload, device_id, source.get("environment_id"),
                            ))

                elif rec_type in {"SYSTEM_MESSAGE", "ERROR_MESSAGE"} and policy == "full_content":
                    content_val = rec.get("content")
                    lean_content = content_val[:4000] if isinstance(content_val, str) else None
                    compact = {
                        "type": rec_type,
                        "step_index": step_index,
                        "status": rec.get("status"),
                        "timestamp": rec.get("created_at"),
                        "source": rec.get("source"),
                        "content": lean_content,
                    }
                    native = native_payload(compact, _redact)
                    facts.append(make_event(
                        sid, conv_id, "native.observed", f"native:step:{step_index}", sha256(native),
                        before, at, native, device_id, source.get("environment_id"),
                    ))

        if (not backfill and cursor is not None and new_offset == offset
                and (not facts or (len(facts) == 1 and outbox.has_event(facts[0]["event_id"])))):
            added = 0
        else:
            added = outbox.append(
                sid, locator, new_offset, fingerprint, conv_id, facts,
                advance_cursor=not backfill, cwd=cwd,
            )
        count += added
        if backfill:
            outbox.advance_content_backfill(sid, locator, added)
    return count


def queue_capture_upgrade(config: dict, outbox: Outbox) -> int:
    """Separately checkpointed parser/policy upgrade; never erase live cursors.

    Existing owner-scoped jobs take precedence. Failed upgrades resume from their
    last completed native unit. The completed marker commits with job completion.
    """
    candidates = [s for s in config.get("sources", []) if s.get("content_policy") == "full_content"]
    if not candidates:
        return 0
    markers = [f"{CAPTURE_VERSION}:{s['id']}" for s in candidates]
    with closing(outbox.connect()) as db:
        placeholders = ",".join("?" for _ in markers)
        done = {r[0] for r in db.execute(f"SELECT key FROM meta WHERE key IN ({placeholders})", markers)}
    if all(marker in done for marker in markers):
        return 0
    queued = 0
    with outbox._write_tx() as db:
        for source in candidates:
            sid = source["id"]
            marker = f"{CAPTURE_VERSION}:{sid}"
            if db.execute("SELECT 1 FROM meta WHERE key=?", (marker,)).fetchone():
                continue
            old = db.execute("SELECT status,scope_json FROM content_backfills WHERE source_id=?", (sid,)).fetchone()
            if old and old["status"] in {"queued", "running"}:
                continue
            if old and json.loads(old["scope_json"]).get("capture_upgrade") == marker and old["status"] == "failed":
                db.execute("UPDATE content_backfills SET status='queued',error=NULL,finished_at=NULL WHERE source_id=?", (sid,))
            else:
                scope = {**_backfill_scope(None, None, None, None), "capture_upgrade": marker}
                db.execute("""INSERT INTO content_backfills(source_id,agent,requested_at,status,scope_json)
                    VALUES(?,?,?,'queued',?) ON CONFLICT(source_id) DO UPDATE SET agent=excluded.agent,
                    requested_at=excluded.requested_at,status='queued',units_total=0,units_done=0,
                    facts_queued=0,finished_at=NULL,error=NULL,last_locator=NULL,scope_json=excluded.scope_json""",
                           (sid, source["agent"], _now(), json.dumps(scope)))
            queued += 1
    return queued


def process_content_backfill(config: dict, outbox: Outbox, max_units: int = 4) -> dict:
    """Advance explicitly requested historical text recovery without moving live cursors."""
    sources = {source["id"]: source for source in config.get("sources", [])}
    queued = 0
    processed = 0
    errors = {}
    for job in outbox.pending_content_backfills():
        if processed >= max_units:
            break
        sid = job["source_id"]
        source = sources.get(sid)
        if not source or source.get("content_policy") != "full_content":
            outbox.finish_content_backfill(sid, "policy_or_source_changed")
            errors[sid] = "policy_or_source_changed"
            continue
        if source.get("agent") != job["agent"]:
            outbox.finish_content_backfill(sid, "agent_changed")
            errors[sid] = "agent_changed"
            continue
        try:
            progress = {}
            scope = json.loads(job["scope_json"])
            scanners = {"codex": scan_codex, "hermes": scan_hermes, "antigravity": scan_antigravity, "nexus": scan_nexus}
            scan = scanners.get(job["agent"])
            if scan is None:
                outbox.finish_content_backfill(sid, "unsupported_agent")
                errors[sid] = "unsupported_agent"
                continue
            queued += scan(source, outbox, config["collector_id"], backfill_scope=scope,
                           after_locator=job["last_locator"],
                           max_units=max_units - processed, progress=progress)
            processed += progress["units"]
            if not progress["has_more"]:
                outbox.finish_content_backfill(sid)
                if scope.get("capture_upgrade"):
                    outbox.mark_once(scope["capture_upgrade"])
        except (OSError, sqlite3.DatabaseError, ValueError) as exc:
            outbox.finish_content_backfill(sid, type(exc).__name__)
            errors[sid] = type(exc).__name__
    return {"queued": queued, "units_processed": processed, "errors": errors}


def backfill_antigravity_checkpoint_usage_once(source: dict, outbox: Outbox,
                                               device_id: str) -> int:
    """One-time idempotent capture of Antigravity CHECKPOINT compaction token usage.

    Never rewinds live cursors and never re-emits messages or session metadata.
    """
    sid = source["id"]
    marker = f"antigravity_checkpoint_usage_v1:{sid}"
    if outbox.has_marker(marker) or source.get("content_policy") == "excluded":
        return 0
    root = Path(source["root"]).expanduser().resolve()
    brain_dir = root / "brain"
    if not brain_dir.is_dir():
        outbox.mark_once(marker)
        return 0
    added = 0
    for file in sorted(brain_dir.glob("*/.system_generated/logs/transcript_full.jsonl"), key=str):
        if not file.is_file():
            continue
        conv_id = file.parents[2].name
        if not conv_id or outbox.is_blocked(sid, conv_id):
            continue
        facts: list[dict] = []
        with file.open("rb") as stream:
            while True:
                before = stream.tell()
                line = stream.readline()
                if not line or not line.endswith(b"\n"):
                    break
                if b"CHECKPOINT" not in line:
                    continue
                try:
                    rec = json.loads(line)
                except (UnicodeError, json.JSONDecodeError):
                    continue
                if not isinstance(rec, dict) or rec.get("type") != "CHECKPOINT" or rec.get("status") == "RUNNING":
                    continue
                raw_inp = rec.get("input_tokens")
                raw_out = rec.get("output_tokens")
                raw_cache = rec.get("cache_read_tokens")
                inp = raw_inp if type(raw_inp) is int and raw_inp >= 0 else 0
                out = raw_out if type(raw_out) is int and raw_out >= 0 else 0
                cache_read = raw_cache if type(raw_cache) is int and raw_cache >= 0 else 0
                if not (inp > 0 or out > 0 or cache_read > 0):
                    continue
                at = iso_utc(rec.get("created_at"))
                raw_step = rec.get("step_index")
                step_index = raw_step if type(raw_step) is int and raw_step >= 0 else before
                usage_payload = {
                    "usage_key": "antigravity_checkpoint",
                    "quantity_semantics": "incremental",
                    "coverage_scope": "request",
                    "model": rec.get("model") or "unknown",
                    "provider": "google",
                    "source_time": at,
                    "input_tokens": inp,
                    "cached_input_tokens": cache_read,
                    "cache_creation_tokens": 0,
                    "output_tokens": out,
                    "total_tokens": inp + cache_read + out,
                    "api_call_count": 1,
                }
                facts.append(make_event(
                    sid, conv_id, "usage.observed", f"step:{step_index}", "1",
                    before, at, usage_payload, device_id, source.get("environment_id"),
                ))
        if facts:
            added += outbox.append(sid, str(file), 0, "", conv_id, facts, advance_cursor=False)
    outbox.mark_once(marker)
    return added


def backfill_codex_cached_input_history_once(source: dict, outbox: Outbox,
                                             device_id: str) -> int:
    """Recover new counter/file fact types from old logs; never rewind live cursors.

    This is a metadata parser migration, not an opt-in text backfill. It emits
    only cached counters and paired successful patch operations; messages never
    enter the queue. An interrupted pass retries safely from the beginning.
    """
    sid = source["id"]
    marker = f"codex_metadata_history_v2:{sid}"
    if outbox.has_marker(marker) or source.get("content_policy") == "excluded":
        return 0
    added = scan_codex(source, outbox, device_id, migration_only=True)
    outbox.mark_once(marker)
    return added


def send_pending(config: dict, outbox: Outbox, *, prefer_realtime: bool = False) -> dict:
    # Deletion must not rewrite a sequence while it is being transmitted.
    with _OUTBOX_TRANSPORT_LOCK:
        return _send_pending_locked(config, outbox, prefer_realtime=prefer_realtime)


def _send_pending_locked(config: dict, outbox: Outbox, *, prefer_realtime: bool = False) -> dict:
    pending = outbox.pending(500, byte_budget=3 * 1024 * 1024,prefer_realtime=prefer_realtime)
    if not pending:
        return {"sent": 0, "pending": outbox.count_pending()}
    body = {"batch_id": str(uuid4()), "collector_id": config["collector_id"],
            "outbox_epoch": outbox.epoch(), "entries": []}
    min_unacked = outbox.min_unacked_seq()
    if min_unacked is not None:
        body["min_unacked_seq"] = min_unacked
    for row in pending:
        body["entries"].append({"seq": row["seq"], "observation": json.loads(row["observation_json"]),
                                "event": json.loads(row["event_json"])})
    with httpx.Client(base_url=config["server"], timeout=httpx.Timeout(120.0, connect=5.0), verify=config.get("verify_tls", True)) as client:
        response = client.post("/v1/ingest/batches", headers={"Authorization": "Bearer " + config["token"]}, json=body)
        response.raise_for_status()
        result = response.json()
        outbox.settle(result["receipts"], result["durable_ack_seq"])
        for receipt in result["receipts"]:
            if receipt["status"] != "quarantined_pending":
                continue
            row = next(x for x in pending if x["seq"] == receipt["seq"])
            resolved = client.post(f"/v1/ingest/quarantines/{receipt['receipt_id']}/resolve",
                                   headers={"Authorization": "Bearer " + config["token"]},
                                   json={"body_hash": json.loads(row["event_json"])["body_hash"]})
            resolved.raise_for_status()
            outbox.settle([{"seq": receipt["seq"], "status": "quarantined_resolved",
                            "receipt_id": receipt["receipt_id"]}], resolved.json()["durable_ack_seq"])
    return {"sent": len(body["entries"]), "pending": outbox.count_pending(), "server_epoch": result["server_epoch"]}


def run_cycle(config: dict, outbox: Outbox) -> dict:
    queue_capture_upgrade(config, outbox)
    added = 0
    errors = {}
    for source in config.get("sources", []):
        try:
            if source["agent"] == "codex":
                added += backfill_codex_cached_input_history_once(
                    source, outbox, config["collector_id"])
            if source["agent"] == "hermes" and config.get("_transport_in_worker"):
                added += scan_hermes(source,outbox,config["collector_id"],max_units=12)
            elif source["agent"] == "antigravity":
                added += backfill_antigravity_checkpoint_usage_once(source, outbox, config["collector_id"])
                added += scan_antigravity(source, outbox, config["collector_id"])
            elif source["agent"] == "nexus":
                added += scan_nexus(source, outbox, config["collector_id"])
            elif source["agent"] == "codex":
                added += scan_codex(source, outbox, config["collector_id"])
            else:
                added += scan_hermes(source, outbox, config["collector_id"])
        except (OSError, sqlite3.DatabaseError, ValueError) as exc:
            errors[source["id"]] = type(exc).__name__
    backfill = process_content_backfill(config, outbox, max_units=8)
    errors.update(backfill["errors"])
    added += backfill["queued"]
    sent = {"sent": 0, "pending": outbox.count_pending()}
    deadline = time.monotonic() + 25
    while not config.get('_transport_in_worker') and sent["pending"] and time.monotonic() < deadline:
        batch = send_pending(config, outbox)
        sent["sent"] += batch["sent"]
        sent["pending"] = batch["pending"]
        if "server_epoch" in batch:
            sent["server_epoch"] = batch["server_epoch"]
        if batch["sent"] == 0:
            break
    heartbeat_error: str | None = None
    try:
        with httpx.Client(base_url=config["server"], timeout=httpx.Timeout(15.0, connect=5.0), verify=config.get("verify_tls", True)) as client:
            headers = {"Authorization": "Bearer " + config["token"]}
            heartbeat = client.post("/v1/collectors/heartbeat", headers=headers,
                                    json={"last_scan": _now(), "pending_count": outbox.count_pending(),
                                          "last_error": ",".join(errors.values()) or None,
                                          "sources": {s["id"]: {"last_scan": _now(), "last_error": errors.get(s["id"])} for s in config.get("sources", [])}})
            heartbeat.raise_for_status()
            jobs_response = client.get("/v1/collectors/jobs", headers=headers)
            jobs_response.raise_for_status()
            maps = {m["root_id"]: m for m in config.get("root_maps", [])}
            for job in jobs_response.json()["items"]:
                mapping = maps.get(job["root_id"])
                if not mapping or mapping.get("map_version") != job["map_version"]:
                    result = {"status": "unmapped", "reason": "local_map_missing_or_version_mismatch", "checked_at": _now()}
                else:
                    result = check_local(Path(mapping["native_root"]), job["relative_path"], job["operation"])
                delivered = client.post(f"/v1/collectors/jobs/{job['id']}/result", headers=headers, json=result)
                delivered.raise_for_status()
            if config.get("sample_resources"):
                sampled = client.post("/v1/collectors/process-samples", headers=headers, json=sample_local())
                sampled.raise_for_status()
    except httpx.HTTPError as exc:
        if not config.get("_transport_in_worker"):
            raise
        heartbeat_error = type(exc).__name__
    result={"added": added, "errors": errors, "backfill": backfill, **sent}
    if heartbeat_error:
        result["heartbeat_error"] = heartbeat_error
    if config.get("_transport_in_worker"):
        with closing(outbox.connect()) as receipts:
            result["coverage"] = {row[0].split(':')[1]:json.loads(row[1]) for row in receipts.execute("select key,value from meta where key like 'hermes_rotation:%:coverage'")}
            ack=receipts.execute("select seq from outbox where state='acked' order by seq desc limit 1").fetchone()
            result["last_acknowledged_sequence"]=ack[0] if ack else None
    return result
