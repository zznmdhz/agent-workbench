"""Fast read-only UX projections for Agent Workbench:
- Period-over-period KPI pulse deltas & cross-platform recent conversations
- Parent <-> Subagent tree index
- Direct single-session summary lookup (eliminating jump-to-session pagination blindspots)
- Full-conversation Turn Outline (minimap) & per-turn execution capsules
- Global Cmd+K (<60ms) instant search across all historical conversations, Nexus tasks, files & models
"""

from __future__ import annotations

from collections import OrderedDict, defaultdict
from datetime import date, datetime, timedelta, timezone
import json
from pathlib import Path
import re
import sqlite3
from threading import Lock
from typing import Any

from . import archive, archive_views
from .activity import _boilerplate, _dt, _estimated, _key_messages
from .db import Database
from .multi_usage import _range

_SUBAGENT_INDEX_CACHE: OrderedDict[str, tuple[tuple, dict]] = OrderedDict()
_SUBAGENT_LOCK = Lock()

_PULSE_CACHE: OrderedDict[tuple, dict] = OrderedDict()
_PULSE_LOCK = Lock()
_PULSE_MAX = 32

_USER_REQ_TAG_RE = re.compile(r"</?USER_REQUEST>", re.I)


def _clean_preview(text: str, max_len: int = 100) -> str:
    if not text:
        return ""
    cleaned = _USER_REQ_TAG_RE.sub(" ", text)
    compact = " ".join(cleaned.split())
    return compact[:max_len]


def _pct_delta(curr: float | int | None, prev: float | int | None) -> float | None:
    if curr is None or prev is None:
        return None
    if prev <= 0:
        return None
    return round(((curr - prev) / prev) * 100.0, 1)


def subagent_tree_index(db: Database) -> dict[str, Any]:
    """Return cached parent->children and child->parent lookup maps over session_metadata."""
    from .query_model import catalog_watermark
    from .session_identity import session_metadata

    db_key = str(db.path.resolve())
    wm = catalog_watermark(db)
    with _SUBAGENT_LOCK:
        cached = _SUBAGENT_INDEX_CACHE.get(db_key)
        if cached is not None and cached[0] == wm:
            _SUBAGENT_INDEX_CACHE.move_to_end(db_key)
            return cached[1]

    meta = session_metadata(db)
    children_by_parent: dict[tuple[str, str, str], list[dict[str, Any]]] = defaultdict(list)
    by_native_only: dict[tuple[str, str], tuple[str, str, str]] = {}
    for (dev, agent, native_id), info in meta.items():
        by_native_only.setdefault((agent, native_id), (dev, agent, native_id))

    for (dev, agent, native_id), info in meta.items():
        parent_id = info.get("parent_session_id")
        if not parent_id or not isinstance(parent_id, str):
            continue
        parent_key = (dev, agent, parent_id)
        if parent_key not in meta and (agent, parent_id) in by_native_only:
            parent_key = by_native_only[(agent, parent_id)]
        children_by_parent[parent_key].append({
            "device_id": dev,
            "agent": agent,
            "native_id": native_id,
            "title": info.get("title") or f"{agent} · 子代理 {native_id[:8]}",
            "session_kind": info.get("session_kind") or "internal",
            "session_source": info.get("session_source") or "subagent",
            "created_at": info.get("created_at") or info.get("first_at") or info.get("occurred_at"),
            "last_at": info.get("last_at") or info.get("occurred_at") or info.get("created_at"),
        })

    for lst in children_by_parent.values():
        lst.sort(key=lambda x: x.get("created_at") or x.get("last_at") or "")

    idx = {"children_by_parent": dict(children_by_parent), "meta": meta}
    with _SUBAGENT_LOCK:
        _SUBAGENT_INDEX_CACHE[db_key] = (wm, idx)
        _SUBAGENT_INDEX_CACHE.move_to_end(db_key)
        while len(_SUBAGENT_INDEX_CACHE) > 8:
            _SUBAGENT_INDEX_CACHE.popitem(last=False)
    return idx


