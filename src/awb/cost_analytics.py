"""Period-scoped AI FinOps cost analytics engine.

Computes arbitrary date-range cost breakdowns, period-over-period volume vs
rate/mix attribution bridges, 5-part token cost structure (including exact
long-context tiered premiums), human vs background/subagent spend attribution,
adaptive trend series, model efficiency matrix, top-10 Pareto session hotspots,
prorated subscription-vs-API ROI, and deterministic optimization insights.
"""
from __future__ import annotations

import calendar
from collections import OrderedDict, defaultdict
import copy
from datetime import date, timedelta
from threading import Lock
from typing import Any

from . import budget as budget_mod
from . import pricing as pricing_mod
from .archive_views import _bucket_attributed, _range, _usage_cache_context, _usage_point
from .raw_archive import corrections_signature, usage_range
from .session_identity import session_metadata

AGENTS: tuple[str, ...] = budget_mod.AGENTS

_CACHE: OrderedDict[tuple, dict] = OrderedDict()
_LOCK = Lock()
_MAX = 32


def invalidate_cache(db=None) -> None:
    with _LOCK:
        if db is None:
            _CACHE.clear()
        else:
            prefix = str(db.path.resolve())
            for k in [k for k in _CACHE if k[0] == prefix]:
                _CACHE.pop(k, None)


def _prorated_subscription_usd(monthly_fee: float, start_d: date, end_d: date) -> float:
    """Prorate a monthly subscription fee across [start_d, end_d] by calendar month."""
    if monthly_fee <= 0 or end_d < start_d:
        return 0.0
    total = 0.0
    cur = start_d
    while cur <= end_d:
        days_in_m = calendar.monthrange(cur.year, cur.month)[1]
        month_end = cur.replace(day=days_in_m)
        seg_end = min(end_d, month_end)
        seg_days = (seg_end - cur).days + 1
        total += monthly_fee * (seg_days / days_in_m)
        cur = seg_end + timedelta(days=1)
    return total


def _trend_granularity(period_days: int) -> str:
    if period_days <= 62:
        return 'day'
    if period_days <= 210:
        return 'week'
    return 'month'


def _period_key(local_d: date, grain: str) -> str:
    if grain == 'day':
        return local_d.isoformat()
    if grain == 'month':
        return local_d.replace(day=1).isoformat()
    monday = date.fromordinal(local_d.toordinal() - local_d.weekday())
    return monday.isoformat()


def _bucket_keys(start_d: date, end_d: date, grain: str) -> list[str]:
    keys: list[str] = []
    seen: set[str] = set()
    cur = start_d
    while cur <= end_d:
        k = _period_key(cur, grain)
        if k not in seen:
            seen.add(k)
            keys.append(k)
        if grain == 'month':
            days_in_m = calendar.monthrange(cur.year, cur.month)[1]
            cur = cur.replace(day=days_in_m) + timedelta(days=1)
        elif grain == 'week':
            cur = cur + timedelta(days=7 - cur.weekday())
        else:
            cur = cur + timedelta(days=1)
    return keys


def _decompose_row_cost(
    rate: dict,
    fresh_input: int,
    cached_input: int,
    cache_write: int,
    output: int,
    request_prompt_tokens: int | None,
) -> tuple[float, float, float, float, float, float, float, float, bool]:
    """Return (spend, without_cache, savings, fresh_usd, cached_usd, write_usd, output_usd, lc_premium_usd, is_lc).

    Guarantees exact identity:
      fresh_usd + cached_usd + write_usd + output_usd + lc_premium_usd == spend
    """
    fresh = max(0, int(fresh_input or 0))
    cached = max(0, int(cached_input or 0))
    write = max(0, int(cache_write or 0))
    out = max(0, int(output or 0))

    spend, without_cache, savings = pricing_mod.estimate_row_raw(
        rate, fresh, cached, write, out, request_prompt_tokens=request_prompt_tokens,
    )
    is_lc = budget_mod._row_is_long_context(rate, request_prompt_tokens)

    base_in = float(rate['input_per_1m'])
    base_cached = float(rate['cached_input_per_1m'])
    base_write = float(rate.get('cache_write_per_1m', 0) or 0)
    base_out = float(rate['output_per_1m'])

    base_fresh_usd = (fresh * base_in) / 1_000_000.0
    base_cached_usd = (cached * base_cached) / 1_000_000.0
    base_write_usd = (write * base_write) / 1_000_000.0
    base_output_usd = (out * base_out) / 1_000_000.0
    base_total = base_fresh_usd + base_cached_usd + base_write_usd + base_output_usd

    if is_lc and spend >= base_total:
        lc_premium_usd = spend - base_total
        return (
            spend, without_cache, savings,
            base_fresh_usd, base_cached_usd, base_write_usd, base_output_usd,
            lc_premium_usd, True,
        )

    if is_lc:
        # Fallback if a custom long-context tier were ever cheaper than base tier.
        lc_in = float(rate['long_context_input_per_1m'])
        lc_cached = float(rate.get('long_context_cached_input_per_1m', base_cached))
        lc_write = float(rate.get('long_context_cache_write_per_1m', base_write))
        lc_out = float(rate['long_context_output_per_1m'])
        return (
            spend, without_cache, savings,
            (fresh * lc_in) / 1_000_000.0,
            (cached * lc_cached) / 1_000_000.0,
            (write * lc_write) / 1_000_000.0,
            (out * lc_out) / 1_000_000.0,
            0.0, True,
        )

    return (
        spend, without_cache, savings,
        base_fresh_usd, base_cached_usd, base_write_usd, base_output_usd,
        0.0, False,
    )


