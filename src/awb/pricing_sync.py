"""Multi-source official public pricing & USD->CNY FX sync engine.

Fetches authoritative public model pricing from:
  1. Primary: models.dev (prioritizing official first-party provider keys)
  2. Secondary fallback: LiteLLM model_prices_and_context_window.json
  3. Tertiary fallback: OpenRouter /api/v1/models
  4. FX rate: open.er-api.com USD->CNY

Preserves manual locks (`locked=True`), existing prefix rules, and dated rate
history snapshots (schema v2) so historical cost calculations remain stable.
"""
from __future__ import annotations

from collections import OrderedDict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Lock
import time
from typing import Any, Callable
from zoneinfo import ZoneInfo

import httpx

from . import pricing as pricing_mod

MODELS_DEV_URL = 'https://models.dev/api.json'
LITELLM_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'
OPENROUTER_URL = 'https://openrouter.ai/api/v1/models'
FX_URL = 'https://open.er-api.com/v6/latest/USD'

LITELLM_DOC_URL = 'https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json'

OFFICIAL_PROVIDERS: tuple[str, ...] = (
    'google',
    'openai',
    'anthropic',
    'deepseek',
    'xiaomi',
    'zhipuai',
    'xai',
    'alibaba',
    'qwen',
    'opencode',
    'opencode-go',
)

LITELLM_PREFERRED_PREFIXES: tuple[str, ...] = (
    '',
    'gemini/',
    'openai/',
    'anthropic/',
    'deepseek/',
    'xai/',
)

# Known effort / window / tier suffixes stripped iteratively ONLY AFTER exact match fails.
# Note: '-ultraspeed' is intentionally NOT included because models like
# 'xiaomi/mimo-v2.6-pro-ultraspeed' carry distinct official pricing.
NORMALIZE_SUFFIXES: tuple[str, ...] = (
    '-high',
    '-medium',
    '-low',
    '-minimal',
    '-900k',
    '-tiered',
    '-thinking',
    '-preview',
)

_HTTP_TIMEOUT = 15.0
_HTTP_RETRIES = 2
_HTTP_HEADERS = {
    'User-Agent': 'AgentWorkbench-PricingSync/2.0',
    'Accept': 'application/json',
}

_DB_MODELS_CACHE: OrderedDict[str, tuple[tuple, list[str]]] = OrderedDict()
_DB_MODELS_LOCK = Lock()
_DB_MODELS_MAX = 16


def _is_nonneg_num(value: Any) -> bool:
    if isinstance(value, bool):
        return False
    if isinstance(value, (int, float)):
        return value >= 0 and value == value and value != float('inf')
    if isinstance(value, str):
        try:
            f = float(value)
            return f >= 0 and f == f and f != float('inf')
        except ValueError:
            return False
    return False


def _to_float(value: Any) -> float | None:
    if not _is_nonneg_num(value):
        return None
    return float(value)


def _round_rate(val: float) -> float:
    return round(float(val), 8)


def _fetch_json(url: str, *, timeout: float = _HTTP_TIMEOUT, retries: int = _HTTP_RETRIES) -> Any:
    last_err: Exception | None = None
    for attempt in range(retries + 1):
        try:
            with httpx.Client(timeout=timeout, follow_redirects=True, headers=_HTTP_HEADERS) as client:
                resp = client.get(url)
                resp.raise_for_status()
                return resp.json()
        except Exception as exc:
            last_err = exc
            if attempt < retries:
                time.sleep(0.35 * (attempt + 1))
    assert last_err is not None
    raise last_err


def _db_file_sig(path: Path) -> tuple:
    parts = []
    for candidate in (path, Path(f'{path}-wal')):
        try:
            st = candidate.stat()
            parts.append((st.st_mtime_ns, st.st_size))
        except OSError:
            parts.append(None)
    return tuple(parts)


