"""Incremental background projection of verified and estimated activity intervals.

Lives strictly inside disposable cache/queries/ without touching any source tables
or schemas in agent-workbench.db. Readers open short read-only snapshots while a
single background worker performs bounded incremental updates on real catalog writes.
"""
from __future__ import annotations

from collections import defaultdict
from contextlib import closing
from datetime import datetime, timedelta, timezone
import fcntl
import hashlib
import json
import os
import sqlite3
from threading import Event, Lock, Thread
import time

from .activity import MAX_ESTIMATE_SECONDS, _dt, _estimated, trusted_run
from .query_model import _cache_dir, catalog_watermark

RULES_VERSION = 'activity-v1'
_VERSION = 1
_AGENTS = ('codex', 'claude', 'hermes', 'antigravity', 'nexus')
_REGISTRY: dict[str, 'ActivityProjection'] = {}
_REGISTRY_LOCK = Lock()


def _utc_iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat().replace('+00:00', 'Z')


def _connect(path, readonly: bool = False) -> sqlite3.Connection:
    c = sqlite3.connect(
        path.resolve().as_uri() + '?mode=ro' if readonly else str(path),
        uri=readonly,
        timeout=5,
        isolation_level=None,
    )
    c.row_factory = sqlite3.Row
    c.execute('PRAGMA cache_size=-16384')
    if readonly:
        c.execute('PRAGMA query_only=ON')
    return c


def _source_identity(db) -> str:
    st = db.path.resolve().stat()
    return str((st.st_dev, st.st_ino))


def _load_aliases(source: sqlite3.Connection) -> dict[str, str]:
    has_aliases = source.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='raw_archive_device_aliases'"
    ).fetchone()
    if not has_aliases:
        return {}
    return {r[0]: r[1] for r in source.execute('SELECT alias_id, canonical_id FROM raw_archive_device_aliases')}


def _is_trusted_verified_run(row: dict) -> bool:
    return bool(
        trusted_run(row)
        and row.get('start_at')
        and row.get('end_at')
        and row['end_at'] > row['start_at']
        and not row.get('parent_run_ref')
        and (
            not row.get('raw_archive_version')
            or (
                row.get('status') in {'completed', 'failed', 'cancelled'}
                and row.get('duration_basis') in {'source', 'start_end'}
            )
        )
    )


def _dedupe_summary_messages(source: sqlite3.Connection, rows: list[dict]) -> list[dict]:
    from .raw_archive import _dedupe, _message_identity

    if not rows:
        return []
    groups: dict[tuple, list[dict]] = defaultdict(list)
    for r in rows:
        groups[(r['device_id'], r['agent'], r['native_id'], _message_identity(r))].append(r)
    dup_rows = [r for grp in groups.values() if len(grp) > 1 for r in grp]
    for off in range(0, len(dup_rows), 200):
        chunk = dup_rows[off:off + 200]
        keys = [[r['_origin_device_id'], r['agent'], r['native_id'], r['fact_id']] for r in chunk]
        for idx, obs, raw_ver in source.execute('''
            SELECT k.key, json_extract(f.payload_json, '$.observed_at'),
                   json_extract(f.payload_json, '$.raw_archive_version')
            FROM json_each(?) AS k CROSS JOIN archive_facts AS f
            WHERE f.device_id=json_extract(k.value, '$[0]')
              AND f.kind='message'
              AND f.agent=json_extract(k.value, '$[1]')
              AND f.native_id=json_extract(k.value, '$[2]')
              AND f.fact_id=json_extract(k.value, '$[3]')''',
            (json.dumps(keys, ensure_ascii=False),)):
            chunk[idx].update(observed_at=obs, raw_archive_version=raw_ver)
    return _dedupe(rows, 'message')