def _pct_delta(current: float, previous: float) -> float | None:
    if previous <= 0:
        return None
    return round(((current - previous) / previous) * 100.0, 2)


def _new_period_totals() -> dict[str, Any]:
    return {
        'requests': 0,
        'total_tokens': 0,
        'input_tokens': 0,
        'fresh_input_tokens': 0,
        'cached_input_tokens': 0,
        'cache_creation_tokens': 0,
        'output_tokens': 0,
        'priced_tokens': 0,
        'unpriced_tokens': 0,
        'api_spend_usd': 0.0,
        'without_cache_usd': 0.0,
        'cache_savings_usd': 0.0,
        'fresh_input_usd': 0.0,
        'cached_input_usd': 0.0,
        'cache_write_usd': 0.0,
        'output_usd': 0.0,
        'long_context_premium_usd': 0.0,
        'long_context_requests': 0,
        'sessions': set(),
        'unpriced_models': set(),
        'agent_api_usd': {a: 0.0 for a in AGENTS},
        'agent_savings_usd': {a: 0.0 for a in AGENTS},
        'agent_without_cache_usd': {a: 0.0 for a in AGENTS},
        'agent_tokens': {a: 0 for a in AGENTS},
        'agent_priced_tokens': {a: 0 for a in AGENTS},
        'agent_unpriced_tokens': {a: 0 for a in AGENTS},
        'agent_requests': {a: 0 for a in AGENTS},
        'agent_lc_requests': {a: 0 for a in AGENTS},
        'agent_lc_premium_usd': {a: 0.0 for a in AGENTS},
    }


