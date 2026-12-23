"""Strictly read-only bridge to Nexus (`nexus.sqlite?mode=ro`) for automation retrospection.

Correlates Nexus business entities (`projects`, `tasks`, `task_runs`, `triage_audit`,
`watches`, `source_gaps`, `outbox_events`) with Agent Workbench's archived CLI
transcripts and per-request Token projections without ever mutating either database.
"""

from __future__ import annotations

from collections import OrderedDict, defaultdict
from contextlib import closing
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3
from threading import Lock
from typing import Any

from .db import Database
from .multi_usage import _range

DEFAULT_NEXUS_DB_PATH = ""
DEFAULT_NEXUS_URL = "http://127.0.0.1:8772"

TRIGGER_MODE_LABELS: dict[str, str] = {
    "event_sentinel": "事件静默哨兵",
    "post_conversation": "对话后即时核查",
    "watch_alarm": "Muse 盯防闹钟",
    "patrol": "定时节拍巡检",
}

PATROL_CADENCE_LABELS: dict[str, str] = {
    "morning": "早间巡检",
    "evening": "晚间巡检",
    "weekly": "周日自检",
}

ACTION_LABELS: dict[str, str] = {
    "create_task": "新建任务卡",
    "nexus_create_task": "新建任务卡",
    "update_task": "更新任务卡",
    "nexus_update_task": "更新任务卡",
    "upsert_project": "同步项目卷宗",
    "nexus_upsert_project": "同步项目卷宗",
    "update_project": "更新项目卷宗",
    "create_watch": "建立 Muse 盯防",
    "nexus_create_watch": "建立 Muse 盯防",
    "update_radar": "更新雷达追踪",
    "upsert_radar": "更新雷达追踪",
    "retract_reminder": "撤回过期提醒",
    "dispatch_task": "派发 AI 执行",
}

_RETRO_CACHE: OrderedDict[tuple, dict] = OrderedDict()
_RETRO_LOCK = Lock()
_RETRO_MAX = 24


def resolve_nexus_db_path() -> Path:
    raw = os.environ.get("AWB_NEXUS_DB_PATH", DEFAULT_NEXUS_DB_PATH)
    return Path(raw).expanduser()


def _file_sig(path: Path) -> tuple[int, int, int] | None:
    try:
        st = path.stat()
        return (st.st_ino, st.st_mtime_ns, st.st_size)
    except OSError:
        return None


def _open_nexus_ro(path: Path) -> sqlite3.Connection | None:
    if not path.is_file():
        return None
    try:
        uri = f"{path.resolve().as_uri()}?mode=ro"
        conn = sqlite3.connect(uri, uri=True, timeout=4.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA query_only=ON")
        conn.execute("PRAGMA temp_store=MEMORY")
        return conn
    except sqlite3.Error:
        return None


def _ms_to_iso(ms: Any) -> str | None:
    if ms is None or isinstance(ms, bool):
        return None
    try:
        val = int(ms)
        if val <= 0:
            return None
        if val < 10_000_000_000:
            val *= 1000
        return (
            datetime.fromtimestamp(val / 1000.0, tz=timezone.utc)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )
    except (ValueError, TypeError, OverflowError, OSError):
        return None


def _iso_to_ms(iso_str: Any) -> int | None:
    if not isinstance(iso_str, str) or not iso_str.strip():
        return None
    try:
        dt = datetime.fromisoformat(iso_str.strip().replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp() * 1000)
    except (ValueError, TypeError, OverflowError):
        return None


def _safe_json_loads(raw: Any, default: Any) -> Any:
    if not isinstance(raw, str) or not raw.strip():
        return default
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, type(default)) else default
    except (ValueError, TypeError):
        return default


def _normalize_token_usage(raw_json: Any) -> dict[str, int]:
    obj = _safe_json_loads(raw_json, {})
    inp = max(0, int(obj.get("input_tokens") or 0))
    cache_read = max(0, int(obj.get("cache_read_tokens") or obj.get("cached_input_tokens") or 0))
    cache_write = max(0, int(obj.get("cache_write_tokens") or obj.get("cache_creation_tokens") or 0))
    out = max(0, int(obj.get("output_tokens") or 0))
    # Unified honest token formula matching Agent Workbench & Nexus TokenSentinel:
    # total = uncached_input + cache_read + cache_write + output
    total = inp + cache_read + cache_write + out
    return {
        "fresh_input_tokens": inp,
        "cached_input_tokens": cache_read,
        "cache_creation_tokens": cache_write,
        "output_tokens": out,
        "total_tokens": total,
    }