def _compute_for_source(source: sqlite3.Connection, aliases: dict[str, str],
                        dirty_keys: set[tuple[str, str, str]] | None = None):
    """Compute (interval_rows, unknown_bound_rows) for all sessions or only dirty_keys."""
    from .raw_archive import _dedupe

    has_turn_flags = bool(source.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_turn_flags'"
    ).fetchone())

    # 1. Load runs.
    run_rows: list[dict] = []
    if dirty_keys is None:
        cursor = source.execute(
            "SELECT device_id, agent, native_id, fact_id, occurred_at, payload_json "
            "FROM archive_facts WHERE kind='run' ORDER BY occurred_at, device_id, agent, rowid"
        )
        for r in cursor:
            p = json.loads(r['payload_json'])
            run_rows.append({
                **p,
                'device_id': aliases.get(r['device_id'], r['device_id']),
                'agent': r['agent'],
                'native_id': r['native_id'],
                'fact_id': r['fact_id'],
                'occurred_at': r['occurred_at'],
                '_origin_device_id': r['device_id'],
            })
    else:
        # Cross-agent verified runs can suppress same-(device, native_id) Codex estimates.
        run_targets = {(d, a, n) for d, _, n in dirty_keys for a in _AGENTS}
        by_origin_agent: dict[tuple[str, str], set[str]] = defaultdict(set)
        origin_to_canonical: dict[str, str] = {}
        for d, a, n in run_targets:
            origins = [d] + [al for al, can in aliases.items() if can == d]
            for orig in origins:
                origin_to_canonical[orig] = d
                by_origin_agent[(orig, a)].add(n)
        for (orig, a), natives in sorted(by_origin_agent.items()):
            can = origin_to_canonical[orig]
            ordered = sorted(natives)
            for off in range(0, len(ordered), 200):
                chunk = ordered[off:off + 200]
                marks = ','.join('?' for _ in chunk)
                for r in source.execute(
                    f"SELECT device_id, agent, native_id, fact_id, occurred_at, payload_json "
                    f"FROM archive_facts WHERE device_id=? AND kind='run' AND agent=? "
                    f"AND native_id IN ({marks}) ORDER BY occurred_at, rowid",
                    [orig, a, *chunk],
                ):
                    p = json.loads(r['payload_json'])
                    run_rows.append({
                        **p,
                        'device_id': can,
                        'agent': a,
                        'native_id': r['native_id'],
                        'fact_id': r['fact_id'],
                        'occurred_at': r['occurred_at'],
                        '_origin_device_id': orig,
                    })

    deduped_runs = _dedupe(run_rows, 'run')
    interval_rows: list[tuple] = []
    verified_identities: set[tuple[str, str]] = set()
    for row in deduped_runs:
        if _is_trusted_verified_run(row):
            try:
                st_dt = _dt(row['start_at'])
                en_dt = _dt(row['end_at'])
            except (ValueError, TypeError):
                continue
            key = (row['device_id'], row['agent'], row['native_id'])
            verified_identities.add((row['device_id'], row['native_id']))
            if dirty_keys is None or key in dirty_keys:
                interval_rows.append((
                    row['device_id'], row['agent'], row['native_id'],
                    st_dt.timestamp(), en_dt.timestamp(),
                    st_dt.isoformat(), en_dt.isoformat(),
                    'verified',
                ))

    # 2. Load compact message summaries (sequential scan avoids 485k random B-tree lookups).
    msg_rows: list[dict] = []
    if dirty_keys is None:
        for r in source.execute(
            "SELECT device_id, agent, native_id, fact_id, occurred_at, payload_json "
            "FROM archive_message_summaries"
        ):
            p = json.loads(r['payload_json'])
            msg_rows.append({
                **p,
                'device_id': aliases.get(r['device_id'], r['device_id']),
                'agent': r['agent'],
                'native_id': r['native_id'],
                'fact_id': r['fact_id'],
                'occurred_at': r['occurred_at'],
                '_origin_device_id': r['device_id'],
            })
    else:
        by_origin_agent = defaultdict(set)
        origin_to_canonical = {}
        for d, a, n in dirty_keys:
            origins = [d] + [al for al, can in aliases.items() if can == d]
            for orig in origins:
                origin_to_canonical[orig] = d
                by_origin_agent[(orig, a)].add(n)
        for (orig, a), natives in sorted(by_origin_agent.items()):
            can = origin_to_canonical[orig]
            ordered = sorted(natives)
            for off in range(0, len(ordered), 200):
                chunk = ordered[off:off + 200]
                marks = ','.join('?' for _ in chunk)
                for r in source.execute(
                    f"SELECT device_id, agent, native_id, fact_id, occurred_at, payload_json "
                    f"FROM archive_message_summaries "
                    f"WHERE device_id=? AND kind='message' AND agent=? AND native_id IN ({marks}) "
                    f"ORDER BY occurred_at",
                    [orig, a, *chunk],
                ):
                    p = json.loads(r['payload_json'])
                    msg_rows.append({
                        **p,
                        'device_id': can,
                        'agent': a,
                        'native_id': r['native_id'],
                        'fact_id': r['fact_id'],
                        'occurred_at': r['occurred_at'],
                        '_origin_device_id': orig,
                    })

    deduped_msgs = _dedupe_summary_messages(source, msg_rows)

    # 3. Overlay Hermes turn boundaries from message_turn_flags.
    hermes_flag_keys: dict[int, tuple[str, str]] = {}
    hermes_by_source: dict[str, set[str]] = defaultdict(set)
    for idx, row in enumerate(deduped_msgs):
        if row.get('agent') != 'hermes' or row.get('role') != 'assistant':
            continue
        fact_id = row.get('fact_id') or ''
        src_id = row.get('source_id')
        mid = str(row.get('message_id', ''))
        if fact_id.startswith('raw-message:'):
            parts = fact_id.split(':', 2)
            if len(parts) == 3:
                _, src_id, mid = parts
        if src_id:
            hermes_flag_keys[idx] = (src_id, mid)
            hermes_by_source[src_id].add(mid)

    flags: dict[tuple[str, str], tuple] = {}
    if has_turn_flags and hermes_by_source:
        if dirty_keys is None:
            for r in source.execute('SELECT source_id, native_message_id, turn_final, basis FROM message_turn_flags'):
                flags[(r[0], r[1])] = (r[2], r[3])
        else:
            for src_id, mids in hermes_by_source.items():
                vals = sorted(mids)
                for off in range(0, len(vals), 500):
                    part = vals[off:off + 500]
                    marks = ','.join('?' for _ in part)
                    for r in source.execute(
                        f'SELECT source_id, native_message_id, turn_final, basis '
                        f'FROM message_turn_flags WHERE source_id=? AND native_message_id IN ({marks})',
                        [src_id, *part],
                    ):
                        flags[(r[0], r[1])] = (r[2], r[3])

    unknown_bounds: dict[tuple[str, str, str], list] = {}
    for idx, fkey in hermes_flag_keys.items():
        final, basis = flags.get(fkey, (None, 'native_finish_reason_unavailable'))
        row = deduped_msgs[idx]
        row['turn_final'] = bool(final) if final is not None else False
        row['turn_final_basis'] = basis
        if basis == 'native_finish_reason_unavailable' and row.get('occurred_at'):
            skey = (row['device_id'], row['agent'], row['native_id'])
            at = row['occurred_at']
            rec = unknown_bounds.get(skey)
            if rec is None:
                unknown_bounds[skey] = [at, at, 1]
            else:
                if at < rec[0]:
                    rec[0] = at
                if at > rec[1]:
                    rec[1] = at
                rec[2] += 1

    # 4. Estimate intervals per (agent, session).
    by_agent_session: dict[str, list[dict]] = defaultdict(list)
    for row in deduped_msgs:
        if not row.get('occurred_at'):
            continue
        agent = row['agent']
        if agent not in _AGENTS:
            continue
        if agent == 'codex' and (row['device_id'], row['native_id']) in verified_identities:
            continue
        row['native_id'] = f"{row['device_id']}/{row['native_id']}"
        by_agent_session[agent].append(row)

    for agent in _AGENTS:
        rows_for_agent = by_agent_session.get(agent)
        if not rows_for_agent:
            continue
        for item in _estimated(rows_for_agent, agent):
            dev_id, orig_native = item['native_id'].split('/', 1)
            st_dt, en_dt = item['start'], item['end']
            interval_rows.append((
                dev_id, agent, orig_native,
                st_dt.timestamp(), en_dt.timestamp(),
                st_dt.isoformat(), en_dt.isoformat(),
                item['precision'],
            ))

    unknown_rows = [
        (skey[0], skey[1], skey[2], rec[0], rec[1], rec[2])
        for skey, rec in unknown_bounds.items()
    ]
    return interval_rows, unknown_rows