def discover_db_models(db) -> list[str]:
    """Return sorted distinct non-empty model names observed in db (ignoring 'unknown')."""
    db_path = db.path.resolve()
    key = str(db_path)
    file_sig = _db_file_sig(db_path)

    with db.read() as conn:
        tables = {
            r[0]
            for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('usage_observations', 'archive_facts')"
            )
        }
        max_obs = 0
        max_facts = 0
        if 'usage_observations' in tables:
            max_obs = conn.execute('SELECT COALESCE(MAX(rowid), 0) FROM usage_observations').fetchone()[0]
        if 'archive_facts' in tables:
            max_facts = conn.execute('SELECT COALESCE(MAX(rowid), 0) FROM archive_facts').fetchone()[0]

        cache_sig = (file_sig, max_obs, max_facts)
        with _DB_MODELS_LOCK:
            cached = _DB_MODELS_CACHE.get(key)
            if cached is not None and cached[0] == cache_sig:
                _DB_MODELS_CACHE.move_to_end(key)
                return list(cached[1])

        found: set[str] = set()
        if 'usage_observations' in tables:
            for (m,) in conn.execute(
                "SELECT DISTINCT model FROM usage_observations WHERE model IS NOT NULL AND model != ''"
            ):
                if isinstance(m, str):
                    cleaned = m.strip()
                    if cleaned and cleaned.lower() != 'unknown':
                        found.add(cleaned)
        if 'archive_facts' in tables:
            for (m,) in conn.execute(
                "SELECT DISTINCT json_extract(awb_payload_text(payload_json), '$.model') "
                "FROM archive_facts WHERE kind = 'usage'"
            ):
                if isinstance(m, str):
                    cleaned = m.strip()
                    if cleaned and cleaned.lower() != 'unknown':
                        found.add(cleaned)

    result = sorted(found)
    with _DB_MODELS_LOCK:
        _DB_MODELS_CACHE[key] = (cache_sig, result)
        _DB_MODELS_CACHE.move_to_end(key)
        while len(_DB_MODELS_CACHE) > _DB_MODELS_MAX:
            _DB_MODELS_CACHE.popitem(last=False)
    return list(result)


def _extract_models_dev_rate(provider_id: str, provider_info: dict, model_id: str, model_obj: dict) -> dict | None:
    cost = model_obj.get('cost')
    if not isinstance(cost, dict):
        return None
    inp = _to_float(cost.get('input'))
    out = _to_float(cost.get('output'))
    if inp is None or out is None:
        return None
    cache_read = _to_float(cost.get('cache_read'))
    if cache_read is None:
        cache_read = inp
    cache_write = _to_float(cost.get('cache_write'))
    if cache_write is None:
        cache_write = 0.0

    provider_name = provider_info.get('name') if isinstance(provider_info.get('name'), str) and provider_info.get('name') else provider_id
    doc_url = provider_info.get('doc') if isinstance(provider_info.get('doc'), str) and provider_info.get('doc') else 'https://models.dev'
    is_free = (inp == 0.0 and out == 0.0)
    tier = 'Free Tier' if is_free else f'{provider_name} Official'

    entry: dict[str, Any] = {
        'input_per_1m': _round_rate(inp),
        'cached_input_per_1m': _round_rate(cache_read),
        'cache_write_per_1m': _round_rate(cache_write),
        'output_per_1m': _round_rate(out),
        'tier': tier,
        'source': 'models.dev',
        'source_url': doc_url,
        'canonical_id': f'{provider_id}/{model_id}',
    }

    # Long-context tier extraction: prefer explicit `cost.tiers` (type == 'context'),
    # then fallback to `cost.context_over_200k`.
    lc_threshold: int | None = None
    lc_data: dict | None = None
    tiers = cost.get('tiers')
    if isinstance(tiers, list):
        ctx_tiers: list[tuple[int, dict]] = []
        for t in tiers:
            if not isinstance(t, dict):
                continue
            t_meta = t.get('tier')
            if isinstance(t_meta, dict) and t_meta.get('type') == 'context':
                size = t_meta.get('size')
                if isinstance(size, (int, float)) and not isinstance(size, bool) and size > 0:
                    if _to_float(t.get('input')) is not None and _to_float(t.get('output')) is not None:
                        ctx_tiers.append((int(size), t))
        if ctx_tiers:
            ctx_tiers.sort(key=lambda pair: pair[0])
            lc_threshold, lc_data = ctx_tiers[0]

    if lc_data is None:
        over_200k = cost.get('context_over_200k')
        if isinstance(over_200k, dict):
            if _to_float(over_200k.get('input')) is not None and _to_float(over_200k.get('output')) is not None:
                lc_threshold = 200_000
                lc_data = over_200k

    if lc_threshold is not None and lc_data is not None:
        lc_in = _to_float(lc_data.get('input'))
        lc_out = _to_float(lc_data.get('output'))
        if lc_in is not None and lc_out is not None:
            lc_cr = _to_float(lc_data.get('cache_read'))
            lc_cw = _to_float(lc_data.get('cache_write'))
            entry['long_context_threshold'] = lc_threshold
            entry['long_context_input_per_1m'] = _round_rate(lc_in)
            entry['long_context_cached_input_per_1m'] = _round_rate(lc_cr if lc_cr is not None else cache_read)
            entry['long_context_cache_write_per_1m'] = _round_rate(lc_cw if lc_cw is not None else cache_write)
            entry['long_context_output_per_1m'] = _round_rate(lc_out)

    return entry