def attach_subagent_metadata(
    db: Database,
    rows: list[dict[str, Any]],
    totals_lookup: dict[tuple[str, str, str], tuple[int | None, bool]] | None = None,
) -> None:
    """Enrich session rows in-place with parent_session_id and child subagent summary."""
    if not rows:
        return
    from .usage_projection import ProjectionInitializing, projection

    tree = subagent_tree_index(db)
    children_map = tree["children_by_parent"]
    meta = tree["meta"]

    all_child_keys: list[tuple[str, str, str]] = []
    for row in rows:
        pkey = (row["device_id"], row["agent"], row["native_id"])
        for ch in children_map.get(pkey, ()):
            all_child_keys.append((ch["device_id"], ch["agent"], ch["native_id"]))

    child_totals: dict[tuple[str, str, str], tuple[int | None, bool]] = {}
    if all_child_keys:
        if totals_lookup is not None and all(k in totals_lookup for k in all_child_keys):
            child_totals = totals_lookup
        else:
            try:
                with projection(db).snapshot() as snap:
                    child_totals = snap.session_tokens(all_child_keys)
            except ProjectionInitializing:
                child_totals = {}

    for row in rows:
        pkey = (row["device_id"], row["agent"], row["native_id"])
        info = meta.get(pkey, {})
        parent_id = info.get("parent_session_id")
        row["parent_session_id"] = parent_id
        if parent_id:
            parent_info = meta.get((row["device_id"], row["agent"], parent_id), {})
            row["parent_title"] = parent_info.get("title") or None
        children = children_map.get(pkey, [])
        row["subagent_count"] = len(children)
        if children:
            tok_sum = 0
            has_tok = False
            enriched_children = []
            for ch in children[:24]:
                ckey = (ch["device_id"], ch["agent"], ch["native_id"])
                ctok, cpart = child_totals.get(ckey, (None, False))
                if ctok is not None:
                    tok_sum += ctok
                    has_tok = True
                enriched_children.append({
                    **ch,
                    "session_total_tokens": ctok,
                    "session_tokens_partial": cpart,
                })
            row["subagent_total_tokens"] = tok_sum if has_tok else None
            row["subagents"] = enriched_children
        else:
            row["subagent_total_tokens"] = None
            row["subagents"] = []


def _fast_recent_conversations(
    db: Database,
    day: str,
    through: str,
    tz: str,
    *,
    agent: str | None = None,
    device_id: str | None = None,
    limit: int = 10,
) -> list[dict[str, Any]]:
    """Return recent top-level conversations in [day, through] without blocking on 202 catalog builds."""
    try:
        res = archive_views.browser(
            db,
            day,
            through,
            tz,
            agent=agent if agent != "nexus" else None,
            device_id=device_id,
            sort="recent",
            limit=limit,
            offset=0,
            session_scope="conversation",
            exclude_antigravity_subagents=True,
            exclude_nexus=True,
        )
        if "sessions" in res:
            return res["sessions"][:limit]
    except Exception:
        pass

    # Fallback when session_catalog is warming up (HTTP 202 state): read compact metadata directly
    _, _, start_dt, end_dt, _ = _range(day, through, tz)
    start_iso = start_dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    end_iso = end_dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    tree = subagent_tree_index(db)
    meta = tree["meta"]
    candidates: list[dict[str, Any]] = []
    for (dev, ag, nid), info in meta.items():
        if ag == "nexus":
            continue
        if agent and ag != agent:
            continue
        if device_id and dev != device_id:
            continue
        if info.get("session_kind") == "internal":
            continue
        last_at = info.get("last_at") or info.get("occurred_at") or info.get("created_at") or ""
        first_at = info.get("first_at") or info.get("created_at") or last_at
        if not last_at or last_at < start_iso or first_at >= end_iso:
            continue
        candidates.append({
            "device_id": dev,
            "agent": ag,
            "native_id": nid,
            "title": info.get("title") or f"{ag} · {nid[:8]}",
            "session_kind": info.get("session_kind") or "unknown",
            "session_source": info.get("session_source"),
            "first_at": first_at,
            "last_at": last_at,
            "messages": 0,
            "user_turns": 0,
            "text_chars": 0,
            "file_count": 0,
            "agent_ms": 0,
            "wall_ms": 0,
            "verified_ms": 0,
            "runs": 0,
            "storage_bytes": info.get("payload_bytes") if ag == "hermes" else info.get("record_bytes"),
            "storage_kind": "payload" if ag == "hermes" else "record",
            "can_open_folder": False,
            "preview": "",
        })
    candidates.sort(key=lambda r: r["last_at"], reverse=True)
    top = candidates[:limit]
    archive_views._add_session_metadata(db, top)
    return top


