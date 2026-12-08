"""Derived API cost & prompt-cache savings estimator from local model-pricing.json.

Supports schema v1 (flat table) and schema v2 (effective-dated rate snapshots,
provider provenance, long-context tiered pricing, FX conversion, and manual locks).

Never fabricates prices for unpriced models: unpriced tokens are tracked separately
and spend/savings stay None whenever priced_tokens == 0.
"""
from __future__ import annotations

from collections import OrderedDict
from datetime import datetime, timezone
import json
from pathlib import Path
from threading import Lock
from typing import Any

_CACHE: OrderedDict[str, tuple[tuple, dict]] = OrderedDict()
_LOCK = Lock()
_MAX = 16

_DISABLED_NOTE = '未配置本地 model-pricing.json，跳过费用估算。'
_DEFAULT_NOTE = '基于本地 model-pricing.json（支持官网同步与按生效日期版本回溯）做派生层估算，未登记模型不估算、不补 0。'


def _disabled() -> dict:
    return {
        'enabled': False,
        'schema_version': 2,
        'currency': 'USD',
        'fx_usd_to_cny': 7.25,
        'fx_synced_at': None,
        'synced_at': None,
        'sources': [],
        'note': _DISABLED_NOTE,
        'models': {},
        'prefixes': [],
        'history': [],
    }


def _is_num(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0


def _opt_num(value: Any) -> float | None:
    if value is None:
        return None
    return float(value) if _is_num(value) else None


def _opt_int(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)) and value > 0:
        return int(value)
    return None


def _valid_rate(entry: Any) -> dict | None:
    if not isinstance(entry, dict):
        return None
    if not (_is_num(entry.get('input_per_1m'))
            and _is_num(entry.get('cached_input_per_1m'))
            and _is_num(entry.get('output_per_1m'))):
        return None
    cache_write = entry.get('cache_write_per_1m', 0.0)
    if cache_write is None:
        cache_write = 0.0
    if not _is_num(cache_write):
        return None
    rate: dict[str, Any] = {
        'input_per_1m': float(entry['input_per_1m']),
        'cached_input_per_1m': float(entry['cached_input_per_1m']),
        'cache_write_per_1m': float(cache_write),
        'output_per_1m': float(entry['output_per_1m']),
        'tier': entry.get('tier') if isinstance(entry.get('tier'), str) and entry.get('tier') else None,
    }
    lc_threshold = _opt_int(entry.get('long_context_threshold'))
    lc_in = _opt_num(entry.get('long_context_input_per_1m'))
    lc_out = _opt_num(entry.get('long_context_output_per_1m'))
    if lc_threshold and lc_in is not None and lc_out is not None:
        rate['long_context_threshold'] = lc_threshold
        rate['long_context_input_per_1m'] = lc_in
        lc_cached = _opt_num(entry.get('long_context_cached_input_per_1m'))
        rate['long_context_cached_input_per_1m'] = lc_cached if lc_cached is not None else float(entry['cached_input_per_1m'])
        lc_write = _opt_num(entry.get('long_context_cache_write_per_1m'))
        rate['long_context_cache_write_per_1m'] = lc_write if lc_write is not None else float(cache_write)
        rate['long_context_output_per_1m'] = lc_out
    for meta_key in ('source', 'source_url', 'canonical_id', 'effective_from', 'synced_at', 'matched_via'):
        val = entry.get(meta_key)
        if isinstance(val, str) and val:
            rate[meta_key] = val
    if isinstance(entry.get('locked'), bool):
        rate['locked'] = entry['locked']
    return rate


def pricing_path(db) -> Path:
    return db.path.with_name('model-pricing.json')


def pricing_signature(db) -> tuple | None:
    path = pricing_path(db)
    try:
        st = path.stat()
        return (str(path), st.st_mtime_ns, st.st_size)
    except OSError:
        return None


def invalidate_cache(db=None) -> None:
    with _LOCK:
        if db is None:
            _CACHE.clear()
        else:
            _CACHE.pop(str(pricing_path(db)), None)