def _build_models_dev_index(payload: Any) -> dict[str, dict]:
    """Build case-insensitive index from models.dev prioritizing OFFICIAL_PROVIDERS."""
    if not isinstance(payload, dict):
        return {}
    index: dict[str, dict] = {}
    for provider_id in OFFICIAL_PROVIDERS:
        provider_info = payload.get(provider_id)
        if not isinstance(provider_info, dict):
            continue
        models_map = provider_info.get('models')
        if not isinstance(models_map, dict):
            continue
        for model_id, model_obj in models_map.items():
            if not isinstance(model_id, str) or not isinstance(model_obj, dict):
                continue
            rate = _extract_models_dev_rate(provider_id, provider_info, model_id, model_obj)
            if rate is None:
                continue
            lower_id = model_id.lower()
            index.setdefault(lower_id, rate)
            if '/' not in model_id:
                index.setdefault(f'{provider_id}/{lower_id}', rate)
    return index


def _extract_litellm_rate(key: str, entry: dict) -> dict | None:
    inp_tok = _to_float(entry.get('input_cost_per_token'))
    out_tok = _to_float(entry.get('output_cost_per_token'))
    if inp_tok is None or out_tok is None:
        return None
    inp = inp_tok * 1_000_000.0
    out = out_tok * 1_000_000.0

    cr_tok = _to_float(entry.get('cache_read_input_token_cost'))
    cache_read = (cr_tok * 1_000_000.0) if cr_tok is not None else inp

    cw_tok = _to_float(entry.get('cache_creation_input_token_cost'))
    cache_write = (cw_tok * 1_000_000.0) if cw_tok is not None else 0.0

    provider = entry.get('litellm_provider')
    is_free = (inp == 0.0 and out == 0.0)
    tier = 'Free Tier' if is_free else (f'{provider} (LiteLLM)' if isinstance(provider, str) and provider else 'LiteLLM Reference')

    rate: dict[str, Any] = {
        'input_per_1m': _round_rate(inp),
        'cached_input_per_1m': _round_rate(cache_read),
        'cache_write_per_1m': _round_rate(cache_write),
        'output_per_1m': _round_rate(out),
        'tier': tier,
        'source': 'litellm',
        'source_url': LITELLM_DOC_URL,
        'canonical_id': key,
    }

    lc_in_tok = _to_float(entry.get('input_cost_per_token_above_200k_tokens'))
    lc_out_tok = _to_float(entry.get('output_cost_per_token_above_200k_tokens'))
    if lc_in_tok is not None and lc_out_tok is not None:
        lc_cr_tok = _to_float(entry.get('cache_read_input_token_cost_above_200k_tokens'))
        lc_cw_tok = _to_float(entry.get('cache_creation_input_token_cost_above_200k_tokens'))
        rate['long_context_threshold'] = 200_000
        rate['long_context_input_per_1m'] = _round_rate(lc_in_tok * 1_000_000.0)
        rate['long_context_cached_input_per_1m'] = _round_rate(
            (lc_cr_tok * 1_000_000.0) if lc_cr_tok is not None else cache_read
        )
        rate['long_context_cache_write_per_1m'] = _round_rate(
            (lc_cw_tok * 1_000_000.0) if lc_cw_tok is not None else cache_write
        )
        rate['long_context_output_per_1m'] = _round_rate(lc_out_tok * 1_000_000.0)

    return rate


