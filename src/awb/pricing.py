"""Derived API cost & prompt-cache savings estimator from local model-pricing.json.

Never fabricates prices for unpriced models: unpriced tokens are tracked separately
and spend/savings stay None whenever priced_tokens == 0.
"""
from __future__ import annotations

from collections import OrderedDict
import json
from threading import Lock

_CACHE: OrderedDict[str, tuple[tuple, dict]] = OrderedDict()
_LOCK = Lock()
_MAX = 16

_DISABLED_NOTE = '未配置本地 model-pricing.json，跳过费用估算。'
_DEFAULT_NOTE = '仅基于本地 model-pricing.json 的参考 API 单价做派生层估算，未登记模型不估算、不补 0。'


def _disabled() -> dict:
    return {
        'enabled': False,
        'currency': 'USD',
        'note': _DISABLED_NOTE,
        'models': {},
        'prefixes': [],
    }


def _is_num(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0


def _valid_rate(entry) -> dict | None:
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
    tier = entry.get('tier')
    return {
        'input_per_1m': float(entry['input_per_1m']),
        'cached_input_per_1m': float(entry['cached_input_per_1m']),
        'cache_write_per_1m': float(cache_write),
        'output_per_1m': float(entry['output_per_1m']),
        'tier': tier if isinstance(tier, str) and tier else None,
    }


def pricing_signature(db) -> tuple | None:
    path = db.path.with_name('model-pricing.json')
    try:
        st = path.stat()
        return (str(path), st.st_mtime_ns, st.st_size)
    except OSError:
        return None


def load_pricing(db) -> dict:
    path = db.path.with_name('model-pricing.json')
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

    currency = raw.get('currency') if isinstance(raw.get('currency'), str) and raw.get('currency') else 'USD'
    note = raw.get('note') if isinstance(raw.get('note'), str) and raw.get('note') else _DEFAULT_NOTE
    parsed = {
        'enabled': bool(models or prefixes),
        'currency': currency,
        'note': note if (models or prefixes) else _DISABLED_NOTE,
        'models': models,
        'prefixes': prefixes,
    }
    with _LOCK:
        _CACHE[key] = (sig, parsed)
        _CACHE.move_to_end(key)
        while len(_CACHE) > _MAX:
            _CACHE.popitem(last=False)
    return parsed


def lookup(pricing: dict | None, model_name: str | None) -> dict | None:
    if not isinstance(pricing, dict) or pricing.get('enabled') is False:
        return None
    if not isinstance(model_name, str) or not model_name:
        return None
    models = pricing.get('models')
    if isinstance(models, dict) and model_name in models:
        return models[model_name]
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


def estimate_row_raw(rate: dict, fresh_input: int, cached_input: int,
                     cache_write: int, output: int) -> tuple[float, float, float]:
    fresh = max(0, int(fresh_input or 0))
    cached = max(0, int(cached_input or 0))
    write = max(0, int(cache_write or 0))
    out = max(0, int(output or 0))
    in_rate = float(rate['input_per_1m'])
    cached_rate = float(rate['cached_input_per_1m'])
    write_rate = float(rate.get('cache_write_per_1m', 0) or 0)
    out_rate = float(rate['output_per_1m'])
    spend = (fresh * in_rate + cached * cached_rate + write * write_rate + out * out_rate) / 1_000_000.0
    without_cache = ((fresh + cached) * in_rate + out * out_rate) / 1_000_000.0
    savings = max(0.0, without_cache - spend)
    return spend, without_cache, savings


def estimate_row(rate: dict, fresh_input: int, cached_input: int,
                 cache_write: int, output: int) -> dict:
    spend, without_cache, savings = estimate_row_raw(rate, fresh_input, cached_input, cache_write, output)
    return {
        'estimated_spend_usd': round(spend, 4),
        'without_cache_usd': round(without_cache, 4),
        'cache_savings_usd': round(savings, 4),
    }
