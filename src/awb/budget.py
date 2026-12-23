"""Budget configuration store and live budget/spend calculation engine.

Persists user budget settings in `Data/budget-config.json` (sibling to `db.path`)
with mtime/size caching and atomic writes. Computes live daily/weekly/monthly
utilization, equivalent-API vs actual-billing (subscription + API) views,
long-context tiered request costing, 30-day series, per-agent ROI, and alerts
in a single bounded `usage_range` query.
"""
from __future__ import annotations

import calendar
from collections import OrderedDict, defaultdict
import copy
from datetime import date, datetime, timedelta
import json
import math
from pathlib import Path
from threading import Lock
from typing import Any

from . import pricing as pricing_mod
from .archive_views import _daily_attributed, _range, _usage_cache_context, _usage_point
from .raw_archive import corrections_signature, usage_range

AGENTS: tuple[str, ...] = ('antigravity', 'nexus', 'hermes', 'codex', 'claude')
_VALID_CURRENCIES = frozenset({'USD', 'CNY'})
_VALID_ACCOUNTING_MODES = frozenset({'equivalent_api', 'actual_billing'})
_VALID_BILLING_MODES = frozenset({'subscription', 'api'})

_DEFAULT_AGENT_BILLING: dict[str, str] = {
    'antigravity': 'subscription',
    'nexus': 'subscription',
    'hermes': 'api',
    'codex': 'subscription',
    'claude': 'subscription',
}

_CACHE: OrderedDict[str, tuple[tuple, dict]] = OrderedDict()
_LOCK = Lock()
_MAX = 16

_STATUS_CACHE: OrderedDict[tuple, tuple[dict, float, float, float]] = OrderedDict()
_STATUS_LOCK = Lock()
_STATUS_MAX = 32


def _default_config() -> dict:
    return {
        'schema_version': 1,
        'currency_display': 'USD',
        'accounting_mode': 'equivalent_api',
        'daily_budget_usd': None,
        'weekly_budget_usd': None,
        'monthly_budget_usd': None,
        'alert_thresholds': {'warn': 0.7, 'critical': 0.9},
        'auto_sync_daily': True,
        'agent_settings': {
            agent: {
                'billing_mode': _DEFAULT_AGENT_BILLING[agent],
                'monthly_fee_usd': 0.0,
                'daily_cap_usd': None,
                'monthly_cap_usd': None,
            }
            for agent in AGENTS
        },
    }


def budget_config_path(db) -> Path:
    return db.path.with_name('budget-config.json')


def budget_config_signature(db) -> tuple | None:
    path = budget_config_path(db)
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
            _CACHE.pop(str(budget_config_path(db)), None)
    with _STATUS_LOCK:
        if db is None:
            _STATUS_CACHE.clear()
        else:
            prefix = str(db.path.resolve())
            for k in [k for k in _STATUS_CACHE if k[0] == prefix]:
                _STATUS_CACHE.pop(k, None)


def _check_nonneg_float(value: Any, field: str, *, allow_none: bool) -> float | None:
    if value is None:
        if allow_none:
            return None
        raise ValueError(f'{field} must be a non-negative number')
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f'{field} must be a non-negative number')
    f = float(value)
    if not math.isfinite(f) or f < 0:
        raise ValueError(f'{field} must be a non-negative finite number')
    return round(f, 4)