def _build_awb_nexus_index(awb_db: Database, device_id: str | None = None) -> dict[str, Any]:
    """Index AWB's archived `nexus` sessions so runs/audits link directly to transcripts."""
    from .session_identity import session_metadata
    from .usage_projection import ProjectionInitializing, projection

    meta = session_metadata(awb_db)
    nx_items: list[dict[str, Any]] = []
    keys: list[tuple[str, str, str]] = []
    for (dev, agent, native_id), info in meta.items():
        if agent != "nexus":
            continue
        if device_id and dev != device_id:
            continue
        keys.append((dev, agent, native_id))
        created_ms = _iso_to_ms(info.get("created_at") or info.get("first_at") or info.get("occurred_at"))
        last_ms = _iso_to_ms(info.get("last_at") or info.get("occurred_at")) or created_ms
        nx_items.append({
            "device_id": dev,
            "agent": "nexus",
            "native_id": native_id,
            "title": info.get("title") or f"nexus · {native_id[:8]}",
            "session_source": info.get("session_source") or "",
            "cwd": (info.get("cwd") or "").rstrip("/"),
            "created_ms": created_ms,
            "last_ms": last_ms,
            "created_at": info.get("created_at") or info.get("first_at"),
        })

    totals: dict[tuple[str, str, str], tuple[int | None, bool]] = {}
    if keys:
        try:
            with projection(awb_db).snapshot() as snap:
                totals = snap.session_tokens(keys)
        except ProjectionInitializing:
            totals = {}

    by_cwd: dict[str, list[dict[str, Any]]] = defaultdict(list)
    brain_runs: list[dict[str, Any]] = []
    all_sessions: list[dict[str, Any]] = []
    for item in nx_items:
        tok, partial = totals.get((item["device_id"], "nexus", item["native_id"]), (None, False))
        item["total_tokens"] = tok
        item["tokens_partial"] = partial
        all_sessions.append(item)
        if item["cwd"]:
            by_cwd[item["cwd"]].append(item)
        if item["session_source"] == "nexus_brain":
            brain_runs.append(item)

    for lst in by_cwd.values():
        lst.sort(key=lambda x: x["created_ms"] or 0)
    brain_runs.sort(key=lambda x: x["created_ms"] or 0)
    return {"by_cwd": by_cwd, "brain_runs": brain_runs, "all": all_sessions}


def _match_task_run_session(
    awb_index: dict[str, Any],
    task_folder: str,
    log_path: str,
    started_ms: int,
    finished_ms: int | None,
) -> dict[str, Any] | None:
    candidates: list[dict[str, Any]] = []
    clean_folder = (task_folder or "").rstrip("/")
    if clean_folder and clean_folder in awb_index["by_cwd"]:
        candidates.extend(awb_index["by_cwd"][clean_folder])
    if not candidates and log_path:
        # log_path is typically <task_folder>/logs/run_xxx.log
        inferred = str(Path(log_path).parent.parent).rstrip("/")
        if inferred in awb_index["by_cwd"]:
            candidates.extend(awb_index["by_cwd"][inferred])
    if not candidates:
        return None

    end_bound = (finished_ms or (started_ms + 600_000)) + 60_000
    start_bound = started_ms - 60_000
    best = None
    best_dist = None
    for cand in candidates:
        c_ms = cand.get("created_ms")
        if c_ms is None:
            continue
        if start_bound <= c_ms <= end_bound:
            dist = abs(c_ms - started_ms)
            if best_dist is None or dist < best_dist:
                best_dist = dist
                best = cand
    if best is None and len(candidates) == 1:
        best = candidates[0]
    if best is None:
        return None
    return {
        "device_id": best["device_id"],
        "agent": "nexus",
        "native_id": best["native_id"],
        "title": best["title"],
        "total_tokens": best["total_tokens"],
        "day": (best.get("created_at") or "")[:10] or None,
    }


def _match_brain_audit_session(
    awb_index: dict[str, Any],
    created_at_ms: int,
    duration_ms: int,
) -> dict[str, Any] | None:
    brain_runs = awb_index["brain_runs"]
    if not brain_runs or not created_at_ms:
        return None
    approx_start = created_at_ms - max(0, duration_ms or 0)
    window_low = approx_start - 45_000
    window_high = created_at_ms + 30_000
    best = None
    best_dist = None
    for cand in brain_runs:
        c_ms = cand.get("created_ms")
        if c_ms is None:
            continue
        if window_low <= c_ms <= window_high:
            dist = abs(c_ms - approx_start)
            if best_dist is None or dist < best_dist:
                best_dist = dist
                best = cand
    if best is None:
        return None
    return {
        "device_id": best["device_id"],
        "agent": "nexus",
        "native_id": best["native_id"],
        "title": best["title"],
        "total_tokens": best["total_tokens"],
        "day": (best.get("created_at") or "")[:10] or None,
    }


def _format_actions(raw_json: Any) -> list[dict[str, Any]]:
    items = _safe_json_loads(raw_json, [])
    out: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        act = str(item.get("action") or "action").strip()
        target_id = (
            item.get("target_id")
            or item.get("task_id")
            or item.get("project_id")
            or item.get("radar_id")
            or item.get("watch_id")
            or ""
        )
        target_title = (
            item.get("target_title")
            or item.get("title")
            or item.get("project_title")
            or ""
        )
        summary = (
            item.get("summary")
            or item.get("detail")
            or item.get("rationale")
            or ""
        )
        out.append({
            "action": act,
            "action_label": ACTION_LABELS.get(act, act),
            "target_id": str(target_id),
            "target_title": str(target_title),
            "summary": str(summary),
            "seq": item.get("seq"),
        })
    return out