def load_pricing(db) -> dict:
    path = pricing_path(db)
    key = str(path)
    sig = pricing_signature(db)
    if sig is None:
        with _LOCK:
            _CACHE.pop(key, None)
        return _disabled()
    with _LOCK:
        cached = _CACHE.get(key)
        if cached is not None and cached[0] == sig:
            _CACHE.move_to_end(key)
            return cached[1]
    try:
        raw = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError, TypeError):
        return _disabled()
    if not isinstance(raw, dict):
        return _disabled()

    models: dict[str, dict] = {}
    raw_models = raw.get('models')
    if isinstance(raw_models, dict):
        for name, entry in raw_models.items():
            if isinstance(name, str) and name:
                rate = _valid_rate(entry)
                if rate is not None:
                    models[name] = rate

    prefixes: list[dict] = []
    raw_prefixes = raw.get('prefixes')
    if isinstance(raw_prefixes, list):
        for entry in raw_prefixes:
            if not isinstance(entry, dict):
                continue
            prefix = entry.get('prefix')
            if not isinstance(prefix, str) or not prefix:
                continue
            rate = _valid_rate(entry)
            if rate is not None:
                prefixes.append({'prefix': prefix, **rate})
    prefixes.sort(key=lambda item: len(item['prefix']), reverse=True)

    history: list[dict] = []
    raw_history = raw.get('history')
    if isinstance(raw_history, list):
        for snap in raw_history:
            if not isinstance(snap, dict):
                continue
            eff = snap.get('effective_from')
            if not isinstance(eff, str) or len(eff) < 10:
                continue
            snap_models: dict[str, dict] = {}
            sm = snap.get('models')
            if isinstance(sm, dict):
                for name, entry in sm.items():
                    if isinstance(name, str) and name:
                        r = _valid_rate(entry)
                        if r is not None:
                            snap_models[name] = r
            if snap_models:
                history.append({
                    'effective_from': eff[:10],
                    'synced_at': snap.get('synced_at') if isinstance(snap.get('synced_at'), str) else None,
                    'source': snap.get('source') if isinstance(snap.get('source'), str) else None,
                    'models': snap_models,
                })
    history.sort(key=lambda item: item['effective_from'])

    currency = raw.get('currency') if isinstance(raw.get('currency'), str) and raw.get('currency') else 'USD'
    note = raw.get('note') if isinstance(raw.get('note'), str) and raw.get('note') else _DEFAULT_NOTE
    fx = _opt_num(raw.get('fx_usd_to_cny'))
    if fx is None or fx <= 0:
        fx = 7.25
    parsed = {
        'enabled': bool(models or prefixes or history),
        'schema_version': int(raw.get('schema_version') or 1),
        'currency': currency,
        'fx_usd_to_cny': round(fx, 4),
        'fx_synced_at': raw.get('fx_synced_at') if isinstance(raw.get('fx_synced_at'), str) else None,
        'synced_at': raw.get('synced_at') if isinstance(raw.get('synced_at'), str) else None,
        'sources': [s for s in (raw.get('sources') or []) if isinstance(s, str)],
        'note': note if (models or prefixes or history) else _DISABLED_NOTE,
        'models': models,
        'prefixes': prefixes,
        'history': history,
    }
    with _LOCK:
        _CACHE[key] = (sig, parsed)
        _CACHE.move_to_end(key)
        while len(_CACHE) > _MAX:
            _CACHE.popitem(last=False)
    return parsed


def _lookup_prefix(pricing: dict, model_name: str) -> dict | None:
    prefixes = pricing.get('prefixes')
    if isinstance(prefixes, list):
        best = None
        best_len = 0
        for entry in prefixes:
            if not isinstance(entry, dict):
                continue
            prefix = entry.get('prefix')
            if isinstance(prefix, str) and prefix and model_name.startswith(prefix) and len(prefix) > best_len:
                best = entry
                best_len = len(prefix)
        if best is not None:
            return best
    return None


def lookup(pricing: dict | None, model_name: str | None) -> dict | None:
    if not isinstance(pricing, dict) or pricing.get('enabled') is False:
        return None
    if not isinstance(model_name, str) or not model_name:
        return None
    models = pricing.get('models')
    if isinstance(models, dict) and model_name in models:
        return models[model_name]
    return _lookup_prefix(pricing, model_name)