def _build_litellm_index(payload: Any) -> dict[str, dict]:
    """Build case-insensitive index from LiteLLM preferring bare & official prefixes."""
    if not isinstance(payload, dict):
        return {}
    raw_lower: dict[str, tuple[str, dict]] = {}
    for k, v in payload.items():
        if isinstance(k, str) and isinstance(v, dict) and k != 'sample_spec':
            raw_lower.setdefault(k.lower(), (k, v))

    index: dict[str, dict] = {}
    # Store direct entries (by full lower key) and also register stripped keys for preferred prefixes
    # in priority order so lookup of bare names finds direct/official vendor entries first.
    for pref in LITELLM_PREFERRED_PREFIXES:
        for lower_k, (orig_k, entry) in raw_lower.items():
            if pref == '':
                if '/' in lower_k:
                    continue
                target_key = lower_k
            else:
                if not lower_k.startswith(pref):
                    continue
                target_key = lower_k[len(pref):]
            if not target_key or '/' in target_key:
                continue
            rate = _extract_litellm_rate(orig_k, entry)
            if rate is None:
                continue
            index.setdefault(target_key, rate)
            index.setdefault(lower_k, rate)

    # Also allow exact lookup of slash-qualified keys (e.g. 'nous/welcome' or 'openai/gpt-4o')
    for lower_k, (orig_k, entry) in raw_lower.items():
        if lower_k in index:
            continue
        if '/' in lower_k:
            rate = _extract_litellm_rate(orig_k, entry)
            if rate is not None:
                index.setdefault(lower_k, rate)

    return index


def _extract_openrouter_rate(model_obj: dict) -> dict | None:
    mid = model_obj.get('id')
    p = model_obj.get('pricing')
    if not isinstance(mid, str) or not mid or not isinstance(p, dict):
        return None
    # Skip batch / extended / router / tilde synthetic variants
    if mid.startswith('~') or any(tag in mid for tag in (':batch', ':extended', ':nitro', ':floor')):
        return None
    prompt_tok = _to_float(p.get('prompt'))
    comp_tok = _to_float(p.get('completion'))
    if prompt_tok is None or comp_tok is None:
        return None
    inp = prompt_tok * 1_000_000.0
    out = comp_tok * 1_000_000.0

    cr_tok = _to_float(p.get('input_cache_read'))
    cache_read = (cr_tok * 1_000_000.0) if cr_tok is not None else inp

    cw_tok = _to_float(p.get('input_cache_write'))
    cache_write = (cw_tok * 1_000_000.0) if cw_tok is not None else 0.0

    is_free = (inp == 0.0 and out == 0.0)
    rate: dict[str, Any] = {
        'input_per_1m': _round_rate(inp),
        'cached_input_per_1m': _round_rate(cache_read),
        'cache_write_per_1m': _round_rate(cache_write),
        'output_per_1m': _round_rate(out),
        'tier': 'Free Tier' if is_free else 'OpenRouter Reference',
        'source': 'openrouter',
        'source_url': f'https://openrouter.ai/{mid}',
        'canonical_id': mid,
    }

    # Optional long-context overrides (e.g., min_prompt_tokens)
    overrides = p.get('overrides')
    if isinstance(overrides, list):
        ctx_overrides: list[tuple[int, dict]] = []
        for ov in overrides:
            if not isinstance(ov, dict):
                continue
            mpt = ov.get('min_prompt_tokens')
            if isinstance(mpt, (int, float)) and not isinstance(mpt, bool) and mpt > 0:
                if _to_float(ov.get('prompt')) is not None and _to_float(ov.get('completion')) is not None:
                    ctx_overrides.append((int(mpt), ov))
        if ctx_overrides:
            ctx_overrides.sort(key=lambda pair: pair[0])
            thr, ov = ctx_overrides[0]
            lc_in = _to_float(ov.get('prompt'))
            lc_out = _to_float(ov.get('completion'))
            if lc_in is not None and lc_out is not None:
                lc_cr = _to_float(ov.get('input_cache_read'))
                lc_cw = _to_float(ov.get('input_cache_write'))
                rate['long_context_threshold'] = thr
                rate['long_context_input_per_1m'] = _round_rate(lc_in * 1_000_000.0)
                rate['long_context_cached_input_per_1m'] = _round_rate(
                    (lc_cr * 1_000_000.0) if lc_cr is not None else cache_read
                )
                rate['long_context_cache_write_per_1m'] = _round_rate(
                    (lc_cw * 1_000_000.0) if lc_cw is not None else cache_write
                )
                rate['long_context_output_per_1m'] = _round_rate(lc_out * 1_000_000.0)

    return rate