def _normalize_config(raw: Any, *, strict: bool) -> dict:
    """Validate and fill defaults for a budget config dict."""
    base = _default_config()
    if not isinstance(raw, dict):
        if strict:
            raise ValueError('Budget config must be a JSON object')
        return base

    # schema_version
    sv = raw.get('schema_version', 1)
    if isinstance(sv, int) and not isinstance(sv, bool) and sv >= 1:
        base['schema_version'] = sv

    # currency_display
    if 'currency_display' in raw and raw['currency_display'] is not None:
        cur = raw['currency_display']
        if isinstance(cur, str) and cur.upper() in _VALID_CURRENCIES:
            base['currency_display'] = cur.upper()
        elif strict:
            raise ValueError('currency_display must be USD or CNY')

    # accounting_mode
    if 'accounting_mode' in raw and raw['accounting_mode'] is not None:
        am = raw['accounting_mode']
        if isinstance(am, str) and am in _VALID_ACCOUNTING_MODES:
            base['accounting_mode'] = am
        elif strict:
            raise ValueError('accounting_mode must be equivalent_api or actual_billing')

    # top-level budgets
    for field in ('daily_budget_usd', 'weekly_budget_usd', 'monthly_budget_usd'):
        if field in raw:
            try:
                base[field] = _check_nonneg_float(raw[field], field, allow_none=True)
            except ValueError:
                if strict:
                    raise

    # alert_thresholds
    if 'alert_thresholds' in raw and raw['alert_thresholds'] is not None:
        th = raw['alert_thresholds']
        if not isinstance(th, dict):
            if strict:
                raise ValueError('alert_thresholds must be an object with warn and critical')
        else:
            warn_raw = th.get('warn', base['alert_thresholds']['warn'])
            crit_raw = th.get('critical', base['alert_thresholds']['critical'])
            try:
                warn = _check_nonneg_float(warn_raw, 'alert_thresholds.warn', allow_none=False)
                crit = _check_nonneg_float(crit_raw, 'alert_thresholds.critical', allow_none=False)
                assert warn is not None and crit is not None
                if not (0.0 <= warn < crit <= 1.0):
                    raise ValueError('alert_thresholds must satisfy 0 <= warn < critical <= 1.0')
                base['alert_thresholds'] = {'warn': warn, 'critical': crit}
            except ValueError:
                if strict:
                    raise

    # auto_sync_daily
    if 'auto_sync_daily' in raw and raw['auto_sync_daily'] is not None:
        asd = raw['auto_sync_daily']
        if isinstance(asd, bool):
            base['auto_sync_daily'] = asd
        elif strict:
            raise ValueError('auto_sync_daily must be a boolean')

    # agent_settings
    if 'agent_settings' in raw and raw['agent_settings'] is not None:
        aset = raw['agent_settings']
        if not isinstance(aset, dict):
            if strict:
                raise ValueError('agent_settings must be an object')
        else:
            for agent_name, cfg in aset.items():
                if agent_name not in AGENTS:
                    if strict:
                        raise ValueError(f'Unknown agent in agent_settings: {agent_name}')
                    continue
                if not isinstance(cfg, dict):
                    if strict:
                        raise ValueError(f'agent_settings.{agent_name} must be an object')
                    continue
                target = base['agent_settings'][agent_name]
                if 'billing_mode' in cfg and cfg['billing_mode'] is not None:
                    bm = cfg['billing_mode']
                    if isinstance(bm, str) and bm in _VALID_BILLING_MODES:
                        target['billing_mode'] = bm
                    elif strict:
                        raise ValueError(f'agent_settings.{agent_name}.billing_mode must be subscription or api')
                if 'monthly_fee_usd' in cfg:
                    try:
                        val = _check_nonneg_float(
                            0.0 if cfg['monthly_fee_usd'] is None else cfg['monthly_fee_usd'],
                            f'agent_settings.{agent_name}.monthly_fee_usd',
                            allow_none=False,
                        )
                        assert val is not None
                        target['monthly_fee_usd'] = val
                    except ValueError:
                        if strict:
                            raise
                for cap_field in ('daily_cap_usd', 'monthly_cap_usd'):
                    if cap_field in cfg:
                        try:
                            target[cap_field] = _check_nonneg_float(
                                cfg[cap_field],
                                f'agent_settings.{agent_name}.{cap_field}',
                                allow_none=True,
                            )
                        except ValueError:
                            if strict:
                                raise

    return base


def load_budget_config(db) -> dict:
    """Load validated budget config from Data/budget-config.json (mtime/size cached)."""
    path = budget_config_path(db)
    key = str(path)
    sig = budget_config_signature(db)
    if sig is None:
        with _LOCK:
            _CACHE.pop(key, None)
        return _default_config()
    with _LOCK:
        cached = _CACHE.get(key)
        if cached is not None and cached[0] == sig:
            _CACHE.move_to_end(key)
            return copy.deepcopy(cached[1])
    try:
        raw = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError, TypeError):
        return _default_config()
    parsed = _normalize_config(raw, strict=False)
    with _LOCK:
        _CACHE[key] = (sig, parsed)
        _CACHE.move_to_end(key)
        while len(_CACHE) > _MAX:
            _CACHE.popitem(last=False)
    return copy.deepcopy(parsed)