def lookup_at(pricing: dict | None, model_name: str | None, effective_date: str | None) -> dict | None:
    """Resolve the model rate in effect on `effective_date` (YYYY-MM-DD).

    1. If effective_date is omitted or no history exists, returns current rate.
    2. Searches dated snapshots for the latest snapshot with `effective_from <= effective_date`
       containing `model_name`.
    3. If `effective_date` predates all snapshots containing `model_name`, falls back to the
       earliest recorded rate for `model_name` (never drops historical coverage), then current
       `models`, then `prefixes`.
    """
    if not isinstance(pricing, dict) or pricing.get('enabled') is False:
        return None
    if not isinstance(model_name, str) or not model_name:
        return None
    if not effective_date or not isinstance(effective_date, str):
        return lookup(pricing, model_name)
    day_key = effective_date[:10]
    models = pricing.get('models') or {}
    current = models.get(model_name)
    history = pricing.get('history') or []

    # Check if current rate is valid for day_key or if an older dated snapshot applies.
    best_at: dict | None = None
    earliest: dict | None = None
    for snap in history:
        snap_rate = (snap.get('models') or {}).get(model_name)
        if snap_rate is None:
            continue
        if earliest is None:
            earliest = snap_rate
        if snap['effective_from'] <= day_key:
            best_at = snap_rate
    if current is not None:
        cur_eff = current.get('effective_from')
        if not cur_eff or cur_eff <= day_key:
            # Current entry is in effect on day_key (and includes latest manual edits / lock).
            if best_at is None or not cur_eff or cur_eff >= (best_at.get('effective_from') or ''):
                return current
    if best_at is not None:
        return best_at
    if earliest is not None:
        return earliest
    if current is not None:
        return current
    return _lookup_prefix(pricing, model_name)


def estimate_row_raw(rate: dict, fresh_input: int, cached_input: int,
                     cache_write: int, output: int,
                     *, request_prompt_tokens: int | None = None) -> tuple[float, float, float]:
    fresh = max(0, int(fresh_input or 0))
    cached = max(0, int(cached_input or 0))
    write = max(0, int(cache_write or 0))
    out = max(0, int(output or 0))

    threshold = rate.get('long_context_threshold')
    use_long = (
        request_prompt_tokens is not None
        and isinstance(threshold, int)
        and threshold > 0
        and request_prompt_tokens > threshold
        and 'long_context_input_per_1m' in rate
        and 'long_context_output_per_1m' in rate
    )
    if use_long:
        in_rate = float(rate['long_context_input_per_1m'])
        cached_rate = float(rate.get('long_context_cached_input_per_1m', rate['cached_input_per_1m']))
        write_rate = float(rate.get('long_context_cache_write_per_1m', rate.get('cache_write_per_1m', 0) or 0))
        out_rate = float(rate['long_context_output_per_1m'])
    else:
        in_rate = float(rate['input_per_1m'])
        cached_rate = float(rate['cached_input_per_1m'])
        write_rate = float(rate.get('cache_write_per_1m', 0) or 0)
        out_rate = float(rate['output_per_1m'])

    spend = (fresh * in_rate + cached * cached_rate + write * write_rate + out * out_rate) / 1_000_000.0
    without_cache = ((fresh + cached) * in_rate + out * out_rate) / 1_000_000.0
    savings = max(0.0, without_cache - spend)
    return spend, without_cache, savings


def estimate_row(rate: dict, fresh_input: int, cached_input: int,
                 cache_write: int, output: int,
                 *, request_prompt_tokens: int | None = None) -> dict:
    spend, without_cache, savings = estimate_row_raw(
        rate, fresh_input, cached_input, cache_write, output,
        request_prompt_tokens=request_prompt_tokens,
    )
    return {
        'estimated_spend_usd': round(spend, 4),
        'without_cache_usd': round(without_cache, 4),
        'cache_savings_usd': round(savings, 4),
    }