def cost_analytics(
    db,
    day: str,
    through: str,
    tz: str = 'Asia/Hong_Kong',
    *,
    agent: str | None = None,
    model: str | None = None,
    device_id: str | None = None,
) -> dict:
    """Compute arbitrary date-range AI FinOps analytics with PoP comparison."""
    start_d = date.fromisoformat(day)
    end_d = date.fromisoformat(through)
    if end_d < start_d:
        start_d, end_d = end_d, start_d
    period_days = (end_d - start_d).days + 1
    prev_end_d = start_d - timedelta(days=1)
    prev_start_d = prev_end_d - timedelta(days=period_days - 1)
    grain = _trend_granularity(period_days)

    _, _, outer_start_utc, outer_end_utc, zone = _range(prev_start_d.isoformat(), end_d.isoformat(), tz)
    _, _, cur_start_utc, cur_end_utc, _ = _range(start_d.isoformat(), end_d.isoformat(), tz)
    _, _, prev_start_utc, prev_end_utc, _ = _range(prev_start_d.isoformat(), prev_end_d.isoformat(), tz)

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
            pricing_mod.pricing_signature(db), budget_mod.budget_config_signature(db),
            start_d.isoformat(), end_d.isoformat(), tz, agent, model, device_id,
        )
        with _LOCK:
            cached = _CACHE.get(cache_key)
            if cached is not None:
                _CACHE.move_to_end(cache_key)
                return copy.deepcopy(cached)

        config = budget_mod.load_budget_config(db)
        pricing_data = pricing_mod.load_pricing(db)
        identities = session_metadata(db)
        all_usage, _ = usage_range(db, outer_start_utc, outer_end_utc, device_id=device_id)

    agent_cfg = config['agent_settings']
    accounting_mode = config['accounting_mode']

    cur = _new_period_totals()
    prev = _new_period_totals()

    trend_keys = _bucket_keys(start_d, end_d, grain)
    trend_buckets: dict[str, dict[str, Any]] = {
        k: {
            'period': k,
            'api_usd': 0.0,
            'without_cache_usd': 0.0,
            'cache_savings_usd': 0.0,
            'total_tokens': 0,
            'requests': 0,
            'fresh_input_usd': 0.0,
            'cached_input_usd': 0.0,
            'cache_write_usd': 0.0,
            'output_usd': 0.0,
            'long_context_premium_usd': 0.0,
            'agent_api_usd': {a: 0.0 for a in AGENTS},
            'model_spend': defaultdict(float),
        }
        for k in trend_keys
    }

    kind_map: dict[str, dict[str, Any]] = {
        k: {
            'spend_usd': 0.0,
            'without_cache_usd': 0.0,
            'savings_usd': 0.0,
            'tokens': 0,
            'priced_tokens': 0,
            'input_tokens': 0,
            'cached_input_tokens': 0,
            'requests': 0,
            'sessions': set(),
            'model_spend': defaultdict(float),
        }
        for k in ('interactive', 'internal', 'unknown')
    }

    model_map: dict[tuple[str, str], dict[str, Any]] = {}
    session_map: dict[tuple[str, str, str], dict[str, Any]] = {}

    rate_cache: dict[tuple[str, str], dict | None] = {}

    def get_rate(model_name: str, eff_day: str) -> dict | None:
        ck = (model_name, eff_day)
        if ck not in rate_cache:
            rate_cache[ck] = pricing_mod.lookup_at(pricing_data, model_name, eff_day)
        return rate_cache[ck]

    for row in all_usage:
        row_agent = row.get('agent')
        if row_agent not in AGENTS:
            continue
        if agent and row_agent != agent:
            continue
        model_name = row.get('model') or 'unknown'
        if model and model_name != model:
            continue

        try:
            cur_pt = _usage_point(row, cur_start_utc, cur_end_utc)
            prev_pt = None if cur_pt is not None else _usage_point(row, prev_start_utc, prev_end_utc)
            if cur_pt is None and prev_pt is None:
                continue

            is_cur = cur_pt is not None
            at, values = cur_pt if is_cur else prev_pt
            local_d = at.astimezone(zone).date()
            local_day_str = local_d.isoformat()

            eff_precision = row.get('precision') or ('session_model_aggregate' if row_agent == 'hermes' else 'request')
            is_request = eff_precision == 'request'
            req_prompt_tokens = values['input_tokens'] if is_request else None

            rate = get_rate(model_name, local_day_str)
            priced = rate is not None
            if priced:
                (
                    spend, without_cache, savings,
                    fresh_usd, cached_usd, write_usd, out_usd, lc_prem_usd, is_lc,
                ) = _decompose_row_cost(
                    rate,
                    values['fresh_input_tokens'],
                    values['cached_input_tokens'],
                    values['cache_creation_tokens'],
                    values['output_tokens'],
                    req_prompt_tokens,
                )
            else:
                spend = without_cache = savings = 0.0
                fresh_usd = cached_usd = write_usd = out_usd = lc_prem_usd = 0.0
                is_lc = False

            tok = values['total_tokens']
            reqs = values['requests']
            skey = (row.get('device_id') or '', row_agent, row.get('native_id') or '')

            acc = cur if is_cur else prev
            acc['requests'] += reqs
            acc['total_tokens'] += tok
            acc['input_tokens'] += values['input_tokens']
            acc['fresh_input_tokens'] += values['fresh_input_tokens']
            acc['cached_input_tokens'] += values['cached_input_tokens']
            acc['cache_creation_tokens'] += values['cache_creation_tokens']
            acc['output_tokens'] += values['output_tokens']
            acc['sessions'].add(skey)
            acc['agent_tokens'][row_agent] += tok
            acc['agent_requests'][row_agent] += reqs
            if priced:
                acc['priced_tokens'] += tok
                acc['api_spend_usd'] += spend
                acc['without_cache_usd'] += without_cache
                acc['cache_savings_usd'] += savings
                acc['fresh_input_usd'] += fresh_usd
                acc['cached_input_usd'] += cached_usd
                acc['cache_write_usd'] += write_usd
                acc['output_usd'] += out_usd
                acc['long_context_premium_usd'] += lc_prem_usd
                acc['agent_api_usd'][row_agent] += spend
                acc['agent_savings_usd'][row_agent] += savings
                acc['agent_without_cache_usd'][row_agent] += without_cache
                acc['agent_priced_tokens'][row_agent] += tok
                if is_lc:
                    lc_n = max(1, reqs)
                    acc['long_context_requests'] += lc_n
                    acc['agent_lc_requests'][row_agent] += lc_n
                    acc['agent_lc_premium_usd'][row_agent] += lc_prem_usd
            else:
                acc['unpriced_tokens'] += tok
                acc['agent_unpriced_tokens'][row_agent] += tok
                if tok > 0:
                    acc['unpriced_models'].add(model_name)

            if not is_cur:
                continue

            # Trend bucket (only rows cleanly attributed to the active bucket granularity)
            if _bucket_attributed(row, zone, grain):
                bk = _period_key(local_d, grain)
                bucket = trend_buckets.get(bk)
                if bucket is not None:
                    bucket['total_tokens'] += tok
                    bucket['requests'] += reqs
                    if priced:
                        bucket['api_usd'] += spend
                        bucket['without_cache_usd'] += without_cache
                        bucket['cache_savings_usd'] += savings
                        bucket['fresh_input_usd'] += fresh_usd
                        bucket['cached_input_usd'] += cached_usd
                        bucket['cache_write_usd'] += write_usd
                        bucket['output_usd'] += out_usd
                        bucket['long_context_premium_usd'] += lc_prem_usd
                        bucket['agent_api_usd'][row_agent] += spend
                        bucket['model_spend'][model_name] += spend

            # Kind breakdown (human vs background/subagent)
            meta = identities.get(skey, {})
            skind = meta.get('session_kind')
            skind = skind if skind in kind_map else 'unknown'
            km = kind_map[skind]
            km['tokens'] += tok
            km['input_tokens'] += values['input_tokens']
            km['cached_input_tokens'] += values['cached_input_tokens']
            km['requests'] += reqs
            km['sessions'].add(skey)
            if priced:
                km['priced_tokens'] += tok
                km['spend_usd'] += spend
                km['without_cache_usd'] += without_cache
                km['savings_usd'] += savings
                km['model_spend'][model_name] += spend

            # Model efficiency matrix
            mk = (row_agent, model_name)
            me = model_map.get(mk)
            if me is None:
                me = {
                    'agent': row_agent,
                    'model': model_name,
                    'requests': 0,
                    'total_tokens': 0,
                    'input_tokens': 0,
                    'fresh_input_tokens': 0,
                    'cached_input_tokens': 0,
                    'cache_creation_tokens': 0,
                    'output_tokens': 0,
                    'priced': priced,
                    'spend_usd': 0.0,
                    'without_cache_usd': 0.0,
                    'savings_usd': 0.0,
                    'fresh_input_usd': 0.0,
                    'cached_input_usd': 0.0,
                    'cache_write_usd': 0.0,
                    'output_usd': 0.0,
                    'long_context_requests': 0,
                    'long_context_premium_usd': 0.0,
                    'rate': rate,
                }
                model_map[mk] = me
            me['requests'] += reqs
            me['total_tokens'] += tok
            me['input_tokens'] += values['input_tokens']
            me['fresh_input_tokens'] += values['fresh_input_tokens']
            me['cached_input_tokens'] += values['cached_input_tokens']
            me['cache_creation_tokens'] += values['cache_creation_tokens']
            me['output_tokens'] += values['output_tokens']
            if priced:
                me['priced'] = True
                me['rate'] = rate
                me['spend_usd'] += spend
                me['without_cache_usd'] += without_cache
                me['savings_usd'] += savings
                me['fresh_input_usd'] += fresh_usd
                me['cached_input_usd'] += cached_usd
                me['cache_write_usd'] += write_usd
                me['output_usd'] += out_usd
                if is_lc:
                    me['long_context_requests'] += max(1, reqs)
                    me['long_context_premium_usd'] += lc_prem_usd

            # Session cost hotspots
            se = session_map.get(skey)
            if se is None:
                se = {
                    'agent': row_agent,
                    'native_id': row.get('native_id') or '',
                    'device_id': row.get('device_id') or '',
                    'title': meta.get('title') or f'{row_agent} · {(row.get("native_id") or "")[:8]}',
                    'session_kind': skind,
                    'requests': 0,
                    'total_tokens': 0,
                    'input_tokens': 0,
                    'cached_input_tokens': 0,
                    'spend_usd': 0.0,
                    'without_cache_usd': 0.0,
                    'savings_usd': 0.0,
                    'long_context_requests': 0,
                    'long_context_premium_usd': 0.0,
                    'last_request': '',
                    'model_spend': defaultdict(float),
                    'model_tokens': defaultdict(int),
                }
                session_map[skey] = se
            se['requests'] += reqs
            se['total_tokens'] += tok
            se['input_tokens'] += values['input_tokens']
            se['cached_input_tokens'] += values['cached_input_tokens']
            se['model_tokens'][model_name] += tok
            iso_at = at.isoformat()
            if iso_at > se['last_request']:
                se['last_request'] = iso_at
            if priced:
                se['spend_usd'] += spend
                se['without_cache_usd'] += without_cache
                se['savings_usd'] += savings
                se['model_spend'][model_name] += spend
                if is_lc:
                    se['long_context_requests'] += max(1, reqs)
                    se['long_context_premium_usd'] += lc_prem_usd
        except (ValueError, TypeError, KeyError, OverflowError):
            continue

    # Prorated subscription & actual billing per agent for both current & previous periods
    scope_agents = (agent,) if (agent in AGENTS) else AGENTS
    cur_actual_usd = 0.0
    prev_actual_usd = 0.0
    cur_sub_prorated_usd = 0.0
    cur_api_only_usd = 0.0
    agents_out: dict[str, dict[str, Any]] = {}

    for a in AGENTS:
        ac = agent_cfg[a]
        bmode = ac['billing_mode']
        monthly_fee = float(ac['monthly_fee_usd'] or 0.0)
        cur_sub = _prorated_subscription_usd(monthly_fee, start_d, end_d) if bmode == 'subscription' else 0.0
        prev_sub = _prorated_subscription_usd(monthly_fee, prev_start_d, prev_end_d) if bmode == 'subscription' else 0.0
        cur_api = cur['agent_api_usd'][a]
        prev_api = prev['agent_api_usd'][a]
        cur_act = cur_api if bmode == 'api' else cur_sub
        prev_act = prev_api if bmode == 'api' else prev_sub

        if a in scope_agents:
            cur_actual_usd += cur_act
            prev_actual_usd += prev_act
            if bmode == 'subscription':
                cur_sub_prorated_usd += cur_sub
            else:
                cur_api_only_usd += cur_api

        roi_mult = round(cur_api / cur_sub, 2) if (bmode == 'subscription' and cur_sub > 0) else None
        net_savings = round(cur_api - cur_sub, 4) if (bmode == 'subscription' and cur_sub > 0) else None
        if bmode == 'subscription':
            if monthly_fee <= 0:
                rec = 'no_fee_configured'
            elif cur_api >= cur_sub:
                rec = 'subscription_worth'
            else:
                rec = 'api_cheaper'
        else:
            rec = 'api_mode'

        priced_tok = cur['agent_priced_tokens'][a]
        blended = round((cur_api / priced_tok) * 1_000_000.0, 4) if priced_tok > 0 else None
        agents_out[a] = {
            'agent': a,
            'billing_mode': bmode,
            'monthly_fee_usd': round(monthly_fee, 4),
            'subscription_prorated_usd': round(cur_sub, 4),
            'api_equivalent_usd': round(cur_api, 4),
            'actual_cost_usd': round(cur_act, 4),
            'cache_savings_usd': round(cur['agent_savings_usd'][a], 4),
            'without_cache_usd': round(cur['agent_without_cache_usd'][a], 4),
            'total_tokens': cur['agent_tokens'][a],
            'priced_tokens': priced_tok,
            'unpriced_tokens': cur['agent_unpriced_tokens'][a],
            'requests': cur['agent_requests'][a],
            'blended_per_1m_usd': blended,
            'long_context_requests': cur['agent_lc_requests'][a],
            'long_context_premium_usd': round(cur['agent_lc_premium_usd'][a], 4),
            'roi_multiple': roi_mult,
            'net_savings_usd': net_savings,
            'recommendation': rec,
            'prev_api_equivalent_usd': round(prev_api, 4),
            'delta_pct': _pct_delta(cur_api, prev_api),
        }

    # Summary & unit economics
    cur_api_total = cur['api_spend_usd']
    prev_api_total = prev['api_spend_usd']
    cur_display = cur_api_total if accounting_mode == 'equivalent_api' else cur_actual_usd
    prev_display = prev_api_total if accounting_mode == 'equivalent_api' else prev_actual_usd
    cur_sessions = len(cur['sessions'])
    prev_sessions = len(prev['sessions'])

    cur_blended = (cur_api_total / cur['priced_tokens']) * 1_000_000.0 if cur['priced_tokens'] > 0 else None
    prev_blended = (prev_api_total / prev['priced_tokens']) * 1_000_000.0 if prev['priced_tokens'] > 0 else None
    cur_cost_per_req = (cur_api_total / cur['requests']) if cur['requests'] > 0 else None
    cur_cost_per_session = (cur_api_total / cur_sessions) if cur_sessions > 0 else None
    cur_cache_rate = (cur['cached_input_tokens'] / cur['input_tokens']) if cur['input_tokens'] > 0 else None
    prev_cache_rate = (prev['cached_input_tokens'] / prev['input_tokens']) if prev['input_tokens'] > 0 else None
    cur_coverage = (cur['priced_tokens'] / cur['total_tokens']) if cur['total_tokens'] > 0 else None
    cur_savings_rate = (cur['cache_savings_usd'] / cur['without_cache_usd']) if cur['without_cache_usd'] > 0 else None

    # Exact Volume vs Rate/Mix PoP Bridge on equivalent API spend:
    #   V0 = prev_priced_tokens / 1e6, V1 = cur_priced_tokens / 1e6
    #   volume_effect = (V1 - V0) * P0
    #   rate_mix_effect = V1 * (P1 - P0)
    #   volume_effect + rate_mix_effect == cur_api_total - prev_api_total
    v0 = prev['priced_tokens'] / 1_000_000.0
    v1 = cur['priced_tokens'] / 1_000_000.0
    if v0 > 0 and v1 > 0 and prev_blended is not None and cur_blended is not None:
        volume_effect_usd = (v1 - v0) * prev_blended
        rate_mix_effect_usd = v1 * (cur_blended - prev_blended)
    elif v0 == 0 and v1 > 0:
        volume_effect_usd = cur_api_total
        rate_mix_effect_usd = 0.0
    elif v0 > 0 and v1 == 0:
        volume_effect_usd = -prev_api_total
        rate_mix_effect_usd = 0.0
    else:
        volume_effect_usd = 0.0
        rate_mix_effect_usd = 0.0

    # 5-part cost structure (guaranteed sum == cur_api_total)
    cost_structure = {
        'total_usd': round(cur_api_total, 4),
        'items': [
            {
                'key': 'fresh_input',
                'label': '新输入 Token',
                'usd': round(cur['fresh_input_usd'], 4),
                'share_pct': round((cur['fresh_input_usd'] / cur_api_total) * 100.0, 2) if cur_api_total > 0 else 0.0,
            },
            {
                'key': 'cached_input',
                'label': '缓存读取',
                'usd': round(cur['cached_input_usd'], 4),
                'share_pct': round((cur['cached_input_usd'] / cur_api_total) * 100.0, 2) if cur_api_total > 0 else 0.0,
            },
            {
                'key': 'cache_write',
                'label': '缓存写入',
                'usd': round(cur['cache_write_usd'], 4),
                'share_pct': round((cur['cache_write_usd'] / cur_api_total) * 100.0, 2) if cur_api_total > 0 else 0.0,
            },
            {
                'key': 'output',
                'label': '输出 Token',
                'usd': round(cur['output_usd'], 4),
                'share_pct': round((cur['output_usd'] / cur_api_total) * 100.0, 2) if cur_api_total > 0 else 0.0,
            },
            {
                'key': 'long_context_premium',
                'label': '长上下文阶梯溢价',
                'usd': round(cur['long_context_premium_usd'], 4),
                'share_pct': round((cur['long_context_premium_usd'] / cur_api_total) * 100.0, 2) if cur_api_total > 0 else 0.0,
            },
        ],
    }

    # Kind breakdown output
    kind_out: dict[str, dict[str, Any]] = {}
    for k, km in kind_map.items():
        top_m = max(km['model_spend'].items(), key=lambda x: x[1])[0] if km['model_spend'] else None
        kind_out[k] = {
            'spend_usd': round(km['spend_usd'], 4),
            'savings_usd': round(km['savings_usd'], 4),
            'share_pct': round((km['spend_usd'] / cur_api_total) * 100.0, 2) if cur_api_total > 0 else 0.0,
            'tokens': km['tokens'],
            'requests': km['requests'],
            'sessions': len(km['sessions']),
            'blended_per_1m_usd': round((km['spend_usd'] / km['priced_tokens']) * 1_000_000.0, 4) if km['priced_tokens'] > 0 else None,
            'cache_hit_rate': round(km['cached_input_tokens'] / km['input_tokens'], 4) if km['input_tokens'] > 0 else None,
            'top_model': top_m,
        }

    # Top models overall for stacked model trend (top 5 models + "其他")
    model_totals_by_name: dict[str, float] = defaultdict(float)
    for (_, mname), me in model_map.items():
        model_totals_by_name[mname] += me['spend_usd']
    top_model_names = [
        m for m, s in sorted(model_totals_by_name.items(), key=lambda x: -x[1])[:5] if s > 0
    ]

    # Trend series output
    series_out = []
    for k in trend_keys:
        b = trend_buckets[k]
        if grain == 'day':
            bd = date.fromisoformat(k)
            b_sub = sum(
                _prorated_subscription_usd(float(agent_cfg[a]['monthly_fee_usd'] or 0.0), bd, bd)
                for a in scope_agents if agent_cfg[a]['billing_mode'] == 'subscription'
            )
        else:
            b_sub = cur_sub_prorated_usd / max(1, len(trend_keys))
        b_api_only = sum(
            b['agent_api_usd'][a] for a in scope_agents if agent_cfg[a]['billing_mode'] == 'api'
        )
        by_model_bucket: dict[str, float] = {}
        other_m = 0.0
        for mname, mspend in b['model_spend'].items():
            if mname in top_model_names:
                by_model_bucket[mname] = round(mspend, 4)
            else:
                other_m += mspend
        if other_m > 0:
            by_model_bucket['其他模型'] = round(other_m, 4)

        series_out.append({
            'period': k,
            'api_usd': round(b['api_usd'], 4),
            'actual_usd': round(b_sub + b_api_only, 4),
            'without_cache_usd': round(b['without_cache_usd'], 4),
            'cache_savings_usd': round(b['cache_savings_usd'], 4),
            'total_tokens': b['total_tokens'],
            'requests': b['requests'],
            'by_component': {
                'fresh_input': round(b['fresh_input_usd'], 4),
                'cached_input': round(b['cached_input_usd'], 4),
                'cache_write': round(b['cache_write_usd'], 4),
                'output': round(b['output_usd'], 4),
                'long_context_premium': round(b['long_context_premium_usd'], 4),
            },
            'by_agent': {a: round(b['agent_api_usd'][a], 4) for a in AGENTS},
            'by_model': by_model_bucket,
        })

    # Models efficiency table
    models_out = []
    for me in sorted(model_map.values(), key=lambda x: (-x['spend_usd'], -x['total_tokens'])):
        m_cache_rate = (me['cached_input_tokens'] / me['input_tokens']) if me['input_tokens'] > 0 else None
        m_blended = (me['spend_usd'] / me['total_tokens']) * 1_000_000.0 if (me['priced'] and me['total_tokens'] > 0) else None
        m_per_req = (me['spend_usd'] / me['requests']) if (me['priced'] and me['requests'] > 0) else None
        models_out.append({
            'agent': me['agent'],
            'model': me['model'],
            'requests': me['requests'],
            'total_tokens': me['total_tokens'],
            'input_tokens': me['input_tokens'],
            'fresh_input_tokens': me['fresh_input_tokens'],
            'cached_input_tokens': me['cached_input_tokens'],
            'cache_creation_tokens': me['cache_creation_tokens'],
            'output_tokens': me['output_tokens'],
            'priced': me['priced'],
            'spend_usd': round(me['spend_usd'], 4) if me['priced'] else None,
            'share_pct': round((me['spend_usd'] / cur_api_total) * 100.0, 2) if (me['priced'] and cur_api_total > 0) else 0.0,
            'without_cache_usd': round(me['without_cache_usd'], 4) if me['priced'] else None,
            'savings_usd': round(me['savings_usd'], 4) if me['priced'] else None,
            'blended_per_1m_usd': round(m_blended, 4) if m_blended is not None else None,
            'cost_per_request_usd': round(m_per_req, 4) if m_per_req is not None else None,
            'cache_hit_rate': round(m_cache_rate, 4) if m_cache_rate is not None else None,
            'long_context_requests': me['long_context_requests'],
            'long_context_premium_usd': round(me['long_context_premium_usd'], 4),
            'components': {
                'fresh_input': round(me['fresh_input_usd'], 4),
                'cached_input': round(me['cached_input_usd'], 4),
                'cache_write': round(me['cache_write_usd'], 4),
                'output': round(me['output_usd'], 4),
                'long_context_premium': round(me['long_context_premium_usd'], 4),
            },
            'rate': budget_mod._rate_public_view(me['rate']),
        })

    # Top-10 Pareto session hotspots
    all_sessions_sorted = sorted(
        session_map.values(),
        key=lambda x: (-x['spend_usd'], -x['total_tokens']),
    )
    top_sessions_out = []
    top10_spend = 0.0
    for se in all_sessions_sorted[:10]:
        if se['spend_usd'] <= 0 and se['total_tokens'] <= 0:
            continue
        top10_spend += se['spend_usd']
        primary_model = (
            max(se['model_spend'].items(), key=lambda x: x[1])[0]
            if se['model_spend']
            else (max(se['model_tokens'].items(), key=lambda x: x[1])[0] if se['model_tokens'] else 'unknown')
        )
        s_cache_rate = (se['cached_input_tokens'] / se['input_tokens']) if se['input_tokens'] > 0 else None
        top_sessions_out.append({
            'agent': se['agent'],
            'native_id': se['native_id'],
            'device_id': se['device_id'],
            'title': se['title'],
            'session_kind': se['session_kind'],
            'primary_model': primary_model,
            'requests': se['requests'],
            'total_tokens': se['total_tokens'],
            'input_tokens': se['input_tokens'],
            'cached_input_tokens': se['cached_input_tokens'],
            'cache_hit_rate': round(s_cache_rate, 4) if s_cache_rate is not None else None,
            'spend_usd': round(se['spend_usd'], 4),
            'share_pct': round((se['spend_usd'] / cur_api_total) * 100.0, 2) if cur_api_total > 0 else 0.0,
            'savings_usd': round(se['savings_usd'], 4),
            'long_context_requests': se['long_context_requests'],
            'long_context_premium_usd': round(se['long_context_premium_usd'], 4),
            'last_request': se['last_request'],
        })

    # Deterministic, data-backed FinOps optimization insights
    insights: list[dict[str, Any]] = []

    # 1. Long-context tiered premium
    if cur['long_context_premium_usd'] >= 1.0 and cur_api_total > 0:
        lc_pct = (cur['long_context_premium_usd'] / cur_api_total) * 100.0
        if lc_pct >= 3.0 or cur['long_context_premium_usd'] >= 10.0:
            top_lc_model = max(
                models_out,
                key=lambda m: m['long_context_premium_usd'],
                default=None,
            )
            m_hint = f"（主要来自 {top_lc_model['model']}）" if (top_lc_model and top_lc_model['long_context_premium_usd'] > 0) else ''
            insights.append({
                'id': 'long_context_premium',
                'severity': 'warn' if lc_pct >= 12.0 else 'info',
                'title': '长上下文阶梯溢价显著',
                'impact_usd': round(cur['long_context_premium_usd'], 4),
                'summary': (
                    f"本时段共有 {cur['long_context_requests']:,} 次请求触发超长上下文高档费率{m_hint}，"
                    f"产生额外阶梯溢价（占等效总成本 {lc_pct:.1f}%）。适时开新会话或做上下文压缩可直接压降这部分溢价。"
                ),
            })

    # 2. Low-cache high-input sessions
    low_cache_sessions = [
        se for se in session_map.values()
        if se['input_tokens'] >= 200_000
        and se['spend_usd'] >= 0.5
        and (se['cached_input_tokens'] / se['input_tokens']) < 0.5
    ]
    if low_cache_sessions:
        lc_sess_spend = sum(se['spend_usd'] for se in low_cache_sessions)
        insights.append({
            'id': 'low_cache_sessions',
            'severity': 'warn' if lc_sess_spend >= 10.0 else 'info',
            'title': f'{len(low_cache_sessions)} 条大上下文会话缓存命中低于 50%',
            'impact_usd': round(lc_sess_spend, 4),
            'summary': (
                f"这 {len(low_cache_sessions)} 条会话输入均 ≥200K 但缓存命中率偏低，合计产生等值花费；"
                "建议检查是否频繁修改系统提示词、跨 TTL 间隔过长或工具定义不稳定导致缓存失效。"
            ),
        })

    # 3. Background/subagent spend concentration
    bg_spend = kind_map['internal']['spend_usd']
    if cur_api_total > 0 and bg_spend >= 2.0 and (bg_spend / cur_api_total) >= 0.35:
        bg_pct = (bg_spend / cur_api_total) * 100.0
        bg_top = kind_out['internal']['top_model']
        m_hint = f"，主力模型为 {bg_top}" if bg_top else ''
        insights.append({
            'id': 'background_spend_share',
            'severity': 'info',
            'title': f'后台子任务 / Cron 占本时段成本 {bg_pct:.1f}%',
            'impact_usd': round(bg_spend, 4),
            'summary': (
                f"后台自动化与子 Agent 共产生 {kind_map['internal']['requests']:,} 次调用{m_hint}。"
                "如包含例行巡检、摘要或检索类子任务，可评估路由至轻量/Flash 模型以降低单位成本。"
            ),
        })

    # 4. Subscription under-utilization
    for a in scope_agents:
        ao = agents_out[a]
        if ao['recommendation'] == 'api_cheaper' and ao['subscription_prorated_usd'] >= 5.0:
            diff = ao['subscription_prorated_usd'] - ao['api_equivalent_usd']
            insights.append({
                'id': f'sub_underused_{a}',
                'severity': 'info',
                'title': f'{a} 本时段订阅折算高于等效 API 价值',
                'impact_usd': round(diff, 4),
                'summary': (
                    f"{a} 本时段按天折算订阅费高于实际等效 API 消耗（ROI {ao['roi_multiple'] or 0:.2f}×）；"
                    "若长期保持低频使用，可评估切换为按量 API 计费。"
                ),
            })

    # 5. Unpriced coverage gap
    if cur['unpriced_tokens'] > 0 and cur['total_tokens'] > 0:
        unp_pct = (cur['unpriced_tokens'] / cur['total_tokens']) * 100.0
        if unp_pct >= 1.0:
            sample_models = ', '.join(sorted(cur['unpriced_models'])[:4])
            insights.append({
                'id': 'unpriced_coverage',
                'severity': 'warn' if unp_pct >= 10.0 else 'info',
                'title': f'有 {unp_pct:.1f}% 用量尚未匹配单价',
                'impact_usd': None,
                'summary': (
                    f"涉及模型：{sample_models}。可在「定价目录 & 校准」页一键在线同步或手动补录单价，提高成本核算覆盖率。"
                ),
            })

    fx = pricing_data.get('fx') if isinstance(pricing_data.get('fx'), dict) else {}
    fx_rate = float(fx.get('usd_to_cny') or 7.25)

    result = {
        'range': {
            'start': start_d.isoformat(),
            'end': end_d.isoformat(),
            'days': period_days,
            'prev_start': prev_start_d.isoformat(),
            'prev_end': prev_end_d.isoformat(),
            'granularity': grain,
            'tz': tz,
            'agent': agent,
            'model': model,
            'device_id': device_id,
        },
        'accounting_mode': accounting_mode,
        'currency_display': config['currency_display'],
        'fx': {
            'usd_to_cny': fx_rate,
            'updated_at': fx.get('updated_at'),
            'source': fx.get('source'),
        },
        'summary': {
            'api_spend_usd': round(cur_api_total, 4),
            'actual_spend_usd': round(cur_actual_usd, 4),
            'display_spend_usd': round(cur_display, 4),
            'subscription_prorated_usd': round(cur_sub_prorated_usd, 4),
            'api_only_spend_usd': round(cur_api_only_usd, 4),
            'daily_avg_api_usd': round(cur_api_total / period_days, 4),
            'daily_avg_actual_usd': round(cur_actual_usd / period_days, 4),
            'daily_avg_display_usd': round(cur_display / period_days, 4),
            'without_cache_usd': round(cur['without_cache_usd'], 4),
            'cache_savings_usd': round(cur['cache_savings_usd'], 4),
            'cache_savings_rate': round(cur_savings_rate, 4) if cur_savings_rate is not None else None,
            'cache_hit_rate': round(cur_cache_rate, 4) if cur_cache_rate is not None else None,
            'blended_per_1m_usd': round(cur_blended, 4) if cur_blended is not None else None,
            'cost_per_request_usd': round(cur_cost_per_req, 4) if cur_cost_per_req is not None else None,
            'cost_per_session_usd': round(cur_cost_per_session, 4) if cur_cost_per_session is not None else None,
            'total_tokens': cur['total_tokens'],
            'priced_tokens': cur['priced_tokens'],
            'unpriced_tokens': cur['unpriced_tokens'],
            'coverage_rate': round(cur_coverage, 4) if cur_coverage is not None else None,
            'unpriced_models': sorted(cur['unpriced_models']),
            'requests': cur['requests'],
            'sessions': cur_sessions,
            'long_context_requests': cur['long_context_requests'],
            'long_context_premium_usd': round(cur['long_context_premium_usd'], 4),
            'top10_session_share_pct': round((top10_spend / cur_api_total) * 100.0, 2) if cur_api_total > 0 else 0.0,
        },
        'comparison': {
            'prev_api_spend_usd': round(prev_api_total, 4),
            'prev_actual_spend_usd': round(prev_actual_usd, 4),
            'prev_display_spend_usd': round(prev_display, 4),
            'prev_cache_savings_usd': round(prev['cache_savings_usd'], 4),
            'prev_total_tokens': prev['total_tokens'],
            'prev_priced_tokens': prev['priced_tokens'],
            'prev_requests': prev['requests'],
            'prev_sessions': prev_sessions,
            'prev_blended_per_1m_usd': round(prev_blended, 4) if prev_blended is not None else None,
            'prev_cache_hit_rate': round(prev_cache_rate, 4) if prev_cache_rate is not None else None,
            'api_delta_usd': round(cur_api_total - prev_api_total, 4),
            'api_delta_pct': _pct_delta(cur_api_total, prev_api_total),
            'actual_delta_usd': round(cur_actual_usd - prev_actual_usd, 4),
            'actual_delta_pct': _pct_delta(cur_actual_usd, prev_actual_usd),
            'display_delta_usd': round(cur_display - prev_display, 4),
            'display_delta_pct': _pct_delta(cur_display, prev_display),
            'savings_delta_pct': _pct_delta(cur['cache_savings_usd'], prev['cache_savings_usd']),
            'tokens_delta_pct': _pct_delta(float(cur['total_tokens']), float(prev['total_tokens'])),
            'blended_delta_pct': _pct_delta(cur_blended, prev_blended) if (cur_blended is not None and prev_blended is not None) else None,
            'cache_hit_rate_pp': round((cur_cache_rate - prev_cache_rate) * 100.0, 2) if (cur_cache_rate is not None and prev_cache_rate is not None) else None,
            'volume_effect_usd': round(volume_effect_usd, 4),
            'rate_mix_effect_usd': round(rate_mix_effect_usd, 4),
        },
        'cost_structure': cost_structure,
        'kind_breakdown': kind_out,
        'agents': agents_out,
        'top_model_names': top_model_names,
        'series': series_out,
        'models': models_out,
        'top_sessions': top_sessions_out,
        'insights': insights,
    }

    with _LOCK:
        _CACHE[cache_key] = copy.deepcopy(result)
        _CACHE.move_to_end(cache_key)
        while len(_CACHE) > _MAX:
            _CACHE.popitem(last=False)

    return result