def overview_pulse(
    db: Database,
    day: str,
    through: str,
    tz: str = "Asia/Hong_Kong",
    *,
    agent: str | None = None,
    model: str | None = None,
    device_id: str | None = None,
) -> dict[str, Any]:
    """Combined executive pulse: period-over-period deltas, recent conversations, and Nexus summary."""
    from .nexus_bridge import nexus_retrospect
    from .pricing import pricing_signature
    from .query_model import catalog_watermark
    from .session_identity import created_counts

    first, last, _, _, _ = _range(day, through, tz)
    span_days = (last - first).days + 1
    cache_key = (
        str(db.path.resolve()),
        catalog_watermark(db),
        pricing_signature(db),
        day,
        through,
        tz,
        agent,
        model,
        device_id,
    )
    with _PULSE_LOCK:
        cached = _PULSE_CACHE.get(cache_key)
        if cached is not None:
            _PULSE_CACHE.move_to_end(cache_key)
            return cached

    comparison: dict[str, Any] | None = None
    if 1 <= span_days <= 180:
        prev_last = first - timedelta(days=1)
        prev_first = prev_last - timedelta(days=span_days - 1)
        prev_day = prev_first.isoformat()
        prev_through = prev_last.isoformat()
        try:
            curr_usage = archive_views.usage(
                db, day, through, tz, agent=agent, model=model, heatmap_view="custom", device_id=device_id
            )
            prev_usage = archive_views.usage(
                db, prev_day, prev_through, tz, agent=agent, model=model, heatmap_view="custom", device_id=device_id
            )
            curr_act = archive_views.activity(
                db, day, through, tz, heatmap_view="custom", agent=agent, device_id=device_id
            )
            prev_act = archive_views.activity(
                db, prev_day, prev_through, tz, heatmap_view="custom", agent=agent, device_id=device_id
            )
            curr_sc = created_counts(db, day, through, tz, agent=agent, device_id=device_id)
            prev_sc = created_counts(db, prev_day, prev_through, tz, agent=agent, device_id=device_id)

            c_hit = curr_usage["summary"].get("cache_hit_rate")
            p_hit = prev_usage["summary"].get("cache_hit_rate")
            c_spend = (curr_usage.get("cost") or {}).get("estimated_spend_usd")
            p_spend = (prev_usage.get("cost") or {}).get("estimated_spend_usd")

            comparison = {
                "prev_start": prev_day,
                "prev_end": prev_through,
                "days": span_days,
                "tokens_pct": _pct_delta(
                    curr_usage["summary"]["total_tokens"],
                    prev_usage["summary"]["total_tokens"],
                ),
                "requests_pct": _pct_delta(
                    curr_usage["summary"]["requests"],
                    prev_usage["summary"]["requests"],
                ),
                "spend_pct": _pct_delta(c_spend, p_spend),
                "cache_hit_pp": (
                    round((c_hit - p_hit) * 100.0, 1)
                    if c_hit is not None and p_hit is not None
                    else None
                ),
                "wall_ms_pct": _pct_delta(
                    curr_act["summary"]["wall_ms"],
                    prev_act["summary"]["wall_ms"],
                ),
                "agent_ms_pct": _pct_delta(
                    curr_act["summary"]["agent_ms"],
                    prev_act["summary"]["agent_ms"],
                ),
                "interactive_sessions_pct": _pct_delta(
                    curr_sc["created"]["interactive"],
                    prev_sc["created"]["interactive"],
                ),
            }
        except Exception:
            comparison = None

    recent_sessions = _fast_recent_conversations(
        db, day, through, tz, agent=agent, device_id=device_id, limit=10
    )

    nx = nexus_retrospect(db, day, through, tz, device_id=device_id)
    nx_notable_timeline = [
        item for item in nx.get("timeline", []) if not item.get("silent")
    ][:8]
    if not nx_notable_timeline:
        nx_notable_timeline = nx.get("timeline", [])[:8]

    result = {
        "comparison": comparison,
        "recent_sessions": recent_sessions,
        "nexus": {
            "available": nx.get("available", False),
            "nexus_url": nx.get("nexus_url", "http://127.0.0.1:8772"),
            "summary": nx.get("summary", {}),
            "recent_items": nx_notable_timeline,
        },
    }
    with _PULSE_LOCK:
        _PULSE_CACHE[cache_key] = result
        _PULSE_CACHE.move_to_end(cache_key)
        while len(_PULSE_CACHE) > _PULSE_MAX:
            _PULSE_CACHE.popitem(last=False)
    return result