def _build_openrouter_index(payload: Any) -> dict[str, dict]:
    items = payload.get('data') if isinstance(payload, dict) else payload
    if not isinstance(items, list):
        return {}
    index: dict[str, dict] = {}
    # First pass: exact IDs (vendor/model)
    parsed: list[tuple[str, dict]] = []
    for obj in items:
        if not isinstance(obj, dict):
            continue
        rate = _extract_openrouter_rate(obj)
        if rate is None:
            continue
        mid = str(rate['canonical_id'])
        parsed.append((mid, rate))
        index.setdefault(mid.lower(), rate)
    # Second pass: bare suffix after '/'
    for mid, rate in parsed:
        if '/' in mid:
            bare = mid.split('/', 1)[1].lower()
            index.setdefault(bare, rate)
    return index


def _normalized_candidates(model_name: str) -> list[str]:
    """Generate suffix-stripped candidates iteratively (excluding original name)."""
    candidates: list[str] = []
    seen = {model_name}
    current = model_name
    while True:
        stripped_any = False
        for suf in NORMALIZE_SUFFIXES:
            if current.endswith(suf) and len(current) > len(suf):
                nxt = current[:-len(suf)]
                if nxt not in seen:
                    seen.add(nxt)
                    candidates.append(nxt)
                current = nxt
                stripped_any = True
                break
        if not stripped_any:
            break
    return candidates


def _match_model(
    model_name: str,
    md_index: dict[str, dict],
    ll_index: dict[str, dict],
    or_index: dict[str, dict],
) -> tuple[dict, str] | None:
    """Match a model: exact match across all 3 sources BEFORE suffix normalization."""
    exact_key = model_name.lower()
    for idx in (md_index, ll_index, or_index):
        if exact_key in idx:
            return dict(idx[exact_key]), 'exact'

    for candidate in _normalized_candidates(model_name):
        cand_key = candidate.lower()
        for idx in (md_index, ll_index, or_index):
            if cand_key in idx:
                return dict(idx[cand_key]), f'normalized:{candidate}'

    return None


def _is_zero_free_entry(entry: Any) -> bool:
    if not isinstance(entry, dict):
        return False
    return (
        _to_float(entry.get('input_per_1m')) == 0.0
        and _to_float(entry.get('output_per_1m')) == 0.0
    )


def _rate_summary(rate: dict) -> dict:
    summary = {
        'input_per_1m': rate.get('input_per_1m'),
        'cached_input_per_1m': rate.get('cached_input_per_1m'),
        'cache_write_per_1m': rate.get('cache_write_per_1m', 0.0),
        'output_per_1m': rate.get('output_per_1m'),
    }
    if rate.get('long_context_threshold') is not None:
        summary['long_context_threshold'] = rate.get('long_context_threshold')
        summary['long_context_input_per_1m'] = rate.get('long_context_input_per_1m')
        summary['long_context_output_per_1m'] = rate.get('long_context_output_per_1m')
    return summary


def _seed_v1_history_if_needed(db, raw: dict, today_local: str, now_iso: str) -> str | None:
    """If existing pricing doc is v1 (no history) with pre-sync models, seed an initial snapshot."""
    existing_history = raw.get('history')
    existing_models = raw.get('models')
    if isinstance(existing_history, list) and len(existing_history) > 0:
        return None
    if not isinstance(existing_models, dict) or not existing_models:
        return None

    valid_existing: dict[str, dict] = {}
    for m_name, entry in existing_models.items():
        if isinstance(m_name, str) and m_name:
            valid = pricing_mod._valid_rate(entry)
            if valid is not None:
                valid_existing[m_name] = valid
    if not valid_existing:
        return None

    # Pick a baseline date strictly earlier than today_local so historical lookups
    # before today resolve to pre-sync rates while today onward resolves to newly synced rates.
    today_dt = datetime.fromisoformat(today_local).date()
    baseline_date = (today_dt - timedelta(days=1)).isoformat()
    path = pricing_mod.pricing_path(db)
    try:
        st = path.stat()
        mtime_day = datetime.fromtimestamp(st.st_mtime, timezone.utc).date().isoformat()
        if mtime_day < today_local:
            baseline_date = mtime_day
    except OSError:
        pass

    seeded_models: dict[str, dict] = {}
    for m_name, rate in valid_existing.items():
        item = dict(rate)
        item.setdefault('effective_from', baseline_date)
        item.setdefault('source', 'legacy')
        seeded_models[m_name] = item

    pricing_mod.record_history_snapshot(raw, baseline_date, now_iso, 'legacy_v1_seed', seeded_models)
    return baseline_date