def _format_skips(raw_json: Any) -> list[dict[str, Any]]:
    items = _safe_json_loads(raw_json, [])
    out: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        target = (
            item.get("target")
            or item.get("conversation_id")
            or item.get("sender")
            or item.get("channel")
            or ""
        )
        reason = item.get("reason") or item.get("rationale") or ""
        if not reason and not target:
            continue
        out.append({
            "target": str(target),
            "seq": item.get("seq"),
            "reason": str(reason),
        })
    return out


def _format_deliverables(raw_json: Any) -> list[dict[str, Any]]:
    items = _safe_json_loads(raw_json, [])
    out: list[dict[str, Any]] = []
    for item in items:
        if isinstance(item, str):
            p = item.strip()
            if p:
                out.append({
                    "filename": Path(p).name,
                    "path": p,
                    "size_bytes": Path(p).stat().st_size if os.path.isfile(p) else None,
                    "exists": os.path.isfile(p),
                })
        elif isinstance(item, dict):
            p = str(item.get("path") or "").strip()
            fname = str(item.get("filename") or item.get("name") or (Path(p).name if p else "交付文件"))
            exists = bool(p and os.path.isfile(p))
            sz = item.get("size_bytes")
            if sz is None and exists:
                try:
                    sz = Path(p).stat().st_size
                except OSError:
                    sz = None
            out.append({
                "filename": fname,
                "path": p,
                "size_bytes": int(sz) if isinstance(sz, (int, float)) else None,
                "exists": exists,
            })
    return out


def _trigger_label(mode: str, cadence: str | None) -> str:
    base = TRIGGER_MODE_LABELS.get(mode, mode or "自动唤醒")
    if mode == "patrol" and cadence:
        sub = PATROL_CADENCE_LABELS.get(cadence, cadence)
        return f"{base} · {sub}"
    return base