def save_budget_config(db, patch: dict) -> dict:
    """Validate and merge `patch` into Data/budget-config.json via atomic write."""
    if not isinstance(patch, dict):
        raise ValueError('Budget config patch must be an object')

    current = load_budget_config(db)
    merged = copy.deepcopy(current)

    for key in (
        'schema_version',
        'currency_display',
        'accounting_mode',
        'daily_budget_usd',
        'weekly_budget_usd',
        'monthly_budget_usd',
        'auto_sync_daily',
    ):
        if key in patch:
            merged[key] = patch[key]

    if 'alert_thresholds' in patch:
        th_patch = patch['alert_thresholds']
        if not isinstance(th_patch, dict):
            raise ValueError('alert_thresholds must be an object')
        merged['alert_thresholds'] = {**merged['alert_thresholds'], **th_patch}

    if 'agent_settings' in patch:
        as_patch = patch['agent_settings']
        if not isinstance(as_patch, dict):
            raise ValueError('agent_settings must be an object')
        for agent_name, agent_patch in as_patch.items():
            if agent_name not in AGENTS:
                raise ValueError(f'Unknown agent in agent_settings: {agent_name}')
            if not isinstance(agent_patch, dict):
                raise ValueError(f'agent_settings.{agent_name} must be an object')
            merged['agent_settings'][agent_name] = {
                **merged['agent_settings'][agent_name],
                **agent_patch,
            }

    validated = _normalize_config(merged, strict=True)

    path = budget_config_path(db)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix('.json.tmp')
    tmp.write_text(json.dumps(validated, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    tmp.replace(path)
    invalidate_cache(db)
    return load_budget_config(db)


def _eval_budget(
    utilized_usd: float,
    budget_usd: float | None,
    warn_threshold: float,
    critical_threshold: float,
) -> tuple[float | None, float | None, str]:
    """Return (utilization_ratio, remaining_usd, status)."""
    if budget_usd is None:
        return None, None, 'unset'
    if budget_usd <= 0:
        remaining = round(-utilized_usd, 4)
        if utilized_usd > 0:
            return 1.0, remaining, 'exceeded'
        return 0.0, 0.0, 'ok'
    ratio = utilized_usd / budget_usd
    remaining = round(budget_usd - utilized_usd, 4)
    if ratio >= 1.0:
        status = 'exceeded'
    elif ratio >= critical_threshold:
        status = 'critical'
    elif ratio >= warn_threshold:
        status = 'warn'
    else:
        status = 'ok'
    return round(ratio, 4), remaining, status


def _rate_public_view(rate: dict | None) -> dict | None:
    if rate is None:
        return None
    return {
        'input_per_1m': rate['input_per_1m'],
        'cached_input_per_1m': rate['cached_input_per_1m'],
        'cache_write_per_1m': rate.get('cache_write_per_1m', 0.0),
        'output_per_1m': rate['output_per_1m'],
        'long_context_threshold': rate.get('long_context_threshold'),
        'long_context_input_per_1m': rate.get('long_context_input_per_1m'),
        'long_context_output_per_1m': rate.get('long_context_output_per_1m'),
        'effective_from': rate.get('effective_from'),
        'source': rate.get('source'),
        'source_url': rate.get('source_url'),
        'canonical_id': rate.get('canonical_id'),
        'tier': rate.get('tier'),
        'locked': bool(rate.get('locked', False)),
    }


def _row_is_long_context(rate: dict | None, request_prompt_tokens: int | None) -> bool:
    if rate is None or request_prompt_tokens is None:
        return False
    threshold = rate.get('long_context_threshold')
    return (
        isinstance(threshold, int)
        and threshold > 0
        and request_prompt_tokens > threshold
        and 'long_context_input_per_1m' in rate
        and 'long_context_output_per_1m' in rate
    )


def _new_period_accum() -> dict[str, Any]:
    return {
        'api_usd': 0.0,
        'cache_savings_usd': 0.0,
        'without_cache_usd': 0.0,
        'priced_tokens': 0,
        'unpriced_tokens': 0,
        'unpriced_models': set(),
        'agent_api_usd': {a: 0.0 for a in AGENTS},
        'agent_savings_usd': {a: 0.0 for a in AGENTS},
        'agent_tokens': {a: 0 for a in AGENTS},
    }


def _accum_row(
    acc: dict[str, Any],
    agent: str,
    model_name: str,
    total_tokens: int,
    priced: bool,
    spend: float,
    without_cache: float,
    savings: float,
) -> None:
    acc['agent_tokens'][agent] += total_tokens
    if priced:
        acc['api_usd'] += spend
        acc['without_cache_usd'] += without_cache
        acc['cache_savings_usd'] += savings
        acc['priced_tokens'] += total_tokens
        acc['agent_api_usd'][agent] += spend
        acc['agent_savings_usd'][agent] += savings
    else:
        acc['unpriced_tokens'] += total_tokens
        if total_tokens > 0:
            acc['unpriced_models'].add(model_name)


def budget_status(
    db,
    day: str,
    tz: str = 'Asia/Hong_Kong',
    device_id: str | None = None,
) -> dict:
    """Compute live budget & spend metrics for `day` in a single bounded query."""
    target_day = date.fromisoformat(day)
    month_start = target_day.replace(day=1)
    days_in_month = calendar.monthrange(target_day.year, target_day.month)[1]
    days_elapsed = target_day.day
    week_start = target_day - timedelta(days=target_day.weekday())
    week_days_elapsed = (target_day - week_start).days + 1
    series_start = target_day - timedelta(days=29)
    query_start_date = min(month_start, series_start, week_start)

    _, _, query_start_utc, query_end_utc, zone = _range(query_start_date.isoformat(), day, tz)
    _, _, today_start_utc, today_end_utc, _ = _range(day, day, tz)
    _, _, week_start_utc, week_end_utc, _ = _range(week_start.isoformat(), day, tz)
    _, _, month_start_utc, month_end_utc, _ = _range(month_start.isoformat(), day, tz)

    def _compute_projected_eod(api_usd: float, sub_amort: float, api_only: float, acct_mode: str) -> float:
        now_loc = datetime.now(zone)
        if target_day == now_loc.date():
            elapsed_hours = (
                now_loc - now_loc.replace(hour=0, minute=0, second=0, microsecond=0)
            ).total_seconds() / 3600.0
            scale = 24.0 / max(elapsed_hours, 1.0)
            if acct_mode == 'equivalent_api':
                return round(api_usd * scale, 4)
            return round(sub_amort + (api_only * scale), 4)
        return round(api_usd if acct_mode == 'equivalent_api' else (sub_amort + api_only), 4)

    ctx, pre_sig = _usage_cache_context(db)
    with ctx as snap:
        if pre_sig is not None:
            proj_sig = pre_sig
        elif snap is not None:
            s = snap.state
            proj_sig = ('up', s.get('source_identity'), s.get('source_epoch'),
                        s.get('generation'), s.get('revision'), s.get('rules_version'))
        else:
            from .query_model import archive_watermark
            proj_sig = ('legacy', archive_watermark(db))

        cache_key = (
            str(db.path.resolve()), proj_sig, corrections_signature(db),
            pricing_mod.pricing_signature(db), budget_config_signature(db),
            day, tz, device_id,
        )
        with _STATUS_LOCK:
            cached = _STATUS_CACHE.get(cache_key)
            if cached is not None:
                _STATUS_CACHE.move_to_end(cache_key)
                base_res, c_api, c_sub, c_api_only = cached
                res_copy = copy.deepcopy(base_res)
                res_copy['today']['projected_eod_usd'] = _compute_projected_eod(
                    c_api, c_sub, c_api_only, res_copy['config']['accounting_mode']
                )
                return res_copy

        config = load_budget_config(db)
        pricing_data = pricing_mod.load_pricing(db)
        agent_cfg = config['agent_settings']
        accounting_mode = config['accounting_mode']
        warn_th = float(config['alert_thresholds']['warn'])
        crit_th = float(config['alert_thresholds']['critical'])

        # Single bounded read over [min(month_start, day-29d, week_start), day]
        all_usage, _ = usage_range(db, query_start_utc, query_end_utc, device_id=device_id)

    today_acc = _new_period_accum()
    week_acc = _new_period_accum()
    month_acc = _new_period_accum()

    today_model_map: dict[tuple[str, str], dict[str, Any]] = {}

    series_dates = [series_start + timedelta(days=i) for i in range(30)]
    series_buckets: dict[str, dict[str, Any]] = {
        d.isoformat(): {
            'date_obj': d,
            'api_usd': 0.0,
            'cache_savings_usd': 0.0,
            'total_tokens': 0,
            'agent_api_usd': {a: 0.0 for a in AGENTS},
            'agent_tokens': {a: 0 for a in AGENTS},
            'model_spend': defaultdict(float),
            'model_tokens': defaultdict(int),
        }
        for d in series_dates
    }

    rate_cache: dict[tuple[str, str], dict | None] = {}

    def get_rate(model_name: str, eff_day: str) -> dict | None:
        ck = (model_name, eff_day)
        if ck not in rate_cache:
            rate_cache[ck] = pricing_mod.lookup_at(pricing_data, model_name, eff_day)
        return rate_cache[ck]

    for row in all_usage:
        agent = row.get('agent')
        if agent not in AGENTS:
            continue
        try:
            outer_point = _usage_point(row, query_start_utc, query_end_utc)
            if outer_point is None:
                continue
            at, values = outer_point
            model_name = row.get('model') or 'unknown'
            local_day_date = at.astimezone(zone).date()
            local_day_str = local_day_date.isoformat()

            eff_precision = row.get('precision') or ('session_model_aggregate' if agent == 'hermes' else 'request')
            is_request = (eff_precision == 'request')
            req_prompt_tokens = values['input_tokens'] if is_request else None

            rate = get_rate(model_name, local_day_str)
            priced = rate is not None
            if priced:
                spend, without_cache, savings = pricing_mod.estimate_row_raw(
                    rate,
                    values['fresh_input_tokens'],
                    values['cached_input_tokens'],
                    values['cache_creation_tokens'],
                    values['output_tokens'],
                    request_prompt_tokens=req_prompt_tokens,
                )
                is_lc = _row_is_long_context(rate, req_prompt_tokens)
            else:
                spend = 0.0
                without_cache = 0.0
                savings = 0.0
                is_lc = False

            tok = values['total_tokens']

            # Determine period membership respecting aggregate/counter interval bounds
            in_today = _usage_point(row, today_start_utc, today_end_utc) is not None
            in_week = _usage_point(row, week_start_utc, week_end_utc) is not None
            in_month = _usage_point(row, month_start_utc, month_end_utc) is not None

            if in_today:
                _accum_row(today_acc, agent, model_name, tok, priced, spend, without_cache, savings)
                mk = (agent, model_name)
                entry = today_model_map.get(mk)
                if entry is None:
                    entry = {
                        'agent': agent,
                        'model': model_name,
                        'requests': 0,
                        'total_tokens': 0,
                        'fresh_input_tokens': 0,
                        'cached_input_tokens': 0,
                        'cache_creation_tokens': 0,
                        'output_tokens': 0,
                        'priced': priced,
                        'spend': 0.0,
                        'savings': 0.0,
                        'long_context_requests': 0,
                        'rate': rate,
                    }
                    today_model_map[mk] = entry
                entry['requests'] += values['requests']
                entry['total_tokens'] += tok
                entry['fresh_input_tokens'] += values['fresh_input_tokens']
                entry['cached_input_tokens'] += values['cached_input_tokens']
                entry['cache_creation_tokens'] += values['cache_creation_tokens']
                entry['output_tokens'] += values['output_tokens']
                if priced:
                    entry['spend'] += spend
                    entry['savings'] += savings
                if is_lc:
                    entry['long_context_requests'] += max(1, values['requests'])

            if in_week:
                _accum_row(week_acc, agent, model_name, tok, priced, spend, without_cache, savings)

            if in_month:
                _accum_row(month_acc, agent, model_name, tok, priced, spend, without_cache, savings)

            # 30-day daily series: only include rows that cleanly attribute to a single local day
            if local_day_str in series_buckets and _daily_attributed(row, zone):
                bucket = series_buckets[local_day_str]
                bucket['total_tokens'] += tok
                bucket['agent_tokens'][agent] += tok
                bucket['model_tokens'][model_name] += tok
                if priced:
                    bucket['api_usd'] += spend
                    bucket['cache_savings_usd'] += savings
                    bucket['agent_api_usd'][agent] += spend
                    bucket['model_spend'][model_name] += spend
        except (ValueError, TypeError, KeyError, OverflowError):
            continue

    # Actual billing calculations per agent
    today_sub_amort_total = 0.0
    today_api_only_total = 0.0
    week_actual_total = 0.0
    month_sub_fees_total = 0.0
    month_api_only_total = 0.0

    agent_today_actual: dict[str, float] = {}
    agent_month_actual: dict[str, float] = {}

    for a in AGENTS:
        ac = agent_cfg[a]
        mode = ac['billing_mode']
        fee = float(ac['monthly_fee_usd'] or 0.0)
        if mode == 'api':
            a_today_act = today_acc['agent_api_usd'][a]
            a_week_act = week_acc['agent_api_usd'][a]
            a_month_act = month_acc['agent_api_usd'][a]
            today_api_only_total += a_today_act
            month_api_only_total += a_month_act
        else:
            daily_amort = (fee / days_in_month) if fee > 0 else 0.0
            a_today_act = daily_amort
            a_week_act = daily_amort * week_days_elapsed
            a_month_act = fee if fee > 0 else 0.0
            today_sub_amort_total += a_today_act
            month_sub_fees_total += a_month_act
        agent_today_actual[a] = a_today_act
        agent_month_actual[a] = a_month_act
        week_actual_total += a_week_act

    today_actual_total = today_sub_amort_total + today_api_only_total
    month_actual_total = month_sub_fees_total + month_api_only_total

    today_utilized = today_acc['api_usd'] if accounting_mode == 'equivalent_api' else today_actual_total
    week_utilized = week_acc['api_usd'] if accounting_mode == 'equivalent_api' else week_actual_total
    month_utilized = month_acc['api_usd'] if accounting_mode == 'equivalent_api' else month_actual_total

    today_ratio, today_remaining, today_status = _eval_budget(
        today_utilized, config['daily_budget_usd'], warn_th, crit_th
    )
    week_ratio, week_remaining, week_status = _eval_budget(
        week_utilized, config['weekly_budget_usd'], warn_th, crit_th
    )
    month_ratio, month_remaining, month_status = _eval_budget(
        month_utilized, config['monthly_budget_usd'], warn_th, crit_th
    )

    # Projections
    projected_eod_usd = _compute_projected_eod(
        today_acc['api_usd'], today_sub_amort_total, today_api_only_total, accounting_mode
    )

    if accounting_mode == 'equivalent_api':
        daily_avg_usd = month_acc['api_usd'] / days_elapsed
        projected_eom_usd = daily_avg_usd * days_in_month
        burn_rate = daily_avg_usd
    else:
        daily_api_avg = month_api_only_total / days_elapsed
        daily_avg_usd = (month_sub_fees_total / days_in_month) + daily_api_avg
        projected_eom_usd = month_sub_fees_total + (daily_api_avg * days_in_month)
        burn_rate = daily_api_avg

    monthly_budget = config['monthly_budget_usd']
    if monthly_budget is None or monthly_budget <= 0:
        days_until_exhausted: float | None = None
    else:
        rem = monthly_budget - month_utilized
        if rem <= 0:
            days_until_exhausted = 0.0
        elif burn_rate > 0:
            days_until_exhausted = round(rem / burn_rate, 1)
        else:
            days_until_exhausted = None

    today_total_tok = today_acc['priced_tokens'] + today_acc['unpriced_tokens']
    month_total_tok = month_acc['priced_tokens'] + month_acc['unpriced_tokens']

    today_section = {
        'date': day,
        'equivalent_api_usd': round(today_acc['api_usd'], 4),
        'actual_billing_usd': round(today_actual_total, 4),
        'cache_savings_usd': round(today_acc['cache_savings_usd'], 4),
        'without_cache_usd': round(today_acc['without_cache_usd'], 4),
        'priced_tokens': today_acc['priced_tokens'],
        'unpriced_tokens': today_acc['unpriced_tokens'],
        'coverage_ratio': round(today_acc['priced_tokens'] / today_total_tok, 4) if today_total_tok else None,
        'unpriced_models': sorted(today_acc['unpriced_models']),
        'budget_usd': config['daily_budget_usd'],
        'utilized_usd': round(today_utilized, 4),
        'utilization_ratio': today_ratio,
        'remaining_usd': today_remaining,
        'status': today_status,
        'projected_eod_usd': round(projected_eod_usd, 4),
    }

    week_section = {
        'start': week_start.isoformat(),
        'end': day,
        'equivalent_api_usd': round(week_acc['api_usd'], 4),
        'actual_billing_usd': round(week_actual_total, 4),
        'cache_savings_usd': round(week_acc['cache_savings_usd'], 4),
        'priced_tokens': week_acc['priced_tokens'],
        'unpriced_tokens': week_acc['unpriced_tokens'],
        'budget_usd': config['weekly_budget_usd'],
        'utilized_usd': round(week_utilized, 4),
        'utilization_ratio': week_ratio,
        'remaining_usd': week_remaining,
        'status': week_status,
    }

    month_section = {
        'start': month_start.isoformat(),
        'end': day,
        'days_elapsed': days_elapsed,
        'days_in_month': days_in_month,
        'equivalent_api_usd': round(month_acc['api_usd'], 4),
        'actual_billing_usd': round(month_actual_total, 4),
        'subscription_fees_usd': round(month_sub_fees_total, 4),
        'api_only_usd': round(month_api_only_total, 4),
        'cache_savings_usd': round(month_acc['cache_savings_usd'], 4),
        'priced_tokens': month_acc['priced_tokens'],
        'unpriced_tokens': month_acc['unpriced_tokens'],
        'coverage_ratio': round(month_acc['priced_tokens'] / month_total_tok, 4) if month_total_tok else None,
        'budget_usd': config['monthly_budget_usd'],
        'utilized_usd': round(month_utilized, 4),
        'utilization_ratio': month_ratio,
        'remaining_usd': month_remaining,
        'status': month_status,
        'daily_avg_usd': round(daily_avg_usd, 4),
        'projected_eom_usd': round(projected_eom_usd, 4),
        'days_until_exhausted': days_until_exhausted,
    }

    # Per-agent section
    by_agent: dict[str, dict[str, Any]] = {}
    for a in AGENTS:
        ac = agent_cfg[a]
        mode = ac['billing_mode']
        fee = float(ac['monthly_fee_usd'] or 0.0)
        t_api = today_acc['agent_api_usd'][a]
        m_api = month_acc['agent_api_usd'][a]
        t_act = agent_today_actual[a]
        m_act = agent_month_actual[a]
        t_util = t_api if accounting_mode == 'equivalent_api' else t_act
        m_util = m_api if accounting_mode == 'equivalent_api' else m_act
        _, _, d_status = _eval_budget(t_util, ac['daily_cap_usd'], warn_th, crit_th)
        _, _, m_status = _eval_budget(m_util, ac['monthly_cap_usd'], warn_th, crit_th)
        roi = round(m_api / fee, 2) if (mode == 'subscription' and fee > 0) else None
        by_agent[a] = {
            'billing_mode': mode,
            'monthly_fee_usd': round(fee, 4),
            'daily_cap_usd': ac['daily_cap_usd'],
            'monthly_cap_usd': ac['monthly_cap_usd'],
            'today_api_usd': round(t_api, 4),
            'month_api_usd': round(m_api, 4),
            'today_actual_usd': round(t_act, 4),
            'month_actual_usd': round(m_act, 4),
            'month_cache_savings_usd': round(month_acc['agent_savings_usd'][a], 4),
            'today_tokens': today_acc['agent_tokens'][a],
            'month_tokens': month_acc['agent_tokens'][a],
            'subscription_roi': roi,
            'daily_status': d_status,
            'monthly_status': m_status,
        }

    # Today models breakdown
    today_models: list[dict[str, Any]] = []
    for entry in today_model_map.values():
        today_models.append({
            'agent': entry['agent'],
            'model': entry['model'],
            'requests': entry['requests'],
            'total_tokens': entry['total_tokens'],
            'fresh_input_tokens': entry['fresh_input_tokens'],
            'cached_input_tokens': entry['cached_input_tokens'],
            'cache_creation_tokens': entry['cache_creation_tokens'],
            'output_tokens': entry['output_tokens'],
            'priced': entry['priced'],
            'estimated_spend_usd': round(entry['spend'], 4) if entry['priced'] else None,
            'cache_savings_usd': round(entry['savings'], 4) if entry['priced'] else None,
            'long_context_requests': entry['long_context_requests'],
            'rate': _rate_public_view(entry['rate']),
        })
    today_models.sort(
        key=lambda item: (
            -(item['estimated_spend_usd'] if item['estimated_spend_usd'] is not None else -1.0),
            -item['total_tokens'],
            item['agent'],
            item['model'],
        )
    )

    # 30-day daily series
    daily_series: list[dict[str, Any]] = []
    for d in series_dates:
        d_str = d.isoformat()
        b = series_buckets[d_str]
        d_days = calendar.monthrange(d.year, d.month)[1]
        d_actual = 0.0
        for a in AGENTS:
            ac = agent_cfg[a]
            if ac['billing_mode'] == 'api':
                d_actual += b['agent_api_usd'][a]
            else:
                fee = float(ac['monthly_fee_usd'] or 0.0)
                if fee > 0:
                    d_actual += fee / d_days

        top_model: str | None = None
        if b['model_tokens']:
            top_model = max(
                b['model_tokens'].keys(),
                key=lambda m: (b['model_spend'].get(m, 0.0), b['model_tokens'][m]),
            )
        top_agent: str | None = None
        active_agents = [a for a in AGENTS if b['agent_tokens'][a] > 0]
        if active_agents:
            top_agent = max(
                active_agents,
                key=lambda a: (b['agent_api_usd'][a], b['agent_tokens'][a]),
            )

        daily_series.append({
            'date': d_str,
            'equivalent_api_usd': round(b['api_usd'], 4),
            'actual_billing_usd': round(d_actual, 4),
            'cache_savings_usd': round(b['cache_savings_usd'], 4),
            'total_tokens': b['total_tokens'],
            'top_model': top_model,
            'top_agent': top_agent,
        })

    # Alerts
    alerts: list[dict[str, str]] = []
    _level_rank = {'exceeded': 0, 'critical': 1, 'warn': 2}

    def maybe_alert(level: str, scope: str, label: str, used: float, cap: float | None, ratio: float | None) -> None:
        if level not in _level_rank or cap is None:
            return
        pct = f'{(ratio or 0.0) * 100:.1f}%'
        if level == 'exceeded':
            title = f'{label}已超预算 ({pct})'
        elif level == 'critical':
            title = f'{label}接近预算上限 ({pct})'
        else:
            title = f'{label}达到预警阈值 ({pct})'
        alerts.append({
            'level': level,
            'scope': scope,
            'title': title,
            'detail': f'已使用 ${used:.2f} / 预算 ${cap:.2f}',
        })

    maybe_alert(today_status, 'today', '今日预算', today_utilized, config['daily_budget_usd'], today_ratio)
    maybe_alert(week_status, 'week', '本周预算', week_utilized, config['weekly_budget_usd'], week_ratio)
    maybe_alert(month_status, 'month', '本月预算', month_utilized, config['monthly_budget_usd'], month_ratio)

    for a in AGENTS:
        info = by_agent[a]
        t_u = info['today_api_usd'] if accounting_mode == 'equivalent_api' else info['today_actual_usd']
        m_u = info['month_api_usd'] if accounting_mode == 'equivalent_api' else info['month_actual_usd']
        if info['daily_status'] in _level_rank and info['daily_cap_usd'] is not None:
            d_cap = info['daily_cap_usd']
            r = (t_u / d_cap) if d_cap > 0 else 1.0
            maybe_alert(info['daily_status'], 'agent', f'{a} 今日限额', t_u, d_cap, r)
        if info['monthly_status'] in _level_rank and info['monthly_cap_usd'] is not None:
            m_cap = info['monthly_cap_usd']
            r = (m_u / m_cap) if m_cap > 0 else 1.0
            maybe_alert(info['monthly_status'], 'agent', f'{a} 本月限额', m_u, m_cap, r)

    alerts.sort(key=lambda item: (_level_rank.get(item['level'], 9), item['scope'], item['title']))

    result = {
        'day': day,
        'tz': tz,
        'fx_usd_to_cny': pricing_data.get('fx_usd_to_cny', 7.25),
        'pricing_synced_at': pricing_data.get('synced_at'),
        'config': config,
        'today': today_section,
        'week': week_section,
        'month': month_section,
        'by_agent': by_agent,
        'today_models': today_models,
        'daily_series': daily_series,
        'alerts': alerts,
    }
    with _STATUS_LOCK:
        _STATUS_CACHE[cache_key] = (
            copy.deepcopy(result),
            today_acc['api_usd'],
            today_sub_amort_total,
            today_api_only_total,
        )
        _STATUS_CACHE.move_to_end(cache_key)
        while len(_STATUS_CACHE) > _STATUS_MAX:
            _STATUS_CACHE.popitem(last=False)
    return result