def single_session_summary(
    db: Database,
    agent: str,
    native_id: str,
    *,
    device_id: str | None = None,
) -> dict[str, Any] | None:
    """Resolve any session across all history directly by (device_id, agent, native_id)."""
    from .query_model import model as query_model
    from .raw_archive import _dedupe

    tree = subagent_tree_index(db)
    meta = tree["meta"]

    chosen_key: tuple[str, str, str] | None = None
    if device_id and (device_id, agent, native_id) in meta:
        chosen_key = (device_id, agent, native_id)
    else:
        for (dev, ag, nid) in meta:
            if ag == agent and nid == native_id and (not device_id or dev == device_id):
                chosen_key = (dev, ag, nid)
                break
    effective_dev = chosen_key[0] if chosen_key else (device_id or archive.local_device_id(db))
    info = meta.get((effective_dev, agent, native_id), {})

    with query_model(db) as projection:
        msgs = _dedupe(
            projection.read("message", effective_dev, None, None, False, agent, native_id),
            "message",
        )
        files = _dedupe(
            projection.read("file", effective_dev, None, None, False, agent, native_id),
            "file",
        )

    if not info and not msgs and not files:
        return None

    msgs.sort(key=lambda r: (r["occurred_at"], r.get("source_offset") or 0))
    first_at = (
        msgs[0]["occurred_at"]
        if msgs
        else info.get("first_at") or info.get("created_at") or info.get("occurred_at") or ""
    )
    last_at = (
        msgs[-1]["occurred_at"]
        if msgs
        else info.get("last_at") or info.get("occurred_at") or first_at
    )

    user_turns = 0
    preview = ""
    text_chars = 0
    for m in msgs:
        text_chars += int(m.get("body_chars") or 0)
        if m.get("role") == "user" and not _boilerplate(m.get("preview") or ""):
            user_turns += 1
            if not preview:
                preview = _clean_preview(m.get("preview") or "", 120)

    intervals = _estimated(
        [{**m, "_native_id": native_id, "native_id": f"{effective_dev}/{native_id}"} for m in msgs],
        agent,
    )
    agent_ms = sum(
        max(0, int((r["end"] - r["start"]).total_seconds() * 1000)) for r in intervals
    )
    confirmed_files = {
        f.get("native_path")
        for f in files
        if f.get("native_path") and f.get("relation") != "referenced"
    }
    sources = info.get("sources") or []
    local_id = archive.local_device_id(db)

    row: dict[str, Any] = {
        "device_id": effective_dev,
        "agent": agent,
        "native_id": native_id,
        "title": info.get("title") or preview[:80] or f"{agent} · {native_id[:8]}",
        "session_kind": info.get("session_kind") or "unknown",
        "session_source": info.get("session_source"),
        "first_at": first_at,
        "last_at": last_at,
        "messages": len(msgs),
        "user_turns": user_turns,
        "text_chars": text_chars,
        "file_count": len(confirmed_files),
        "agent_ms": agent_ms,
        "wall_ms": agent_ms,
        "verified_ms": 0,
        "runs": len(intervals),
        "storage_bytes": info.get("payload_bytes") if agent == "hermes" else info.get("record_bytes"),
        "storage_kind": "payload" if agent == "hermes" else "record",
        "can_open_folder": effective_dev == local_id and any(Path(raw).parent.is_dir() for raw in sources),
        "preview": preview,
    }
    archive_views._add_session_metadata(db, [row])
    return row