def sync_official_pricing(
    db,
    *,
    tz: str = 'Asia/Hong_Kong',
    fetchers: dict[str, Callable[[], Any]] | None = None,
) -> dict:
    """Sync model pricing from official public catalogs and USD->CNY FX rate.

    `fetchers` may be injected for deterministic unit tests with optional keys:
      'models_dev' (or 'models.dev'), 'litellm', 'openrouter', 'fx'.
    When `fetchers` is provided, only keys present in `fetchers` are invoked (no live HTTP).
    """
    zone = ZoneInfo(tz)
    now_utc = datetime.now(timezone.utc)
    now_iso = now_utc.isoformat()
    today_local = now_utc.astimezone(zone).date().isoformat()

    raw = pricing_mod.read_raw_pricing(db)
    existing_fx = pricing_mod._opt_num(raw.get('fx_usd_to_cny'))
    if existing_fx is None or existing_fx <= 0:
        existing_fx = 7.25
    existing_fx_synced = raw.get('fx_synced_at') if isinstance(raw.get('fx_synced_at'), str) else None

    # Resolve fetchers
    if fetchers is None:
        active_fetchers: dict[str, Callable[[], Any] | None] = {
            'models_dev': lambda: _fetch_json(MODELS_DEV_URL),
            'litellm': lambda: _fetch_json(LITELLM_URL),
            'openrouter': lambda: _fetch_json(OPENROUTER_URL),
            'fx': lambda: _fetch_json(FX_URL),
        }
    else:
        norm_fetchers = dict(fetchers)
        if 'models.dev' in norm_fetchers and 'models_dev' not in norm_fetchers:
            norm_fetchers['models_dev'] = norm_fetchers['models.dev']
        active_fetchers = {
            'models_dev': norm_fetchers.get('models_dev'),
            'litellm': norm_fetchers.get('litellm'),
            'openrouter': norm_fetchers.get('openrouter'),
            'fx': norm_fetchers.get('fx'),
        }

    sources_used: list[str] = []
    source_errors: dict[str, str] = {}

    md_index: dict[str, dict] = {}
    ll_index: dict[str, dict] = {}
    or_index: dict[str, dict] = {}

    # 1. models.dev
    if active_fetchers['models_dev'] is not None:
        try:
            payload = active_fetchers['models_dev']()
            md_index = _build_models_dev_index(payload)
            sources_used.append('models.dev')
        except Exception as exc:
            source_errors['models.dev'] = str(exc)

    # 2. LiteLLM
    if active_fetchers['litellm'] is not None:
        try:
            payload = active_fetchers['litellm']()
            ll_index = _build_litellm_index(payload)
            sources_used.append('litellm')
        except Exception as exc:
            source_errors['litellm'] = str(exc)

    # 3. OpenRouter
    if active_fetchers['openrouter'] is not None:
        try:
            payload = active_fetchers['openrouter']()
            or_index = _build_openrouter_index(payload)
            sources_used.append('openrouter')
        except Exception as exc:
            source_errors['openrouter'] = str(exc)

    # 4. FX USD -> CNY
    fx_rate = round(float(existing_fx), 4)
    fx_synced_at = existing_fx_synced
    fx_updated = False
    if active_fetchers['fx'] is not None:
        try:
            fx_payload = active_fetchers['fx']()
            rates_map = fx_payload.get('rates') if isinstance(fx_payload, dict) else None
            cny = _to_float(rates_map.get('CNY')) if isinstance(rates_map, dict) else None
            if cny is not None and cny > 0:
                fx_rate = round(cny, 4)
                fx_synced_at = now_iso
                fx_updated = True
                sources_used.append('open.er-api.com')
            else:
                source_errors['fx'] = 'Missing or invalid rates.CNY in FX response'
        except Exception as exc:
            source_errors['fx'] = str(exc)

    pricing_sources_used = [s for s in sources_used if s in ('models.dev', 'litellm', 'openrouter')]

    # Discover all candidate models: DB models + existing model-pricing.json keys
    db_models = discover_db_models(db)
    existing_models_map = raw.get('models') if isinstance(raw.get('models'), dict) else {}
    all_target_models = sorted({
        *db_models,
        *(k.strip() for k in existing_models_map.keys() if isinstance(k, str) and k.strip() and k.strip().lower() != 'unknown'),
    })

    # If zero pricing feeds succeeded, degrade gracefully without corrupting pricing table.
    if not pricing_sources_used:
        if fx_updated:
            raw['schema_version'] = 2
            raw['fx_usd_to_cny'] = fx_rate
            raw['fx_synced_at'] = fx_synced_at
            pricing_mod.save_pricing(db, raw)
        current_loaded = pricing_mod.load_pricing(db)
        return {
            'status': 'error',
            'synced_at': now_iso,
            'effective_from': today_local,
            'sources_used': sources_used,
            'source_errors': source_errors,
            'fx_usd_to_cny': fx_rate,
            'fx_synced_at': fx_synced_at,
            'added': [],
            'updated': [],
            'unchanged_count': len(current_loaded.get('models') or {}),
            'locked_skipped': sorted(
                k for k, v in existing_models_map.items() if isinstance(v, dict) and v.get('locked') is True
            ),
            'unmatched': [],
            'total_priced_models': len(current_loaded.get('models') or {}),
        }

    # Seed pre-sync v1 rates into history before mutating raw['models']
    baseline_date = _seed_v1_history_if_needed(db, raw, today_local, now_iso)

    raw['schema_version'] = 2
    raw.setdefault('currency', 'USD')
    raw['fx_usd_to_cny'] = fx_rate
    raw['fx_synced_at'] = fx_synced_at
    raw['synced_at'] = now_iso
    raw['sources'] = list(sources_used)
    if 'prefixes' not in raw or not isinstance(raw['prefixes'], list):
        raw['prefixes'] = []
    if not isinstance(raw.get('models'), dict):
        raw['models'] = {}

    models_doc: dict[str, dict] = raw['models']

    added: list[str] = []
    updated: list[dict] = []
    unchanged_count = 0
    locked_skipped: list[str] = []
    unmatched: list[str] = []
    changed_for_history: dict[str, dict] = {}

    for model_name in all_target_models:
        existing_entry = models_doc.get(model_name)
        if isinstance(existing_entry, dict) and existing_entry.get('locked') is True:
            locked_skipped.append(model_name)
            continue

        matched = _match_model(model_name, md_index, ll_index, or_index)
        if matched is None:
            # Handle *-free models: keep existing Free Tier $0 entry if present
            if model_name.lower().endswith('-free') and _is_zero_free_entry(existing_entry):
                kept = dict(existing_entry)
                kept['synced_at'] = now_iso
                kept.setdefault('tier', 'Free Tier')
                kept.setdefault('effective_from', baseline_date or today_local)
                kept.setdefault('locked', False)
                models_doc[model_name] = kept
                unchanged_count += 1
            else:
                unmatched.append(model_name)
            continue

        new_rate, matched_via = matched
        old_valid = pricing_mod._valid_rate(existing_entry) if isinstance(existing_entry, dict) else None
        new_valid = pricing_mod._valid_rate(new_rate)
        if new_valid is None:
            unmatched.append(model_name)
            continue

        if old_valid is None:
            # Newly added model
            entry_to_store = {
                **new_rate,
                'effective_from': today_local,
                'synced_at': now_iso,
                'matched_via': matched_via,
                'locked': False,
            }
            models_doc[model_name] = entry_to_store
            changed_for_history[model_name] = entry_to_store
            added.append(model_name)
        else:
            old_tuple = pricing_mod._rate_core_tuple(old_valid)
            new_tuple = pricing_mod._rate_core_tuple(new_valid)
            if old_tuple != new_tuple:
                entry_to_store = {
                    **new_rate,
                    'effective_from': today_local,
                    'synced_at': now_iso,
                    'matched_via': matched_via,
                    'locked': False,
                }
                models_doc[model_name] = entry_to_store
                changed_for_history[model_name] = entry_to_store
                updated.append({
                    'model': model_name,
                    'before': _rate_summary(old_valid),
                    'after': _rate_summary(new_valid),
                    'source': entry_to_store.get('source'),
                    'canonical_id': entry_to_store.get('canonical_id'),
                })
            else:
                # Rate core unchanged: refresh synced_at & metadata without mutating effective_from
                preserved_eff = (
                    existing_entry.get('effective_from')
                    if isinstance(existing_entry, dict) and isinstance(existing_entry.get('effective_from'), str) and existing_entry.get('effective_from')
                    else (baseline_date or today_local)
                )
                entry_to_store = {
                    **new_rate,
                    'effective_from': preserved_eff,
                    'synced_at': now_iso,
                    'matched_via': matched_via,
                    'locked': False,
                }
                models_doc[model_name] = entry_to_store
                unchanged_count += 1

    if changed_for_history:
        history_source = ','.join(pricing_sources_used)
        pricing_mod.record_history_snapshot(raw, today_local, now_iso, history_source, changed_for_history)

    saved = pricing_mod.save_pricing(db, raw)
    status = 'partial' if source_errors else 'ok'

    return {
        'status': status,
        'synced_at': now_iso,
        'effective_from': today_local,
        'sources_used': sources_used,
        'source_errors': source_errors,
        'fx_usd_to_cny': fx_rate,
        'fx_synced_at': fx_synced_at,
        'added': added,
        'updated': updated,
        'unchanged_count': unchanged_count,
        'locked_skipped': locked_skipped,
        'unmatched': unmatched,
        'total_priced_models': len(saved.get('models') or {}),
    }