def _rate_core_tuple(rate: dict) -> tuple:
    return (
        round(float(rate['input_per_1m']), 6),
        round(float(rate['cached_input_per_1m']), 6),
        round(float(rate.get('cache_write_per_1m', 0.0) or 0.0), 6),
        round(float(rate['output_per_1m']), 6),
        rate.get('long_context_threshold'),
        round(float(rate['long_context_input_per_1m']), 6) if rate.get('long_context_input_per_1m') is not None else None,
        round(float(rate['long_context_output_per_1m']), 6) if rate.get('long_context_output_per_1m') is not None else None,
    )


def save_pricing(db, payload: dict) -> dict:
    path = pricing_path(db)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix('.json.tmp')
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    tmp.replace(path)
    invalidate_cache(db)
    return load_pricing(db)


def record_history_snapshot(raw_doc: dict, effective_from: str, synced_at: str,
                            source: str, changed_models: dict[str, dict]) -> None:
    """Append or merge changed model rates into the dated history list."""
    if not changed_models:
        return
    history = raw_doc.setdefault('history', [])
    if not isinstance(history, list):
        history = []
        raw_doc['history'] = history
    existing = next((s for s in history if isinstance(s, dict) and s.get('effective_from') == effective_from), None)
    if existing is None:
        history.append({
            'effective_from': effective_from,
            'synced_at': synced_at,
            'source': source,
            'models': {k: dict(v) for k, v in sorted(changed_models.items())},
        })
    else:
        existing['synced_at'] = synced_at
        if source and not existing.get('source'):
            existing['source'] = source
        models_map = existing.setdefault('models', {})
        for k, v in changed_models.items():
            models_map[k] = dict(v)
    history.sort(key=lambda item: str(item.get('effective_from', '')))


def read_raw_pricing(db) -> dict:
    path = pricing_path(db)
    if path.is_file():
        try:
            data = json.loads(path.read_text(encoding='utf-8'))
            if isinstance(data, dict):
                return data
        except (OSError, ValueError, TypeError):
            pass
    return {
        'schema_version': 2,
        'currency': 'USD',
        'fx_usd_to_cny': 7.25,
        'note': _DEFAULT_NOTE,
        'models': {},
        'prefixes': [],
        'history': [],
    }


def upsert_manual_rate(db, model_name: str, entry: dict, *, effective_from: str | None = None) -> dict:
    if not isinstance(model_name, str) or not model_name.strip():
        raise ValueError('Invalid model name')
    model_name = model_name.strip()
    now_dt = datetime.now(timezone.utc)
    now_iso = now_dt.isoformat()
    eff = (effective_from or now_dt.astimezone().date().isoformat())[:10]
    validated = _valid_rate({
        **entry,
        'source': 'manual',
        'effective_from': eff,
        'synced_at': now_iso,
        'locked': bool(entry.get('locked', True)),
        'matched_via': 'manual',
    })
    if validated is None:
        raise ValueError('Invalid pricing rates: input_per_1m, cached_input_per_1m, output_per_1m must be non-negative numbers')
    raw = read_raw_pricing(db)
    raw['schema_version'] = 2
    models = raw.setdefault('models', {})
    if not isinstance(models, dict):
        models = {}
        raw['models'] = models
    models[model_name] = validated
    record_history_snapshot(raw, eff, now_iso, 'manual', {model_name: validated})
    return save_pricing(db, raw)


def delete_manual_rate(db, model_name: str) -> dict:
    raw = read_raw_pricing(db)
    models = raw.get('models')
    if isinstance(models, dict) and model_name in models:
        del models[model_name]
    history = raw.get('history')
    if isinstance(history, list):
        pruned_history = []
        for snap in history:
            if not isinstance(snap, dict):
                continue
            snap_models = snap.get('models')
            if isinstance(snap_models, dict) and model_name in snap_models:
                entry = snap_models.get(model_name)
                entry_source = entry.get('source') if isinstance(entry, dict) else None
                if entry_source == 'manual' or (entry_source is None and snap.get('source') == 'manual'):
                    del snap_models[model_name]
            if isinstance(snap_models, dict) and snap_models:
                pruned_history.append(snap)
        raw['history'] = pruned_history
    return save_pricing(db, raw)