def nexus_retrospect(
    awb_db: Database,
    day: str,
    through: str,
    tz: str = "Asia/Hong_Kong",
    *,
    device_id: str | None = None,
) -> dict[str, Any]:
    """Read-only business-level retrospection over Nexus automated runs, brain patrols, and projects."""
    from .query_model import catalog_watermark

    _, _, start_dt, end_dt, _ = _range(day, through, tz)
    start_ms = int(start_dt.timestamp() * 1000)
    end_ms = int(end_dt.timestamp() * 1000)

    nx_path = resolve_nexus_db_path()
    sig = _file_sig(nx_path)
    wm = catalog_watermark(awb_db)
    cache_key = (str(awb_db.path.resolve()), str(nx_path), sig, wm, day, through, tz, device_id)

    with _RETRO_LOCK:
        cached = _RETRO_CACHE.get(cache_key)
        if cached is not None:
            _RETRO_CACHE.move_to_end(cache_key)
            return cached

    if sig is None:
        empty_res = {
            "available": False,
            "nexus_url": DEFAULT_NEXUS_URL,
            "range": {"start": day, "end": through, "tz": tz},
            "summary": {
                "task_runs_total": 0,
                "task_runs_succeeded": 0,
                "task_runs_failed": 0,
                "task_runs_cancelled": 0,
                "task_duration_ms": 0,
                "task_tokens": 0,
                "deliverables_count": 0,
                "brain_runs_total": 0,
                "brain_runs_ok": 0,
                "brain_runs_error": 0,
                "brain_with_actions": 0,
                "brain_actions_count": 0,
                "brain_skipped_count": 0,
                "brain_duration_ms": 0,
                "brain_tokens": 0,
                "active_projects_count": 0,
                "watches_active": 0,
                "watches_triggered_in_range": 0,
                "source_gaps_in_range": 0,
                "dlq_count": 0,
                "by_trigger_mode": {},
                "by_harness": {},
            },
            "task_runs": [],
            "project_groups": [],
            "triage_audits": [],
            "watches": [],
            "source_gaps": [],
            "timeline": [],
        }
        return empty_res

    conn = _open_nexus_ro(nx_path)
    if conn is None:
        return {
            "available": False,
            "nexus_url": DEFAULT_NEXUS_URL,
            "range": {"start": day, "end": through, "tz": tz},
            "error": "无法以只读模式打开 Nexus 数据库",
            "summary": {},
            "task_runs": [],
            "project_groups": [],
            "triage_audits": [],
            "watches": [],
            "source_gaps": [],
            "timeline": [],
        }

    with closing(conn):
        tables = {
            r[0]
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        awb_index = _build_awb_nexus_index(awb_db, device_id=device_id)

        projects_by_id: dict[str, dict[str, Any]] = {}
        if "projects" in tables:
            for r in conn.execute(
                "SELECT project_id, slug, title, summary_md, status, priority, folder_path, channels_json, updated_ms FROM projects"
            ):
                projects_by_id[r["project_id"]] = {
                    "project_id": r["project_id"],
                    "slug": r["slug"],
                    "title": r["title"] or r["slug"] or r["project_id"],
                    "summary": (r["summary_md"] or "")[:240],
                    "status": r["status"],
                    "priority": r["priority"],
                    "folder_path": r["folder_path"] or "",
                    "channels": _safe_json_loads(r["channels_json"], []),
                    "updated_at": _ms_to_iso(r["updated_ms"]),
                }

        tasks_by_id: dict[str, dict[str, Any]] = {}
        if "tasks" in tables:
            cols = {str(c[1]) for c in conn.execute("PRAGMA table_info(tasks)").fetchall()}
            role_expr = "task_role" if "task_role" in cols else "'standalone' AS task_role"
            stage_expr = "stage_label" if "stage_label" in cols else "'' AS stage_label"
            sched_expr = "schedule_type" if "schedule_type" in cols else "'unscheduled' AS schedule_type"
            for r in conn.execute(
                f"""SELECT task_id, project_id, parent_task_id, title, summary_md, status,
                           close_reason, owner_kind, harness_id, priority, folder_path,
                           deliverables_json, result_summary_md, source_channel,
                           {role_expr}, {stage_expr}, {sched_expr}, created_ms, updated_ms
                    FROM tasks"""
            ):
                tasks_by_id[r["task_id"]] = {
                    "task_id": r["task_id"],
                    "project_id": r["project_id"],
                    "parent_task_id": r["parent_task_id"],
                    "title": r["title"],
                    "summary": (r["summary_md"] or "")[:260],
                    "status": r["status"],
                    "close_reason": r["close_reason"],
                    "owner_kind": r["owner_kind"],
                    "harness_id": r["harness_id"],
                    "priority": r["priority"],
                    "folder_path": r["folder_path"] or "",
                    "deliverables": _format_deliverables(r["deliverables_json"]),
                    "result_summary": (r["result_summary_md"] or "")[:400],
                    "source_channel": r["source_channel"] or "",
                    "task_role": r["task_role"] or "standalone",
                    "stage_label": r["stage_label"] or "",
                    "schedule_type": r["schedule_type"] or "unscheduled",
                    "created_ms": r["created_ms"],
                    "updated_ms": r["updated_ms"],
                    "created_at": _ms_to_iso(r["created_ms"]),
                    "updated_at": _ms_to_iso(r["updated_ms"]),
                }

        # 1. Task Runs in [start_ms, end_ms)
        task_runs: list[dict[str, Any]] = []
        by_harness: dict[str, int] = defaultdict(int)
        task_runs_succeeded = 0
        task_runs_failed = 0
        task_runs_cancelled = 0
        task_duration_ms = 0
        task_tokens_sum = 0
        deliverable_paths_seen: set[str] = set()

        if "task_runs" in tables:
            rows = conn.execute(
                """SELECT run_id, task_id, project_id, harness_id, status, command_preview,
                          log_path, output_summary, deliverables_json, retry_count,
                          token_usage_json, duration_ms, error, started_ms, finished_ms
                   FROM task_runs
                   WHERE started_ms < ? AND COALESCE(finished_ms, started_ms) >= ?
                   ORDER BY started_ms DESC""",
                (end_ms, start_ms),
            ).fetchall()
            for r in rows:
                t_info = tasks_by_id.get(r["task_id"], {})
                proj_id = r["project_id"] or t_info.get("project_id") or ""
                p_info = projects_by_id.get(proj_id, {})
                tok = _normalize_token_usage(r["token_usage_json"])
                dels = _format_deliverables(r["deliverables_json"])
                if not dels and t_info.get("deliverables"):
                    dels = t_info["deliverables"]
                for d in dels:
                    deliverable_paths_seen.add(d["path"] or d["filename"])

                dur = max(0, int(r["duration_ms"] or (
                    (int(r["finished_ms"]) - int(r["started_ms"]))
                    if r["finished_ms"] and r["started_ms"] and r["finished_ms"] > r["started_ms"]
                    else 0
                )))
                status = (r["status"] or "unknown").lower()
                if status in {"succeeded", "completed", "ok"}:
                    task_runs_succeeded += 1
                elif status in {"cancelled", "canceled", "aborted"}:
                    task_runs_cancelled += 1
                elif status != "running":
                    task_runs_failed += 1

                harness = r["harness_id"] or t_info.get("harness_id") or "antigravity"
                by_harness[harness] += 1
                task_duration_ms += dur

                awb_sess = _match_task_run_session(
                    awb_index,
                    t_info.get("folder_path", ""),
                    r["log_path"] or "",
                    int(r["started_ms"] or 0),
                    int(r["finished_ms"]) if r["finished_ms"] else None,
                )
                effective_tokens = (
                    awb_sess["total_tokens"]
                    if (tok["total_tokens"] == 0 and awb_sess and awb_sess.get("total_tokens"))
                    else tok["total_tokens"]
                )
                task_tokens_sum += effective_tokens or 0

                parent_id = t_info.get("parent_task_id")
                parent_title = tasks_by_id.get(parent_id, {}).get("title") if parent_id else None

                run_obj = {
                    "run_id": r["run_id"],
                    "task_id": r["task_id"],
                    "task_title": t_info.get("title") or r["task_id"],
                    "task_status": t_info.get("status") or status,
                    "task_role": t_info.get("task_role") or "standalone",
                    "parent_task_id": parent_id,
                    "parent_task_title": parent_title,
                    "project_id": proj_id,
                    "project_title": p_info.get("title") or "未归类项目",
                    "harness_id": harness,
                    "status": status,
                    "retry_count": int(r["retry_count"] or 0),
                    "duration_ms": dur,
                    "tokens": {**tok, "total_tokens": effective_tokens or 0},
                    "output_summary": (r["output_summary"] or t_info.get("result_summary") or "")[:600],
                    "error": (r["error"] or "")[:500],
                    "deliverables": dels,
                    "folder_path": t_info.get("folder_path") or p_info.get("folder_path") or "",
                    "started_ms": int(r["started_ms"] or 0),
                    "started_at": _ms_to_iso(r["started_ms"]),
                    "finished_at": _ms_to_iso(r["finished_ms"]),
                    "awb_session": awb_sess,
                }
                task_runs.append(run_obj)

        # 2. Group Tasks & Runs by Project Dossier for Project Retrospection View
        runs_by_task: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for run_obj in task_runs:
            runs_by_task[run_obj["task_id"]].append(run_obj)

        active_project_map: dict[str, dict[str, Any]] = {}
        for tid, t_info in tasks_by_id.items():
            t_runs = runs_by_task.get(tid, [])
            t_updated = int(t_info.get("updated_ms") or 0)
            in_window = bool(t_runs) or (start_ms <= t_updated < end_ms and t_info.get("owner_kind") == "ai")
            if not in_window:
                continue
            pid = t_info.get("project_id") or "prj_unassigned"
            p_info = projects_by_id.get(pid, {
                "project_id": pid,
                "title": "独立与收件箱任务",
                "summary": "",
                "status": "active",
                "folder_path": "",
            })
            grp = active_project_map.setdefault(pid, {
                "project_id": pid,
                "project_title": p_info.get("title") or pid,
                "project_summary": p_info.get("summary") or "",
                "project_status": p_info.get("status") or "active",
                "folder_path": p_info.get("folder_path") or "",
                "total_runs": 0,
                "succeeded_runs": 0,
                "failed_runs": 0,
                "total_tokens": 0,
                "total_duration_ms": 0,
                "deliverables_count": 0,
                "last_activity_ms": 0,
                "tasks": [],
            })
            t_tok = sum(x["tokens"]["total_tokens"] for x in t_runs)
            t_dur = sum(x["duration_ms"] for x in t_runs)
            t_dels = t_runs[0]["deliverables"] if t_runs and t_runs[0]["deliverables"] else t_info.get("deliverables", [])
            last_ms = max([t_updated] + [x["started_ms"] for x in t_runs])
            grp["total_runs"] += len(t_runs)
            grp["succeeded_runs"] += sum(1 for x in t_runs if x["status"] in {"succeeded", "completed", "ok"})
            grp["failed_runs"] += sum(1 for x in t_runs if x["status"] not in {"succeeded", "completed", "ok", "cancelled", "running"})
            grp["total_tokens"] += t_tok
            grp["total_duration_ms"] += t_dur
            grp["deliverables_count"] += len(t_dels)
            grp["last_activity_ms"] = max(grp["last_activity_ms"], last_ms)
            grp["tasks"].append({
                "task_id": tid,
                "parent_task_id": t_info.get("parent_task_id"),
                "title": t_info.get("title"),
                "status": t_info.get("status"),
                "task_role": t_info.get("task_role"),
                "stage_label": t_info.get("stage_label"),
                "harness_id": t_info.get("harness_id"),
                "priority": t_info.get("priority"),
                "summary": t_info.get("summary"),
                "result_summary": t_info.get("result_summary"),
                "folder_path": t_info.get("folder_path"),
                "updated_at": t_info.get("updated_at"),
                "last_activity_ms": last_ms,
                "total_tokens": t_tok,
                "total_duration_ms": t_dur,
                "deliverables": t_dels,
                "runs": sorted(t_runs, key=lambda x: x["started_ms"], reverse=True),
            })

        project_groups = sorted(
            active_project_map.values(),
            key=lambda g: (g["total_runs"] > 0, g["last_activity_ms"]),
            reverse=True,
        )
        for grp in project_groups:
            grp["tasks"].sort(key=lambda t: (len(t["runs"]) > 0, t["last_activity_ms"]), reverse=True)
            grp["last_activity_at"] = _ms_to_iso(grp["last_activity_ms"])

        # 3. Proactive Brain Triage & Patrol Audits in [start_ms, end_ms)
        triage_audits: list[dict[str, Any]] = []
        by_trigger_mode: dict[str, dict[str, int]] = {}
        brain_runs_total = 0
        brain_runs_ok = 0
        brain_runs_error = 0
        brain_with_actions = 0
        brain_actions_count = 0
        brain_skipped_count = 0
        brain_duration_ms = 0
        brain_tokens_sum = 0

        if "triage_audit" in tables:
            audit_rows = conn.execute(
                """SELECT id, trigger_mode, patrol_cadence, from_seq, to_seq, brain_model,
                          duration_ms, token_usage_json, actions_taken_json,
                          skipped_items_json, error_text, status, created_at_ms
                   FROM triage_audit
                   WHERE created_at_ms >= ? AND created_at_ms < ?
                   ORDER BY created_at_ms DESC""",
                (start_ms, end_ms),
            ).fetchall()
            for idx, r in enumerate(audit_rows):
                brain_runs_total += 1
                mode = r["trigger_mode"] or "unknown"
                cadence = r["patrol_cadence"]
                st = (r["status"] or "ok").lower()
                is_ok = st in {"ok", "completed", "succeeded"}
                if is_ok:
                    brain_runs_ok += 1
                else:
                    brain_runs_error += 1

                dur = max(0, int(r["duration_ms"] or 0))
                brain_duration_ms += dur
                tok = _normalize_token_usage(r["token_usage_json"])
                actions = _format_actions(r["actions_taken_json"])
                skips = _format_skips(r["skipped_items_json"])
                if actions:
                    brain_with_actions += 1
                brain_actions_count += len(actions)
                brain_skipped_count += len(skips)

                bucket = by_trigger_mode.setdefault(mode, {
                    "label": TRIGGER_MODE_LABELS.get(mode, mode),
                    "count": 0,
                    "with_actions": 0,
                    "errors": 0,
                    "tokens": 0,
                    "duration_ms": 0,
                })
                bucket["count"] += 1
                if actions:
                    bucket["with_actions"] += 1
                if not is_ok:
                    bucket["errors"] += 1
                bucket["duration_ms"] += dur

                awb_sess = _match_brain_audit_session(
                    awb_index, int(r["created_at_ms"] or 0), dur
                )
                eff_tok = (
                    awb_sess["total_tokens"]
                    if (tok["total_tokens"] == 0 and awb_sess and awb_sess.get("total_tokens"))
                    else tok["total_tokens"]
                )
                brain_tokens_sum += eff_tok or 0
                bucket["tokens"] += eff_tok or 0

                # Always retain all actionable/error audits and up to 160 recent silent audits
                if actions or not is_ok or mode == "patrol" or len(triage_audits) < 180:
                    triage_audits.append({
                        "id": r["id"],
                        "trigger_mode": mode,
                        "trigger_label": _trigger_label(mode, cadence),
                        "patrol_cadence": cadence,
                        "from_seq": r["from_seq"],
                        "to_seq": r["to_seq"],
                        "brain_model": r["brain_model"] or "antigravity",
                        "duration_ms": dur,
                        "status": "ok" if is_ok else "error",
                        "error_text": (r["error_text"] or "")[:400],
                        "tokens": {**tok, "total_tokens": eff_tok or 0},
                        "actions_taken": actions,
                        "actions_count": len(actions),
                        "skipped_items": skips[:12],
                        "skipped_count": len(skips),
                        "created_ms": int(r["created_at_ms"] or 0),
                        "created_at": _ms_to_iso(r["created_at_ms"]),
                        "awb_session": awb_sess,
                    })

        # 4. Watches, Source Gaps & Outbox DLQ health
        watches_active = 0
        watches_triggered_in_range = 0
        watches_list: list[dict[str, Any]] = []
        if "watches" in tables:
            watches_active = conn.execute(
                "SELECT COUNT(*) FROM watches WHERE status='active'"
            ).fetchone()[0]
            for r in conn.execute(
                """SELECT id, project_id, task_id, watch_type, on_trigger_hint, status,
                          triggered_seq, close_reason, created_at_ms, updated_at_ms
                   FROM watches
                   WHERE (updated_at_ms >= ? AND updated_at_ms < ?) OR status='active'
                   ORDER BY updated_at_ms DESC LIMIT 40""",
                (start_ms, end_ms),
            ):
                if r["status"] == "triggered" and start_ms <= int(r["updated_at_ms"] or 0) < end_ms:
                    watches_triggered_in_range += 1
                p_title = projects_by_id.get(r["project_id"] or "", {}).get("title")
                t_title = tasks_by_id.get(r["task_id"] or "", {}).get("title")
                watches_list.append({
                    "id": r["id"],
                    "project_id": r["project_id"],
                    "project_title": p_title,
                    "task_id": r["task_id"],
                    "task_title": t_title,
                    "watch_type": r["watch_type"],
                    "hint": (r["on_trigger_hint"] or "")[:200],
                    "status": r["status"],
                    "triggered_seq": r["triggered_seq"],
                    "updated_ms": int(r["updated_at_ms"] or 0),
                    "updated_at": _ms_to_iso(r["updated_at_ms"]),
                })

        source_gaps_list: list[dict[str, Any]] = []
        if "source_gaps" in tables:
            for r in conn.execute(
                """SELECT id, connector_id, gap_type, start_ts_ms, end_ts_ms, reason, created_at_ms
                   FROM source_gaps
                   WHERE end_ts_ms >= ? AND start_ts_ms < ?
                   ORDER BY start_ts_ms DESC LIMIT 30""",
                (start_ms, end_ms),
            ):
                source_gaps_list.append({
                    "id": r["id"],
                    "connector_id": r["connector_id"],
                    "gap_type": r["gap_type"],
                    "reason": (r["reason"] or "")[:240],
                    "start_at": _ms_to_iso(r["start_ts_ms"]),
                    "end_at": _ms_to_iso(r["end_ts_ms"]),
                    "created_ms": int(r["start_ts_ms"] or r["created_at_ms"] or 0),
                })

        dlq_count = 0
        if "outbox_events" in tables:
            cols = {str(c[1]) for c in conn.execute("PRAGMA table_info(outbox_events)").fetchall()}
            if "status" in cols:
                dlq_count = conn.execute(
                    "SELECT COUNT(*) FROM outbox_events WHERE status='dead_letter'"
                ).fetchone()[0]

        # 5. Unified Chronological Automation Timeline
        timeline: list[dict[str, Any]] = []
        for tr in task_runs:
            timeline.append({
                "kind": "task_run",
                "id": tr["run_id"],
                "ts_ms": tr["started_ms"],
                "occurred_at": tr["started_at"],
                "status": tr["status"],
                "badge": f"任务执行 · {tr['harness_id']}",
                "title": tr["task_title"],
                "subtitle": tr["project_title"],
                "summary": tr["error"] if tr["error"] else tr["output_summary"],
                "duration_ms": tr["duration_ms"],
                "total_tokens": tr["tokens"]["total_tokens"],
                "deliverables_count": len(tr["deliverables"]),
                "awb_session": tr["awb_session"],
                "ref_id": tr["run_id"],
            })
        for au in triage_audits:
            is_notable = au["actions_count"] > 0 or au["status"] != "ok" or au["trigger_mode"] == "patrol"
            first_act = au["actions_taken"][0]["summary"] if au["actions_taken"] else ""
            first_skip = au["skipped_items"][0]["reason"] if au["skipped_items"] else ""
            timeline.append({
                "kind": "brain_audit",
                "id": au["id"],
                "ts_ms": au["created_ms"],
                "occurred_at": au["created_at"],
                "status": au["status"],
                "silent": not is_notable,
                "trigger_mode": au["trigger_mode"],
                "badge": au["trigger_label"],
                "title": (
                    f"执行 {au['actions_count']} 项动作（跳过 {au['skipped_count']} 条噪音）"
                    if au["actions_count"] > 0
                    else f"异常：{au['error_text'][:60]}"
                    if au["status"] != "ok"
                    else f"静默巡检通过（过滤 {au['skipped_count']} 条无动作消息）"
                ),
                "subtitle": f"模型 {au['brain_model']} · seq {au['from_seq'] or '—'}→{au['to_seq'] or '—'}",
                "summary": au["error_text"] or first_act or first_skip,
                "duration_ms": au["duration_ms"],
                "total_tokens": au["tokens"]["total_tokens"],
                "actions_count": au["actions_count"],
                "skipped_count": au["skipped_count"],
                "awb_session": au["awb_session"],
                "ref_id": au["id"],
            })
        for gap in source_gaps_list:
            timeline.append({
                "kind": "source_gap",
                "id": gap["id"],
                "ts_ms": gap["created_ms"],
                "occurred_at": gap["start_at"],
                "status": "warn",
                "badge": f"数据源缺口 · {gap['connector_id']}",
                "title": f"{gap['connector_id']} 离线或缺口（{gap['gap_type']}）",
                "subtitle": f"{gap['start_at'] or ''} — {gap['end_at'] or ''}",
                "summary": gap["reason"],
                "duration_ms": 0,
                "total_tokens": 0,
                "ref_id": gap["id"],
            })

        timeline.sort(key=lambda x: x["ts_ms"], reverse=True)

        result = {
            "available": True,
            "nexus_url": DEFAULT_NEXUS_URL,
            "range": {"start": day, "end": through, "tz": tz},
            "summary": {
                "task_runs_total": len(task_runs),
                "task_runs_succeeded": task_runs_succeeded,
                "task_runs_failed": task_runs_failed,
                "task_runs_cancelled": task_runs_cancelled,
                "task_duration_ms": task_duration_ms,
                "task_tokens": task_tokens_sum,
                "deliverables_count": len(deliverable_paths_seen),
                "brain_runs_total": brain_runs_total,
                "brain_runs_ok": brain_runs_ok,
                "brain_runs_error": brain_runs_error,
                "brain_with_actions": brain_with_actions,
                "brain_actions_count": brain_actions_count,
                "brain_skipped_count": brain_skipped_count,
                "brain_duration_ms": brain_duration_ms,
                "brain_tokens": brain_tokens_sum,
                "active_projects_count": len(project_groups),
                "watches_active": watches_active,
                "watches_triggered_in_range": watches_triggered_in_range,
                "source_gaps_in_range": len(source_gaps_list),
                "dlq_count": dlq_count,
                "by_trigger_mode": by_trigger_mode,
                "by_harness": dict(by_harness),
            },
            "task_runs": task_runs,
            "project_groups": project_groups,
            "triage_audits": triage_audits,
            "watches": watches_list,
            "source_gaps": source_gaps_list,
            "timeline": timeline[:240],
        }

        with _RETRO_LOCK:
            _RETRO_CACHE[cache_key] = result
            _RETRO_CACHE.move_to_end(cache_key)
            while len(_RETRO_CACHE) > _RETRO_MAX:
                _RETRO_CACHE.popitem(last=False)
        return result


def nexus_search(awb_db: Database, query: str, *, limit: int = 12) -> list[dict[str, Any]]:
    """Fast read-only search across Nexus tasks, projects, deliverables, and brain audits for Cmd+K."""
    needle = (query or "").strip()
    if not needle:
        return []
    conn = _open_nexus_ro(resolve_nexus_db_path())
    if conn is None:
        return []

    like_pat = f"%{needle}%"
    results: list[dict[str, Any]] = []
    with closing(conn):
        tables = {
            r[0]
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        awb_index = _build_awb_nexus_index(awb_db)
        projects_by_id: dict[str, str] = {}
        if "projects" in tables:
            for r in conn.execute("SELECT project_id, title FROM projects"):
                projects_by_id[r["project_id"]] = r["title"] or r["project_id"]

        if "tasks" in tables:
            for r in conn.execute(
                """SELECT task_id, project_id, title, summary_md, status, harness_id,
                          folder_path, updated_ms
                   FROM tasks
                   WHERE title LIKE ? OR summary_md LIKE ? OR result_summary_md LIKE ? OR deliverables_json LIKE ?
                   ORDER BY updated_ms DESC LIMIT ?""",
                (like_pat, like_pat, like_pat, like_pat, limit),
            ):
                awb_sess = None
                folder = (r["folder_path"] or "").rstrip("/")
                if folder and folder in awb_index["by_cwd"]:
                    last_cand = awb_index["by_cwd"][folder][-1]
                    awb_sess = {
                        "device_id": last_cand["device_id"],
                        "agent": "nexus",
                        "native_id": last_cand["native_id"],
                    }
                results.append({
                    "kind": "nexus_task",
                    "id": r["task_id"],
                    "title": r["title"],
                    "subtitle": f"{projects_by_id.get(r['project_id'], 'Nexus 项目')} · {r['status']}",
                    "excerpt": (r["summary_md"] or "")[:140],
                    "occurred_at": _ms_to_iso(r["updated_ms"]),
                    "day": (_ms_to_iso(r["updated_ms"]) or "")[:10] or None,
                    "awb_session": awb_sess,
                })

        if len(results) < limit and "triage_audit" in tables:
            rem = limit - len(results)
            for r in conn.execute(
                """SELECT id, trigger_mode, patrol_cadence, brain_model, status,
                          actions_taken_json, skipped_items_json, error_text, duration_ms, created_at_ms
                   FROM triage_audit
                   WHERE actions_taken_json LIKE ? OR skipped_items_json LIKE ? OR error_text LIKE ?
                   ORDER BY created_at_ms DESC LIMIT ?""",
                (like_pat, like_pat, like_pat, rem),
            ):
                acts = _format_actions(r["actions_taken_json"])
                skips = _format_skips(r["skipped_items_json"])
                excerpt = (
                    acts[0]["summary"]
                    if acts
                    else skips[0]["reason"]
                    if skips
                    else (r["error_text"] or "")
                )[:140]
                awb_sess = _match_brain_audit_session(
                    awb_index, int(r["created_at_ms"] or 0), int(r["duration_ms"] or 0)
                )
                results.append({
                    "kind": "nexus_audit",
                    "id": r["id"],
                    "title": _trigger_label(r["trigger_mode"] or "", r["patrol_cadence"]),
                    "subtitle": f"Nexus 主动大脑 · {r['brain_model'] or 'antigravity'}",
                    "excerpt": excerpt,
                    "occurred_at": _ms_to_iso(r["created_at_ms"]),
                    "day": (_ms_to_iso(r["created_at_ms"]) or "")[:10] or None,
                    "awb_session": awb_sess,
                })
    return results[:limit]