def conversation_outline(
    db: Database,
    agent: str,
    native_id: str,
    *,
    device_id: str,
    day: str | None = None,
    through: str | None = None,
    tz: str = "Asia/Hong_Kong",
    view: str = "full",
) -> dict[str, Any]:
    """Build full-conversation Turn Minimap, per-turn activity capsules, and parent/child links."""
    from .query_model import model as query_model
    from .raw_archive import _dedupe, usage_range

    if view not in {"full", "key"}:
        raise ValueError("Invalid conversation view")

    window = _range(day, through or day, tz) if day else None
    start_iso = archive_views._utc_key(window[2]) if window else None
    end_iso = archive_views._utc_key(window[3]) if window else None

    with query_model(db) as projection:
        all_msgs = _dedupe(
            projection.read("message", device_id, start_iso, end_iso, False, agent, native_id),
            "message",
        )
        all_files = _dedupe(
            projection.read("file", device_id, start_iso, end_iso, False, agent, native_id),
            "file",
        )

    if window is not None:
        all_msgs = [
            r for r in all_msgs
            if window[2] <= datetime.fromisoformat(r["occurred_at"].replace("Z", "+00:00")) < window[3]
        ]
    all_msgs.sort(key=lambda r: (r["occurred_at"], r.get("source_offset") or 0))
    view_msgs = (
        _key_messages(all_msgs, skip_boilerplate=agent == "codex")
        if view == "key"
        else all_msgs
    )

    view_index_by_id: dict[str, int] = {}
    for idx, r in enumerate(view_msgs):
        mid = str(r.get("message_id") or "")
        if mid and mid not in view_index_by_id:
            view_index_by_id[mid] = idx

    # Fetch per-session usage rows to attribute tokens & models to turns
    usage_rows: list[dict[str, Any]] = []
    if all_msgs:
        try:
            u_low = _dt(all_msgs[0]["occurred_at"]) - timedelta(seconds=5)
            u_high = _dt(all_msgs[-1]["occurred_at"]) + timedelta(minutes=10)
            u_all, _ = usage_range(db, u_low, u_high, device_id=device_id, agent=agent, native_id=native_id)
            usage_rows = [r for r in u_all if r.get("native_id") == native_id and r.get("agent") == agent]
        except Exception:
            usage_rows = []

    confirmed_files = [
        f for f in all_files
        if f.get("native_path") and f.get("relation") != "referenced" and f.get("occurred_at")
    ]

    # Partition full messages into user-led turns
    user_indices = [
        i for i, m in enumerate(all_msgs)
        if m.get("role") == "user" and not (agent == "codex" and _boilerplate(m.get("preview") or ""))
    ]

    turns: list[dict[str, Any]] = []
    for t_num, u_idx in enumerate(user_indices, start=1):
        next_u_idx = user_indices[t_num] if t_num < len(user_indices) else len(all_msgs)
        slice_msgs = all_msgs[u_idx:next_u_idx]
        u_msg = slice_msgs[0]
        mid = str(u_msg.get("message_id") or "")
        t_start = u_msg["occurred_at"]
        non_user = [m for m in slice_msgs[1:] if m.get("role") != "user"]
        t_end = non_user[-1]["occurred_at"] if non_user else t_start

        try:
            dur_ms = max(0, int((_dt(t_end) - _dt(t_start)).total_seconds() * 1000))
            if dur_ms > 3600_000 * 4:
                dur_ms = 0
        except Exception:
            dur_ms = 0

        next_start = all_msgs[next_u_idx]["occurred_at"] if next_u_idx < len(all_msgs) else "9999-12-31T23:59:59Z"

        t_files: list[str] = []
        seen_f: set[str] = set()
        for fev in confirmed_files:
            fat = fev.get("occurred_at") or ""
            if t_start <= fat < next_start:
                p = fev["native_path"]
                if p not in seen_f:
                    seen_f.add(p)
                    t_files.append(Path(p).name)

        t_tok = 0
        t_calls = 0
        t_models: list[str] = []
        for urow in usage_rows:
            uat = urow.get("occurred_at") or ""
            if t_start <= uat < next_start:
                vals = archive_views._usage_values(urow)
                t_tok += vals["total_tokens"]
                t_calls += vals["requests"]
                mname = urow.get("model")
                if mname and mname not in t_models:
                    t_models.append(mname)

        turns.append({
            "turn_number": t_num,
            "message_id": mid,
            "view_index": view_index_by_id.get(mid, 0),
            "occurred_at": t_start,
            "preview": _clean_preview(u_msg.get("preview") or "", 96) or f"第 {t_num} 轮提问",
            "intermediate_steps": max(0, len(non_user) - 1),
            "assistant_messages": len(non_user),
            "duration_ms": dur_ms,
            "files_touched": t_files[:8],
            "files_count": len(seen_f),
            "turn_tokens": t_tok if t_tok > 0 else None,
            "api_calls": t_calls,
            "models": t_models[:3],
        })

    tree = subagent_tree_index(db)
    meta = tree["meta"]
    cur_meta = meta.get((device_id, agent, native_id), {})
    parent_id = cur_meta.get("parent_session_id")
    parent_obj = None
    if parent_id:
        p_info = meta.get((device_id, agent, parent_id), {})
        parent_obj = {
            "device_id": device_id,
            "agent": agent,
            "native_id": parent_id,
            "title": p_info.get("title") or f"{agent} · {parent_id[:8]}",
            "day": (p_info.get("last_at") or p_info.get("created_at") or "")[:10] or None,
        }

    dummy_row = {"device_id": device_id, "agent": agent, "native_id": native_id}
    attach_subagent_metadata(db, [dummy_row])

    return {
        "total_messages_full": len(all_msgs),
        "total_messages_view": len(view_msgs),
        "turn_count": len(turns),
        "turns": turns,
        "parent_session": parent_obj,
        "subagents": dummy_row.get("subagents", []),
    }