def pricing_catalog(db) -> dict:
    """Return full pricing catalog view merged with DB model presence & unpriced list."""
    data = pricing_mod.load_pricing(db)
    db_models = discover_db_models(db)
    db_set = set(db_models)

    models_list: list[dict] = []
    for name, rate in (data.get('models') or {}).items():
        models_list.append({
            'model': name,
            'input_per_1m': rate['input_per_1m'],
            'cached_input_per_1m': rate['cached_input_per_1m'],
            'cache_write_per_1m': rate.get('cache_write_per_1m', 0.0),
            'output_per_1m': rate['output_per_1m'],
            'long_context_threshold': rate.get('long_context_threshold'),
            'long_context_input_per_1m': rate.get('long_context_input_per_1m'),
            'long_context_cached_input_per_1m': rate.get('long_context_cached_input_per_1m'),
            'long_context_cache_write_per_1m': rate.get('long_context_cache_write_per_1m'),
            'long_context_output_per_1m': rate.get('long_context_output_per_1m'),
            'tier': rate.get('tier'),
            'source': rate.get('source'),
            'source_url': rate.get('source_url'),
            'canonical_id': rate.get('canonical_id'),
            'effective_from': rate.get('effective_from'),
            'synced_at': rate.get('synced_at'),
            'matched_via': rate.get('matched_via'),
            'locked': bool(rate.get('locked', False)),
            'in_db': name in db_set,
        })
    models_list.sort(key=lambda item: (not item['in_db'], item['model']))

    unpriced_db_models = [
        m for m in db_models if pricing_mod.lookup(data, m) is None
    ]

    history_list = [
        {
            'effective_from': snap['effective_from'],
            'synced_at': snap.get('synced_at'),
            'source': snap.get('source'),
            'model_count': len(snap.get('models') or {}),
            'models': snap.get('models') or {},
        }
        for snap in (data.get('history') or [])
    ]

    return {
        'schema_version': data.get('schema_version', 2),
        'currency': data.get('currency', 'USD'),
        'fx_usd_to_cny': data.get('fx_usd_to_cny', 7.25),
        'fx_synced_at': data.get('fx_synced_at'),
        'synced_at': data.get('synced_at'),
        'sources': list(data.get('sources') or []),
        'note': data.get('note', ''),
        'models': models_list,
        'prefixes': list(data.get('prefixes') or []),
        'unpriced_db_models': unpriced_db_models,
        'history': history_list,
    }