class ActivityProjection:
    def __init__(self, db):
        self.db = db
        key = hashlib.sha256(str(db.path.resolve()).encode()).hexdigest()[:24]
        self.path = _cache_dir(db) / f'activity-projection-v{_VERSION}-{key}.sqlite3'
        self.lock_path = self.path.with_suffix('.lock')
        self.stop_event = Event()
        self.wake = Event()
        self.thread: Thread | None = None
        self.enabled = False
        self._last_checked_wm = None

    def prepare(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        is_new = not self.path.exists() or self.path.stat().st_size == 0
        with closing(_connect(self.path)) as c:
            if is_new and c.execute('PRAGMA page_count').fetchone()[0] == 0:
                c.execute('PRAGMA auto_vacuum=INCREMENTAL')
            c.execute('PRAGMA journal_mode=WAL')
            c.execute('PRAGMA synchronous=NORMAL')
            c.executescript('''
                CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS intervals(
                    device_id TEXT NOT NULL,
                    agent TEXT NOT NULL,
                    native_id TEXT NOT NULL,
                    start_ts REAL NOT NULL,
                    end_ts REAL NOT NULL,
                    start_iso TEXT NOT NULL,
                    end_iso TEXT NOT NULL,
                    precision TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS ix_ap_time ON intervals(start_ts, end_ts);
                CREATE INDEX IF NOT EXISTS ix_ap_end_time ON intervals(end_ts, start_ts);
                CREATE INDEX IF NOT EXISTS ix_ap_session ON intervals(device_id, agent, native_id);
                CREATE TABLE IF NOT EXISTS session_unknown_bounds(
                    device_id TEXT NOT NULL,
                    agent TEXT NOT NULL,
                    native_id TEXT NOT NULL,
                    min_at TEXT NOT NULL,
                    max_at TEXT NOT NULL,
                    unknown_count INTEGER NOT NULL,
                    PRIMARY KEY(device_id, agent, native_id)
                );
                CREATE INDEX IF NOT EXISTS ix_ap_unknown_time ON session_unknown_bounds(max_at, min_at);
                CREATE TABLE IF NOT EXISTS aliases(alias_id TEXT PRIMARY KEY, canonical_id TEXT NOT NULL);
            ''')
        os.chmod(self.path, 0o600)

    def _read_meta(self, c: sqlite3.Connection) -> dict[str, str]:
        return {r[0]: r[1] for r in c.execute('SELECT key, value FROM meta')}

    def status(self) -> dict:
        if not self.path.exists():
            return {'state': 'building', 'ready': False}
        try:
            with closing(_connect(self.path, readonly=True)) as c:
                meta = self._read_meta(c)
            return {
                'state': meta.get('state', 'building'),
                'ready': meta.get('state') == 'ready' and meta.get('rules_version') == RULES_VERSION,
                'source_identity': meta.get('source_identity'),
                'seen_catalog_seq': int(meta.get('seen_catalog_seq', '0')),
                'seen_log_seq': int(meta.get('seen_log_seq', '0')),
                'revision': int(meta.get('revision', '0')),
                'rules_version': meta.get('rules_version'),
            }
        except sqlite3.Error:
            return {'state': 'building', 'ready': False}

    def ready_version(self) -> tuple | None:
        if not self.enabled or not self.path.exists():
            return None
        try:
            identity = _source_identity(self.db)
            with closing(_connect(self.path, readonly=True)) as c:
                meta = self._read_meta(c)
            if (meta.get('state') != 'ready'
                    or meta.get('rules_version') != RULES_VERSION
                    or meta.get('source_identity') != identity):
                return None
            return (
                'ap',
                identity,
                meta.get('revision', '0'),
                meta.get('seen_log_seq', '0'),
                meta.get('seen_catalog_seq', '0'),
                RULES_VERSION,
            )
        except (sqlite3.Error, OSError):
            return None

    def step(self, *, force: bool = False) -> bool:
        self.prepare()
        self.lock_path.touch(mode=0o600, exist_ok=True)
        with self.lock_path.open('a') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return False
            return self._step(force=force)

    def _step(self, *, force: bool = False) -> bool:
        wm = catalog_watermark(self.db)
        if not force and self._last_checked_wm == wm:
            return False

        identity = _source_identity(self.db)
        with closing(_connect(self.path, readonly=True)) as rc:
            meta = self._read_meta(rc)

        is_ready = (
            meta.get('state') == 'ready'
            and meta.get('rules_version') == RULES_VERSION
            and meta.get('source_identity') == identity
        )
        old_cat_seq = int(meta.get('seen_catalog_seq', '0'))
        old_log_seq = int(meta.get('seen_log_seq', '0'))
        old_max_rowid = int(meta.get('seen_max_rowid', '0'))
        old_aliases_json = meta.get('aliases_json', '')
        old_revision = int(meta.get('revision', '0'))

        with self.db.read() as source:
            source.execute('BEGIN')
            aliases = _load_aliases(source)
            aliases_json = json.dumps(sorted(aliases.items()), separators=(',', ':'))

            cur_log_seq = 0
            try:
                cur_log_seq = source.execute('SELECT COALESCE(MAX(seq), 0) FROM archive_log').fetchone()[0]
            except sqlite3.OperationalError:
                pass
            cur_cat_seq = 0
            try:
                row = source.execute(
                    "SELECT COALESCE(MAX(seq), 0) FROM sqlite_sequence WHERE name='recent_catalog_changes'"
                ).fetchone()
                cur_cat_seq = row[0] if row else 0
            except sqlite3.OperationalError:
                pass
            cur_max_rowid = 0
            try:
                cur_max_rowid = source.execute('SELECT COALESCE(MAX(rowid), 0) FROM archive_facts').fetchone()[0]
            except sqlite3.OperationalError:
                pass

            need_full = (
                force
                or not is_ready
                or aliases_json != old_aliases_json
                or cur_log_seq < old_log_seq
                or cur_cat_seq < old_cat_seq
            )

            dirty: set[tuple[str, str, str]] | None = None
            if not need_full:
                if cur_log_seq == old_log_seq and cur_cat_seq == old_cat_seq and cur_max_rowid == old_max_rowid:
                    # Also check fallback (no triggers) where wm changed due to non-activity commit.
                    if wm[0] == 'catalog':
                        self._last_checked_wm = wm
                        return False
                    # Without durable triggers (e.g. unit tests), inspect recent_catalog_changes or full check.
                    dirty_set: set[tuple[str, str, str]] = set()
                else:
                    dirty_set = set()
                    if cur_log_seq > old_log_seq:
                        for r in source.execute(
                            "SELECT DISTINCT device_id, agent, native_id FROM archive_log "
                            "WHERE seq > ? AND seq <= ? AND kind IN ('message', 'run')",
                            (old_log_seq, cur_log_seq),
                        ):
                            dirty_set.add((aliases.get(r[0], r[0]), r[1], r[2]))
                    # Check recent_catalog_changes if still present (catches direct DELETEs/turn-flag updates).
                    cat_rows = []
                    try:
                        cat_rows = source.execute(
                            'SELECT DISTINCT device_id, agent, native_id FROM recent_catalog_changes WHERE seq > ?',
                            (old_cat_seq,),
                        ).fetchall()
                    except sqlite3.OperationalError:
                        cat_rows = []
                    if any(r[0] == '*' for r in cat_rows):
                        need_full = True
                    else:
                        for r in cat_rows:
                            dirty_set.add((aliases.get(r[0], r[0]), r[1], r[2]))
                    if not need_full and cur_log_seq == old_log_seq and cur_cat_seq > old_cat_seq and not cat_rows:
                        # recent_catalog_changes was already pruned by session_catalog while archive_log
                        # did not advance (e.g. direct DELETE or standalone turn-flag update). Rebuild safely.
                        need_full = True
                    elif not need_full and len(dirty_set) > 500:
                        need_full = True
                    elif not need_full:
                        # Cross-agent verified run suppression for Codex.
                        for d, a, n in list(dirty_set):
                            if a != 'codex':
                                origins = [d] + [al for al, can in aliases.items() if can == d]
                                if any(
                                    source.execute(
                                        "SELECT 1 FROM archive_facts WHERE device_id=? AND agent='codex' AND native_id=? LIMIT 1",
                                        (orig, n),
                                    ).fetchone()
                                    for orig in origins
                                ):
                                    dirty_set.add((d, 'codex', n))
                        dirty = dirty_set

            if not need_full and not dirty:
                # Catalog moved only for session/file facts; advance watermarks cheaply without rewriting intervals.
                with closing(_connect(self.path)) as wc:
                    wc.execute('BEGIN IMMEDIATE')
                    wc.execute("INSERT OR REPLACE INTO meta VALUES('seen_catalog_seq', ?)", (str(cur_cat_seq),))
                    wc.execute("INSERT OR REPLACE INTO meta VALUES('seen_log_seq', ?)", (str(cur_log_seq),))
                    wc.execute("INSERT OR REPLACE INTO meta VALUES('seen_max_rowid', ?)", (str(cur_max_rowid),))
                    wc.execute('COMMIT')
                self._last_checked_wm = wm
                return False

            if need_full:
                with closing(_connect(self.path)) as wc:
                    wc.execute("INSERT OR REPLACE INTO meta VALUES('state', 'building')")
                interval_rows, unknown_rows = _compute_for_source(source, aliases, dirty_keys=None)
            else:
                interval_rows, unknown_rows = _compute_for_source(source, aliases, dirty_keys=dirty)

        # Publish atomically in the disposable projection DB.
        new_revision = old_revision + 1
        with closing(_connect(self.path)) as wc:
            wc.execute('BEGIN IMMEDIATE')
            try:
                if need_full:
                    wc.execute('DELETE FROM intervals')
                    wc.execute('DELETE FROM session_unknown_bounds')
                else:
                    wc.executemany(
                        'DELETE FROM intervals WHERE device_id=? AND agent=? AND native_id=?',
                        list(dirty),
                    )
                    wc.executemany(
                        'DELETE FROM session_unknown_bounds WHERE device_id=? AND agent=? AND native_id=?',
                        list(dirty),
                    )
                if interval_rows:
                    wc.executemany(
                        'INSERT INTO intervals(device_id,agent,native_id,start_ts,end_ts,start_iso,end_iso,precision) '
                        'VALUES(?,?,?,?,?,?,?,?)',
                        interval_rows,
                    )
                if unknown_rows:
                    wc.executemany(
                        'INSERT OR REPLACE INTO session_unknown_bounds'
                        '(device_id,agent,native_id,min_at,max_at,unknown_count) VALUES(?,?,?,?,?,?)',
                        unknown_rows,
                    )
                wc.execute('DELETE FROM aliases')
                if aliases:
                    wc.executemany('INSERT INTO aliases VALUES(?,?)', aliases.items())
                wc.executemany('INSERT OR REPLACE INTO meta VALUES(?,?)', [
                    ('source_identity', identity),
                    ('rules_version', RULES_VERSION),
                    ('state', 'ready'),
                    ('seen_catalog_seq', str(cur_cat_seq)),
                    ('seen_log_seq', str(cur_log_seq)),
                    ('seen_max_rowid', str(cur_max_rowid)),
                    ('aliases_json', aliases_json),
                    ('revision', str(new_revision)),
                ])
                wc.execute('COMMIT')
            except BaseException:
                if wc.in_transaction:
                    wc.execute('ROLLBACK')
                raise
            if need_full:
                wc.execute('PRAGMA incremental_vacuum(1000)')

        self._last_checked_wm = wm
        return True

    def query_range(self, start: datetime, end: datetime, *,
                    device_id: str | None = None, agent: str | None = None):
        """Indexed read of overlapping intervals + unknown turn-boundary count."""
        start_ts = start.timestamp()
        end_ts = end.timestamp()
        low_iso = _utc_iso(start - timedelta(seconds=MAX_ESTIMATE_SECONDS + 1))
        high_iso = _utc_iso(end + timedelta(seconds=MAX_ESTIMATE_SECONDS + 1))
        with closing(_connect(self.path, readonly=True)) as c:
            c.execute('BEGIN')
            canonical = device_id
            if device_id is not None:
                row = c.execute('SELECT canonical_id FROM aliases WHERE alias_id=?', (device_id,)).fetchone()
                if row:
                    canonical = row[0]
            where = ['end_ts > ?', 'start_ts < ?']
            params: list = [start_ts, end_ts]
            if canonical is not None:
                where.append('device_id = ?')
                params.append(canonical)
            if agent is not None:
                where.append('agent = ?')
                params.append(agent)
            intervals = [
                {
                    'agent': r['agent'],
                    'native_id': f"{r['device_id']}/{r['native_id']}",
                    'start': _dt(r['start_iso']),
                    'end': _dt(r['end_iso']),
                    'precision': r['precision'],
                }
                for r in c.execute(
                    'SELECT device_id, agent, native_id, start_iso, end_iso, precision '
                    'FROM intervals WHERE ' + ' AND '.join(where),
                    params,
                )
            ]
            u_where = ['max_at >= ?', 'min_at < ?']
            u_params: list = [low_iso, high_iso]
            if canonical is not None:
                u_where.append('device_id = ?')
                u_params.append(canonical)
            unknown_count = c.execute(
                'SELECT COALESCE(SUM(unknown_count), 0) FROM session_unknown_bounds WHERE ' + ' AND '.join(u_where),
                u_params,
            ).fetchone()[0]
        return intervals, int(unknown_count), canonical

    def start(self) -> None:
        if self.thread is not None:
            return
        self.prepare()
        self.enabled = True
        self.thread = Thread(target=self._loop, name='awb-activity-projection', daemon=True)
        self.thread.start()

    def _loop(self) -> None:
        while not self.stop_event.is_set():
            try:
                worked = self.step()
                delay = 0.5 if worked else 2.0
            except Exception:
                delay = 5.0
            self.wake.wait(delay)
            self.wake.clear()

    def stop(self) -> None:
        self.stop_event.set()
        self.wake.set()
        if self.thread:
            self.thread.join(timeout=3)
            self.thread = None


def projection(db) -> ActivityProjection:
    key = str(db.path.resolve())
    with _REGISTRY_LOCK:
        if key not in _REGISTRY:
            _REGISTRY[key] = ActivityProjection(db)
        return _REGISTRY[key]


def ready_projection(db) -> tuple[ActivityProjection, tuple] | None:
    key = str(db.path.resolve())
    with _REGISTRY_LOCK:
        proj = _REGISTRY.get(key)
    if proj is None or not proj.enabled:
        return None
    ver = proj.ready_version()
    if ver is None:
        return None
    return proj, ver


def close(db) -> None:
    key = str(db.path.resolve())
    with _REGISTRY_LOCK:
        proj = _REGISTRY.pop(key, None)
    if proj is not None:
        proj.stop()