def global_search(
    db: Database,
    q: str,
    *,
    device_id: str | None = None,
    limit: int = 24,
) -> dict[str, Any]:
    """Sub-60ms all-history search across conversations (title + FTS5 body), Nexus tasks, files & models."""
    from .nexus_bridge import nexus_search
    from .usage_projection import ProjectionInitializing, projection

    raw_q = (q or "").strip()
    if not raw_q:
        return {"query": "", "sessions": [], "nexus": [], "files": [], "models": []}
    if len(raw_q) > 120:
        raw_q = raw_q[:120]
    needle = raw_q.casefold()

    tree = subagent_tree_index(db)
    meta = tree["meta"]

    with db.read() as conn:
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        dev_names = (
            dict(conn.execute("SELECT id, name FROM archive_devices"))
            if "archive_devices" in tables
            else {}
        )
        aliases = (
            dict(conn.execute("SELECT alias_id, canonical_id FROM raw_archive_device_aliases"))
            if "raw_archive_device_aliases" in tables
            else {}
        )

    canonical_dev = aliases.get(device_id, device_id) if device_id else None

    # 1. Fast in-memory title match over session_metadata
    matched_sessions: dict[tuple[str, str, str], dict[str, Any]] = {}
    for (dev, ag, nid), info in meta.items():
        if canonical_dev and dev != canonical_dev:
            continue
        title = info.get("title") or ""
        if needle in title.casefold() or needle == nid.casefold():
            last_at = info.get("last_at") or info.get("occurred_at") or info.get("created_at") or ""
            matched_sessions[(dev, ag, nid)] = {
                "device_id": dev,
                "device_name": dev_names.get(dev),
                "agent": ag,
                "native_id": nid,
                "title": title or f"{ag} · {nid[:8]}",
                "session_kind": info.get("session_kind") or "unknown",
                "session_source": info.get("session_source"),
                "last_at": last_at,
                "day": last_at[:10] if len(last_at) >= 10 else None,
                "match_type": "会话标题",
                "excerpt": title,
            }

    # 2. FTS5 trigram all-history message body search (len >= 3) or compact preview scan (len < 3)
    with db.read() as conn:
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        fts_ready = {"messages_fts", "messages_fts_rows", "messages", "sessions", "sources"} <= tables
        if len(needle) >= 3 and fts_ready:
            has_ras = "raw_archive_sources" in tables
            has_al = "raw_archive_device_aliases" in tables
            dev_expr = "COALESCE(ras.archive_device_id, s.device_id)" if has_ras else "s.device_id"
            if has_al:
                dev_expr = f"COALESCE(a.canonical_id, {dev_expr})"
            ns_default = "CASE WHEN src.profile='default' THEN '' ELSE 'profile-' || src.id || ':' END"
            ns_expr = f"COALESCE(ras.namespace, {ns_default})" if has_ras else ns_default
            joins = [
                "FROM messages_fts fts",
                "JOIN messages_fts_rows fr ON fr.fts_rowid = fts.rowid",
                "JOIN messages m ON m.id = fr.message_id",
                "JOIN sessions s ON s.id = m.session_id",
                "JOIN sources src ON src.id = s.source_id",
            ]
            if has_ras:
                joins.append("LEFT JOIN raw_archive_sources ras ON ras.source_id = src.id")
            if has_al:
                alias_target = "COALESCE(ras.archive_device_id, s.device_id)" if has_ras else "s.device_id"
                joins.append(f"LEFT JOIN raw_archive_device_aliases a ON a.alias_id = {alias_target}")
            phrase = '"' + needle.replace('"', '""') + '"'
            sql = (
                f"SELECT {dev_expr} AS device_id, src.agent, {ns_expr} || s.native_id AS native_id, "
                f"m.body, m.occurred_at "
                + " ".join(joins)
                + " WHERE messages_fts MATCH ? AND s.archived = 0 LIMIT 80"
            )
            try:
                for r in conn.execute(sql, (phrase,)):
                    dev, ag, nid, body, occ = r[0], r[1], r[2], r[3] or "", r[4] or ""
                    if canonical_dev and dev != canonical_dev:
                        continue
                    if (dev, ag, nid) in matched_sessions:
                        continue
                    pos = body.casefold().find(needle)
                    if pos < 0:
                        continue
                    start_snip = max(0, pos - 36)
                    excerpt = ("…" if start_snip > 0 else "") + _clean_preview(body[start_snip:pos + 96], 130)
                    info = meta.get((dev, ag, nid), {})
                    last_at = info.get("last_at") or occ
                    matched_sessions[(dev, ag, nid)] = {
                        "device_id": dev,
                        "device_name": dev_names.get(dev),
                        "agent": ag,
                        "native_id": nid,
                        "title": info.get("title") or f"{ag} · {nid[:8]}",
                        "session_kind": info.get("session_kind") or "unknown",
                        "session_source": info.get("session_source"),
                        "last_at": last_at,
                        "day": (occ or last_at)[:10] or None,
                        "match_type": "对话正文",
                        "excerpt": excerpt,
                    }
                    if len(matched_sessions) >= limit * 2:
                        break
            except sqlite3.OperationalError:
                pass
        if len(matched_sessions) < limit and "archive_message_summaries" in tables:
            # Also cover archive-synced / compact message previews not in raw messages_fts
            for r in conn.execute(
                """SELECT device_id, agent, native_id, occurred_at, json_extract(payload_json, '$.preview') AS prev
                   FROM archive_message_summaries
                   WHERE instr(lower(coalesce(json_extract(payload_json, '$.preview'), '')), ?) > 0
                   ORDER BY occurred_at DESC LIMIT 60""",
                (needle,),
            ):
                dev = aliases.get(r[0], r[0])
                ag, nid, occ, prev = r[1], r[2], r[3] or "", r[4] or ""
                if canonical_dev and dev != canonical_dev:
                    continue
                if (dev, ag, nid) in matched_sessions:
                    continue
                info = meta.get((dev, ag, nid), {})
                last_at = info.get("last_at") or occ
                matched_sessions[(dev, ag, nid)] = {
                    "device_id": dev,
                    "device_name": dev_names.get(dev),
                    "agent": ag,
                    "native_id": nid,
                    "title": info.get("title") or f"{ag} · {nid[:8]}",
                    "session_kind": info.get("session_kind") or "unknown",
                    "session_source": info.get("session_source"),
                    "last_at": last_at,
                    "day": (occ or last_at)[:10] or None,
                    "match_type": "对话摘要",
                    "excerpt": _clean_preview(prev, 120),
                }

        # 3. Touched File search: fast native 11MB file_events table first, fallback to archive_facts
        file_hits: list[dict[str, Any]] = []
        seen_files: set[tuple[str, str]] = set()
        if {"file_events", "sessions", "sources"} <= tables:
            has_ras = "raw_archive_sources" in tables
            has_al = "raw_archive_device_aliases" in tables
            dev_expr = "COALESCE(ras.archive_device_id, s.device_id)" if has_ras else "s.device_id"
            if has_al:
                dev_expr = f"COALESCE(a.canonical_id, {dev_expr})"
            ns_default = "CASE WHEN src.profile='default' THEN '' ELSE 'profile-' || src.id || ':' END"
            ns_expr = f"COALESCE(ras.namespace, {ns_default})" if has_ras else ns_default
            joins = [
                "FROM file_events fe",
                "JOIN sessions s ON s.id = fe.session_id",
                "JOIN sources src ON src.id = s.source_id",
            ]
            if has_ras:
                joins.append("LEFT JOIN raw_archive_sources ras ON ras.source_id = src.id")
            if has_al:
                alias_target = "COALESCE(ras.archive_device_id, s.device_id)" if has_ras else "s.device_id"
                joins.append(f"LEFT JOIN raw_archive_device_aliases a ON a.alias_id = {alias_target}")
            try:
                for r in conn.execute(
                    f"SELECT {dev_expr}, src.agent, {ns_expr} || s.native_id, s.last_activity, fe.native_path, fe.relation "
                    + " ".join(joins)
                    + " WHERE fe.native_path IS NOT NULL AND instr(lower(fe.native_path), ?) > 0 "
                    + " ORDER BY s.last_activity DESC LIMIT 30",
                    (needle,),
                ):
                    dev, ag, nid, occ, p, rel = r[0], r[1], r[2], r[3] or "", r[4] or "", r[5] or "modified"
                    if canonical_dev and dev != canonical_dev:
                        continue
                    if not p or (nid, p) in seen_files:
                        continue
                    seen_files.add((nid, p))
                    info = meta.get((dev, ag, nid), {})
                    file_hits.append({
                        "device_id": dev,
                        "agent": ag,
                        "native_id": nid,
                        "session_title": info.get("title") or f"{ag} · {nid[:8]}",
                        "path": p,
                        "filename": Path(p).name,
                        "relation": rel,
                        "occurred_at": occ,
                        "day": occ[:10] if len(occ) >= 10 else None,
                    })
                    if len(file_hits) >= 8:
                        break
            except sqlite3.OperationalError:
                pass
        if not file_hits and "archive_facts" in tables:
            for r in conn.execute(
                """SELECT device_id, agent, native_id, occurred_at,
                          json_extract(payload_json, '$.native_path') AS p,
                          json_extract(payload_json, '$.relation') AS rel
                   FROM archive_facts
                   WHERE kind='file'
                     AND instr(lower(coalesce(json_extract(payload_json, '$.native_path'), '')), ?) > 0
                   ORDER BY occurred_at DESC LIMIT 30""",
                (needle,),
            ):
                dev = aliases.get(r[0], r[0])
                if canonical_dev and dev != canonical_dev:
                    continue
                p = r[4] or ""
                if not p or (r[2], p) in seen_files:
                    continue
                seen_files.add((r[2], p))
                info = meta.get((dev, r[1], r[2]), {})
                file_hits.append({
                    "device_id": dev,
                    "agent": r[1],
                    "native_id": r[2],
                    "session_title": info.get("title") or f"{r[1]} · {r[2][:8]}",
                    "path": p,
                    "filename": Path(p).name,
                    "relation": r[5] or "modified",
                    "occurred_at": r[3],
                    "day": (r[3] or "")[:10] or None,
                })
                if len(file_hits) >= 8:
                    break

        # 4. Active Model search
        model_hits: list[str] = []
        if "usage_observations" in tables or "runs" in tables:
            try:
                rows = conn.execute(
                    """SELECT DISTINCT model FROM (
                         SELECT model FROM runs WHERE model IS NOT NULL
                         UNION SELECT model FROM usage_observations WHERE model IS NOT NULL
                       ) WHERE instr(lower(model), ?) > 0 ORDER BY model LIMIT 8""",
                    (needle,),
                ).fetchall()
                model_hits = [r[0] for r in rows if r[0]]
            except sqlite3.OperationalError:
                model_hits = []

    sess_list = sorted(
        matched_sessions.values(),
        key=lambda x: (x["match_type"] == "会话标题", x["last_at"] or ""),
        reverse=True,
    )[:limit]

    if sess_list:
        keys = [(s["device_id"], s["agent"], s["native_id"]) for s in sess_list]
        try:
            with projection(db).snapshot() as snap:
                tots = snap.session_tokens(keys)
        except ProjectionInitializing:
            tots = {}
        for s, k in zip(sess_list, keys):
            tok, part = tots.get(k, (None, False))
            s["session_total_tokens"] = tok
            s["session_tokens_partial"] = part

    nexus_hits = nexus_search(db, raw_q, limit=10)

    return {
        "query": raw_q,
        "sessions": sess_list,
        "nexus": nexus_hits,
        "files": file_hits,
        "models": model_hits,
    }
