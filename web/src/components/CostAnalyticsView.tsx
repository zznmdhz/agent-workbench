import React, { useMemo, useState } from 'react'
import {
  fmt,
  fmtCacheRate,
  fmtCompact,
  fmtMoney,
  fmtPercent,
  formatDateTime,
} from '../api'
import {
  buildCostAnalyticsCsv,
  buildCostAnalyticsMarkdown,
  copyMarkdown,
  downloadCsv,
  downloadMarkdown,
  sanitizeFilename,
} from '../export'
import {
  getAgentMeta,
  orderedAgents,
  type Agent,
  type BudgetAccountingMode,
  type BudgetCurrency,
  type CostAnalytics,
  type CostAnalyticsModelRow,
  type CostComponentBreakdown,
  type SessionJumpTarget,
} from '../types'

interface CostAnalyticsViewProps {
  data: CostAnalytics | null
  loading: boolean
  currency: BudgetCurrency
  accountingMode: BudgetAccountingMode
  fxRate: number
  onJumpToSession: (target: SessionJumpTarget) => void
  onOpenPricingCatalog: (onlyUnpriced?: boolean) => void
}

type TrendStackMode = 'agent' | 'component' | 'model'
type ModelSortKey =
  | 'spend'
  | 'tokens'
  | 'requests'
  | 'blended'
  | 'cache_rate'
  | 'savings'
  | 'lc_premium'

const COMPONENT_META: Array<{
  key: keyof CostComponentBreakdown
  label: string
  color: string
}> = [
  { key: 'fresh_input', label: '新输入 Token', color: 'var(--tok-fresh, #2563eb)' },
  { key: 'cached_input', label: '缓存读取', color: 'var(--tok-cache-read, #059669)' },
  { key: 'cache_write', label: '缓存写入', color: 'var(--tok-cache-write, #d97706)' },
  { key: 'output', label: '输出 Token', color: 'var(--tok-output, #7c3aed)' },
  { key: 'long_context_premium', label: '长上下文阶梯溢价', color: '#e11d48' },
]

const MODEL_PALETTE = ['#2563eb', '#0891b2', '#7c3aed', '#d97706', '#059669', '#64748b']

function niceAxisMax(val: number): number {
  if (!Number.isFinite(val) || val <= 0) return 1
  const exp = Math.floor(Math.log10(val))
  const mag = Math.pow(10, exp)
  const norm = val / mag
  if (norm <= 1.2) return 1.2 * mag
  if (norm <= 1.6) return 1.6 * mag
  if (norm <= 2) return 2 * mag
  if (norm <= 2.5) return 2.5 * mag
  if (norm <= 3) return 3 * mag
  if (norm <= 4) return 4 * mag
  if (norm <= 5) return 5 * mag
  if (norm <= 6) return 6 * mag
  if (norm <= 8) return 8 * mag
  return 10 * mag
}

function fmtAxisMoney(usd: number, currency: BudgetCurrency, fxRate: number): string {
  const rate = fxRate > 0 && Number.isFinite(fxRate) ? fxRate : 7.25
  const val = currency === 'CNY' ? usd * rate : usd
  const sym = currency === 'CNY' ? '¥' : '$'
  if (val === 0) return `${sym}0`
  if (val >= 1000) return `${sym}${Math.round(val).toLocaleString('en-US')}`
  if (val >= 100) return `${sym}${val.toFixed(0)}`
  if (val >= 1) return `${sym}${val.toFixed(1)}`
  return `${sym}${val.toFixed(2)}`
}

function DeltaBadge({
  pct,
  invertGood = false,
  suffix = '%',
  title,
}: {
  pct: number | null | undefined
  invertGood?: boolean
  suffix?: string
  title?: string
}) {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) {
    return (
      <span className="awbDeltaBadge is-flat" title={title || '上个同等周期无基准数据'}>
        环比 —
      </span>
    )
  }
  const abs = Math.abs(pct)
  const dir = abs < 0.05 ? 'flat' : pct > 0 ? 'up' : 'down'
  const tone =
    dir === 'flat'
      ? 'is-flat'
      : (dir === 'up' && !invertGood) || (dir === 'down' && invertGood)
        ? 'is-good'
        : 'is-bad'
  const arrow = dir === 'up' ? '↑' : dir === 'down' ? '↓' : '→'
  const sign = pct > 0 ? '+' : ''
  return (
    <span className={`awbDeltaBadge ${tone}`} title={title}>
      {arrow} {sign}
      {pct.toFixed(1)}
      {suffix}
    </span>
  )
}

function shortPeriodLabel(period: string, grain: 'day' | 'week' | 'month'): string {
  if (grain === 'month') return period.slice(0, 7)
  return period.slice(5)
}

function granularityLabel(grain: 'day' | 'week' | 'month'): string {
  if (grain === 'month') return '按月'
  if (grain === 'week') return '按周'
  return '按日'
}

export function CostAnalyticsView({
  data,
  loading,
  currency,
  accountingMode,
  fxRate,
  onJumpToSession,
  onOpenPricingCatalog,
}: CostAnalyticsViewProps) {
  const [stackMode, setStackMode] = useState<TrendStackMode>('agent')
  const [showAvgLine, setShowAvgLine] = useState(true)
  const [showNoCacheLine, setShowNoCacheLine] = useState(false)
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)

  const [modelQuery, setModelQuery] = useState('')
  const [modelSort, setModelSort] = useState<ModelSortKey>('spend')
  const [modelAsc, setModelAsc] = useState(false)
  const [expandedModelKey, setExpandedModelKey] = useState<string | null>(null)
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied'>('idle')

  const money = (usd: number | null | undefined, fallback = '—') =>
    fmtMoney(usd, currency, fxRate, fallback)

  const summary = data?.summary ?? null
  const comp = data?.comparison ?? null
  const range = data?.range ?? null
  const series = data?.series ?? []

  // Legend items for current stacked trend mode
  const stackLegend = useMemo(() => {
    if (stackMode === 'agent') {
      const present = orderedAgents(Object.keys(data?.agents || {})).filter(
        a => (data?.agents[a]?.api_equivalent_usd || 0) > 0,
      )
      const list = present.length ? present : orderedAgents(Object.keys(data?.agents || {}))
      return list.map(a => ({
        key: a,
        label: getAgentMeta(a).label,
        color: getAgentMeta(a).color,
      }))
    }
    if (stackMode === 'component') {
      return COMPONENT_META.map(c => ({ key: c.key, label: c.label, color: c.color }))
    }
    const names = [...(data?.top_model_names || [])]
    const hasOther = series.some(p => (p.by_model['其他模型'] || 0) > 0)
    if (hasOther) names.push('其他模型')
    return names.map((name, idx) => ({
      key: name,
      label: name,
      color: MODEL_PALETTE[idx % MODEL_PALETTE.length],
    }))
  }, [stackMode, data?.agents, data?.top_model_names, series])

  // Filtered & sorted model matrix
  const sortedModels = useMemo(() => {
    const list = data?.models || []
    const q = modelQuery.trim().toLowerCase()
    const filtered = q
      ? list.filter(
          m =>
            m.model.toLowerCase().includes(q) ||
            m.agent.toLowerCase().includes(q) ||
            getAgentMeta(m.agent).label.toLowerCase().includes(q),
        )
      : list
    const factor = modelAsc ? 1 : -1
    return [...filtered].sort((a, b) => {
      const pick = (m: CostAnalyticsModelRow): number => {
        switch (modelSort) {
          case 'spend':
            return m.spend_usd ?? -1
          case 'tokens':
            return m.total_tokens
          case 'requests':
            return m.requests
          case 'blended':
            return m.blended_per_1m_usd ?? -1
          case 'cache_rate':
            return m.cache_hit_rate ?? -1
          case 'savings':
            return m.savings_usd ?? -1
          case 'lc_premium':
            return m.long_context_premium_usd
        }
      }
      const diff = pick(a) - pick(b)
      if (diff !== 0) return diff * factor
      return (b.total_tokens - a.total_tokens) * (modelAsc ? -1 : 1)
    })
  }, [data?.models, modelQuery, modelSort, modelAsc])

  const toggleSort = (key: ModelSortKey) => {
    if (modelSort === key) {
      setModelAsc(v => !v)
    } else {
      setModelSort(key)
      setModelAsc(false)
    }
  }

  const sortArrow = (key: ModelSortKey) =>
    modelSort === key ? (modelAsc ? ' ↑' : ' ↓') : ''

  const handleCopyMd = async () => {
    if (!data) return
    const md = buildCostAnalyticsMarkdown(data, currency, fxRate, accountingMode)
    const ok = await copyMarkdown(md)
    if (ok) {
      setCopyStatus('copied')
      window.setTimeout(() => setCopyStatus('idle'), 2000)
    }
  }

  const handleDownloadMd = () => {
    if (!data) return
    const md = buildCostAnalyticsMarkdown(data, currency, fxRate, accountingMode)
    downloadMarkdown(
      sanitizeFilename(`awb-cost-${data.range.start}-to-${data.range.end}`),
      md,
    )
  }

  const handleDownloadCsv = () => {
    if (!data) return
    const { headers, rows } = buildCostAnalyticsCsv(data, currency, fxRate)
    downloadCsv(
      sanitizeFilename(`awb-cost-${data.range.start}-to-${data.range.end}`),
      headers,
      rows,
    )
  }

  // Chart calculations (always displays equivalent API breakdown for component/model/agent stacks;
  // overlays actual_usd marker when accountingMode === 'actual_billing')
  const chartGeom = useMemo(() => {
    const W = 820
    const H = 250
    const padL = 78
    const padR = 18
    const padT = 18
    const padB = 34
    const innerW = W - padL - padR
    const innerH = H - padT - padB
    const mult = currency === 'CNY' && fxRate > 0 ? fxRate : 1

    let rawMax = 0
    for (const p of series) {
      rawMax = Math.max(rawMax, p.api_usd, accountingMode === 'actual_billing' ? p.actual_usd : 0)
      if (showNoCacheLine) rawMax = Math.max(rawMax, p.without_cache_usd)
    }
    // Compute clean tick ceiling in the displayed currency so CNY/USD ticks are both crisp
    const yMax = niceAxisMax((rawMax || 1) * mult) / mult
    const avgVal =
      series.length > 0
        ? series.reduce((acc, p) => acc + p.api_usd, 0) / series.length
        : 0

    const count = Math.max(1, series.length)
    const slotW = innerW / count
    const barW = Math.max(4, Math.min(34, slotW * 0.64))
    const labelEvery = count <= 10 ? 1 : count <= 20 ? 2 : count <= 35 ? 4 : Math.ceil(count / 10)

    const yOf = (val: number) => padT + innerH - Math.min(1, Math.max(0, val / yMax)) * innerH

    const noCachePath =
      showNoCacheLine && series.length > 1
        ? series
            .map((p, idx) => {
              const cx = padL + idx * slotW + slotW / 2
              const cy = yOf(p.without_cache_usd)
              return `${idx === 0 ? 'M' : 'L'}${cx.toFixed(1)},${cy.toFixed(1)}`
            })
            .join(' ')
        : ''

    return { W, H, padL, padR, padT, padB, innerW, innerH, yMax, avgVal, slotW, barW, labelEvery, yOf, noCachePath }
  }, [series, showNoCacheLine, accountingMode, currency, fxRate])

  if (!data && loading) {
    return (
      <section className="awbCard awbFinopsEmpty">
        <p>正在核算所选时间段的成本与环比归因数据…</p>
      </section>
    )
  }

  if (!data || !summary || !comp || !range) {
    return (
      <section className="awbCard awbFinopsEmpty">
        <p>暂无成本分析数据，请在顶部选择有效日期区间后重试。</p>
      </section>
    )
  }

  const mainSpend =
    accountingMode === 'equivalent_api' ? summary.api_spend_usd : summary.actual_spend_usd
  const mainDaily =
    accountingMode === 'equivalent_api' ? summary.daily_avg_api_usd : summary.daily_avg_actual_usd
  const mainDeltaPct =
    accountingMode === 'equivalent_api' ? comp.api_delta_pct : comp.actual_delta_pct
  const mainPrevSpend =
    accountingMode === 'equivalent_api' ? comp.prev_api_spend_usd : comp.prev_actual_spend_usd

  const hoveredPoint = hoveredIdx != null ? series[hoveredIdx] ?? null : null

  // Bridge bar scaling
  const bridgeMax = Math.max(
    0.01,
    comp.prev_api_spend_usd,
    summary.api_spend_usd,
    Math.abs(comp.volume_effect_usd),
    Math.abs(comp.rate_mix_effect_usd),
  )

  return (
    <div className="awbFinopsWorkspace">
      {/* Sub-header with period summary & report export */}
      <div className="awbFinopsHeader">
        <div className="awbFinopsHeaderMeta">
          <span className="awbRangePill tnum">
            {range.start === range.end ? range.start : `${range.start} — ${range.end}`} · 共{' '}
            {range.days} 天
          </span>
          <span className="awbFinopsCompareHint tnum">
            环比对照：{range.prev_start === range.prev_end ? range.prev_start : `${range.prev_start} — ${range.prev_end}`}
          </span>
          {range.agent && (
            <span className="awbTag is-info">平台：{getAgentMeta(range.agent).label}</span>
          )}
          {range.model && <span className="awbTag is-info">模型：{range.model}</span>}
          {loading && <span className="awbTag is-info">更新中…</span>}
        </div>
        <div className="awbExportGroup">
          <button
            type="button"
            className="awbBtnGhost awbBtnCompact"
            onClick={() => void handleCopyMd()}
          >
            {copyStatus === 'copied' ? '已复制 MD' : '复制报告 MD'}
          </button>
          <button
            type="button"
            className="awbBtnGhost awbBtnCompact"
            onClick={handleDownloadMd}
          >
            导出 MD
          </button>
          <button
            type="button"
            className="awbBtnGhost awbBtnCompact"
            onClick={handleDownloadCsv}
          >
            导出 CSV
          </button>
        </div>
      </div>

      {/* 1. Core FinOps KPI Strip (4 cards with PoP delta badges) */}
      <section className="awbFinopsKpiGrid" aria-label="区间核心成本指标">
        <article className="awbKpiCard is-hero">
          <div className="awbKpiLabel">
            <span>
              {accountingMode === 'equivalent_api' ? '区间等效 API 总投入' : '区间实付账单总投入'}
            </span>
            <DeltaBadge
              pct={mainDeltaPct}
              invertGood
              title={`上期（${range.prev_start} 至 ${range.prev_end}）：${money(mainPrevSpend)}`}
            />
          </div>
          <div className="awbKpiValue tnum">{money(mainSpend)}</div>
          <div className="awbKpiSub tnum">
            日均 <b>{money(mainDaily)}</b> · 上期 {money(mainPrevSpend)}
          </div>
          <div className="awbKpiFoot tnum">
            {accountingMode === 'equivalent_api' ? (
              <>
                <span>实付折算 {money(summary.actual_spend_usd)}</span>
                <span>
                  {fmt(summary.requests)} 次 · {fmt(summary.sessions)} 会话
                </span>
              </>
            ) : (
              <>
                <span>订阅折算 {money(summary.subscription_prorated_usd)}</span>
                <span>API 实付 {money(summary.api_only_spend_usd)}</span>
              </>
            )}
          </div>
        </article>

        <article className="awbKpiCard">
          <div className="awbKpiLabel">
            <span>Prompt Cache 净节省</span>
            <DeltaBadge
              pct={comp.savings_delta_pct}
              title={`上期缓存节省：${money(comp.prev_cache_savings_usd)}`}
            />
          </div>
          <div className="awbKpiValue tnum is-positive">{money(summary.cache_savings_usd)}</div>
          <div className="awbKpiSub tnum">
            综合节省率 <b>{fmtPercent(summary.cache_savings_rate)}</b> · 缓存命中{' '}
            {fmtCacheRate(summary.cache_hit_rate)}
          </div>
          <div className="awbKpiFoot tnum">
            <span>无缓存原价 {money(summary.without_cache_usd)}</span>
            {comp.cache_hit_rate_pp != null && (
              <span>
                命中率环比 {comp.cache_hit_rate_pp >= 0 ? '+' : ''}
                {comp.cache_hit_rate_pp.toFixed(1)} pp
              </span>
            )}
          </div>
        </article>

        <article className="awbKpiCard">
          <div className="awbKpiLabel">
            <span>综合单位成本（Blended）</span>
            <DeltaBadge
              pct={comp.blended_delta_pct}
              invertGood
              title={`上期综合单价：${comp.prev_blended_per_1m_usd != null ? `${money(comp.prev_blended_per_1m_usd)} / 1M` : '—'}`}
            />
          </div>
          <div className="awbKpiValue tnum">
            {summary.blended_per_1m_usd != null ? money(summary.blended_per_1m_usd) : '—'}
            <small className="awbKpiUnit"> / 1M</small>
          </div>
          <div className="awbKpiSub tnum">
            单次调用 <b>{money(summary.cost_per_request_usd)}</b> · 单会话{' '}
            <b>{money(summary.cost_per_session_usd)}</b>
          </div>
          <div className="awbKpiFoot tnum">
            <span>已定价 {fmtCompact(summary.priced_tokens)} Token</span>
            <span>
              长上下文溢价 {money(summary.long_context_premium_usd)}
            </span>
          </div>
        </article>

        <article className="awbKpiCard">
          <div className="awbKpiLabel">
            <span>定价覆盖与数据健康</span>
            {summary.unpriced_models.length > 0 ? (
              <button
                type="button"
                className="awbTag is-warn awbTagBtn"
                onClick={() => onOpenPricingCatalog(true)}
                title="点击前往定价目录补录未定价模型"
              >
                {summary.unpriced_models.length} 模型未定价 →
              </button>
            ) : (
              <span className="awbTag is-ok">100% 覆盖</span>
            )}
          </div>
          <div className="awbKpiValue tnum">{fmtPercent(summary.coverage_rate)}</div>
          <div className="awbGaugeWrap" aria-hidden="true">
            <div className="awbGaugeTrack">
              <div
                className="awbGaugeFill"
                style={{
                  width: `${Math.min(100, Math.max(0, (summary.coverage_rate || 0) * 100))}%`,
                }}
              />
            </div>
          </div>
          <div className="awbKpiFoot tnum">
            <span>总处理 {fmtCompact(summary.total_tokens)} Token</span>
            <span>
              未定价 {fmtCompact(summary.unpriced_tokens)}
            </span>
          </div>
        </article>
      </section>

      {/* 2. Adaptive Period Cost Trend & Structural Breakdown Chart */}
      <section className="awbCard" aria-label="区间成本趋势与结构对比">
        <div className="awbCardHead">
          <div>
            <h3>
              区间成本趋势（{granularityLabel(range.granularity)} · 共 {series.length} 个周期）
            </h3>
            <p className="awbMuted">
              按等效 API 成本堆叠展示资金流向；悬停柱体查看该周期拆解、无缓存原价与缓存节省
            </p>
          </div>
          <div className="awbFinopsChartControls">
            <div className="awbSegmented" role="group" aria-label="堆叠维度">
              <button
                type="button"
                className={stackMode === 'agent' ? 'is-active' : ''}
                onClick={() => setStackMode('agent')}
              >
                按平台
              </button>
              <button
                type="button"
                className={stackMode === 'component' ? 'is-active' : ''}
                onClick={() => setStackMode('component')}
              >
                按成本构成
              </button>
              <button
                type="button"
                className={stackMode === 'model' ? 'is-active' : ''}
                onClick={() => setStackMode('model')}
              >
                按 Top 模型
              </button>
            </div>
            <label className="awbInlineCheck">
              <input
                type="checkbox"
                checked={showAvgLine}
                onChange={e => setShowAvgLine(e.target.checked)}
              />
              <span>均值线</span>
            </label>
            <label className="awbInlineCheck">
              <input
                type="checkbox"
                checked={showNoCacheLine}
                onChange={e => setShowNoCacheLine(e.target.checked)}
              />
              <span>无缓存原价线</span>
            </label>
          </div>
        </div>

        <div className="awbFinopsLegend">
          {stackLegend.map(item => (
            <span key={item.key} className="awbLegendItem">
              <i style={{ background: item.color }} />
              {item.label}
            </span>
          ))}
          {showAvgLine && (
            <span className="awbLegendItem">
              <i className="is-dashed-line" />
              区间均值 ({money(chartGeom.avgVal)})
            </span>
          )}
          {showNoCacheLine && (
            <span className="awbLegendItem">
              <i className="is-nocache-line" />
              无缓存原价
            </span>
          )}
        </div>

        {series.length === 0 ? (
          <div className="awbEmptyInline">所选区间暂无趋势数据</div>
        ) : (
          <div className="awbFinopsChartWrap">
            <svg
              viewBox={`0 0 ${chartGeom.W} ${chartGeom.H}`}
              className="awbFinopsSvg"
              role="img"
              aria-label="区间成本趋势柱状图"
              onMouseLeave={() => setHoveredIdx(null)}
            >
              {/* Horizontal grid & Y axis */}
              {[0, 0.25, 0.5, 0.75, 1].map(ratio => {
                const val = chartGeom.yMax * ratio
                const y = chartGeom.yOf(val)
                return (
                  <g key={ratio}>
                    <line
                      x1={chartGeom.padL}
                      x2={chartGeom.W - chartGeom.padR}
                      y1={y}
                      y2={y}
                      className="awbGridLine"
                    />
                    <text
                      x={chartGeom.padL - 8}
                      y={y + 4}
                      textAnchor="end"
                      className="awbAxisText tnum"
                    >
                      {fmtAxisMoney(val, currency, fxRate)}
                    </text>
                  </g>
                )
              })}

              {/* Stacked bars */}
              {series.map((p, idx) => {
                const x = chartGeom.padL + idx * chartGeom.slotW + (chartGeom.slotW - chartGeom.barW) / 2
                let accUsd = 0
                const segments = stackLegend.map(leg => {
                  const v =
                    stackMode === 'agent'
                      ? p.by_agent[leg.key] || 0
                      : stackMode === 'component'
                        ? p.by_component[leg.key as keyof CostComponentBreakdown] || 0
                        : p.by_model[leg.key] || 0
                  const yBottom = chartGeom.yOf(accUsd)
                  accUsd += v
                  const yTop = chartGeom.yOf(accUsd)
                  return {
                    key: leg.key,
                    color: leg.color,
                    y: yTop,
                    h: Math.max(0, yBottom - yTop),
                    v,
                  }
                })
                const isHover = hoveredIdx === idx
                return (
                  <g
                    key={p.period}
                    onMouseEnter={() => setHoveredIdx(idx)}
                    style={{ cursor: 'pointer' }}
                  >
                    {isHover && (
                      <rect
                        x={chartGeom.padL + idx * chartGeom.slotW}
                        y={chartGeom.padT}
                        width={chartGeom.slotW}
                        height={chartGeom.innerH}
                        className="awbChartHoverBand"
                      />
                    )}
                    {segments.map(
                      seg =>
                        seg.h > 0.3 && (
                          <rect
                            key={seg.key}
                            x={x}
                            y={seg.y}
                            width={chartGeom.barW}
                            height={seg.h}
                            fill={seg.color}
                            rx={1.5}
                            opacity={hoveredIdx == null || isHover ? 0.92 : 0.45}
                          />
                        ),
                    )}
                    {/* Transparent full-height hit target */}
                    <rect
                      x={chartGeom.padL + idx * chartGeom.slotW}
                      y={chartGeom.padT}
                      width={chartGeom.slotW}
                      height={chartGeom.innerH}
                      fill="transparent"
                    />
                    {(idx % chartGeom.labelEvery === 0 || idx === series.length - 1) && (
                      <text
                        x={chartGeom.padL + idx * chartGeom.slotW + chartGeom.slotW / 2}
                        y={chartGeom.H - 10}
                        textAnchor="middle"
                        className="awbAxisText tnum"
                      >
                        {shortPeriodLabel(p.period, range.granularity)}
                      </text>
                    )}
                  </g>
                )
              })}

              {/* Average dashed line */}
              {showAvgLine && chartGeom.avgVal > 0 && (
                <line
                  x1={chartGeom.padL}
                  x2={chartGeom.W - chartGeom.padR}
                  y1={chartGeom.yOf(chartGeom.avgVal)}
                  y2={chartGeom.yOf(chartGeom.avgVal)}
                  className="awbAvgRefLine"
                />
              )}

              {/* Without-cache reference line */}
              {chartGeom.noCachePath && (
                <path d={chartGeom.noCachePath} fill="none" className="awbNoCachePath" />
              )}
            </svg>

            {/* Interactive inspection strip */}
            <div className="awbChartReadout tnum">
              {hoveredPoint ? (
                <>
                  <strong>{hoveredPoint.period}</strong>
                  <span>等效花费 {money(hoveredPoint.api_usd)}</span>
                  <span>缓存节省 {money(hoveredPoint.cache_savings_usd)}</span>
                  <span>无缓存原价 {money(hoveredPoint.without_cache_usd)}</span>
                  <span>
                    {fmtCompact(hoveredPoint.total_tokens)} Token · {fmt(hoveredPoint.requests)} 次
                  </span>
                </>
              ) : (
                <span className="awbMuted">
                  悬停柱体查看单周期花费拆解 · 区间合计等效 {money(summary.api_spend_usd)}，缓存节省{' '}
                  {money(summary.cache_savings_usd)}
                </span>
              )}
            </div>
          </div>
        )}
      </section>

      {/* 3. Three-Column Deep Attribution: Cost Structure | Human vs Bg | PoP Volume-Rate Bridge */}
      <section className="awbFinopsAttrGrid" aria-label="深度成本归因">
        {/* 3A: 5-Part Token Cost Waterfall */}
        <article className="awbCard">
          <div className="awbCardHead">
            <div>
              <h3>Token 成本五维结构</h3>
              <p className="awbMuted">精确拆解资金去向，独立剥离长上下文阶梯溢价</p>
            </div>
          </div>
          <div className="awbStructureList">
            {data.cost_structure.items.map(item => {
              const meta = COMPONENT_META.find(c => c.key === item.key)
              const color = meta?.color || 'var(--accent)'
              return (
                <div key={item.key} className="awbStructureRow">
                  <div className="awbStructureTop">
                    <span className="awbStructureLabel">
                      <i style={{ background: color }} />
                      {item.label}
                    </span>
                    <span className="awbStructureVal tnum">
                      <b>{money(item.usd)}</b>
                      <small>{item.share_pct.toFixed(1)}%</small>
                    </span>
                  </div>
                  <div className="awbMiniBarTrack">
                    <div
                      className="awbMiniBarFill"
                      style={{
                        width: `${Math.min(100, Math.max(item.usd > 0 ? 1.5 : 0, item.share_pct))}%`,
                        background: color,
                      }}
                    />
                  </div>
                </div>
              )
            })}
          </div>
          <div className="awbAttrFoot tnum">
            <span>五项精确加总 = {money(data.cost_structure.total_usd)}</span>
            {summary.long_context_requests > 0 && (
              <span>超长请求 {fmt(summary.long_context_requests)} 次</span>
            )}
          </div>
        </article>

        {/* 3B: Human vs Background/Subagent Attribution */}
        <article className="awbCard">
          <div className="awbCardHead">
            <div>
              <h3>人工交互 vs 后台子任务</h3>
              <p className="awbMuted">按会话类型拆解花费占比与单位效率</p>
            </div>
          </div>
          <div className="awbProportionBar" role="img" aria-label="人工交互与后台任务花费占比">
            {data.kind_breakdown.interactive.share_pct > 0 && (
              <span
                style={{
                  width: `${data.kind_breakdown.interactive.share_pct}%`,
                  background: '#0d9488',
                }}
                title={`人工交互 ${data.kind_breakdown.interactive.share_pct.toFixed(1)}%`}
              />
            )}
            {data.kind_breakdown.internal.share_pct > 0 && (
              <span
                style={{
                  width: `${data.kind_breakdown.internal.share_pct}%`,
                  background: '#7c3aed',
                }}
                title={`后台子任务 ${data.kind_breakdown.internal.share_pct.toFixed(1)}%`}
              />
            )}
            {data.kind_breakdown.unknown.share_pct > 0 && (
              <span
                style={{
                  width: `${data.kind_breakdown.unknown.share_pct}%`,
                  background: '#94a3b8',
                }}
                title={`来源未明 ${data.kind_breakdown.unknown.share_pct.toFixed(1)}%`}
              />
            )}
          </div>
          <div className="awbKindCostList">
            {(
              [
                { key: 'interactive', label: '人工交互', color: '#0d9488' },
                { key: 'internal', label: '后台子任务 / Cron', color: '#7c3aed' },
                { key: 'unknown', label: '来源未明', color: '#94a3b8' },
              ] as const
            ).map(item => {
              const row = data.kind_breakdown[item.key]
              return (
                <div key={item.key} className="awbKindCostItem">
                  <div className="awbKindCostHead">
                    <span className="awbStructureLabel">
                      <i style={{ background: item.color }} />
                      {item.label}
                    </span>
                    <span className="tnum">
                      <b>{money(row.spend_usd)}</b>{' '}
                      <small className="awbMuted">({row.share_pct.toFixed(1)}%)</small>
                    </span>
                  </div>
                  <div className="awbKindCostMeta tnum">
                    <span>{fmt(row.sessions)} 会话</span>
                    <span>{fmt(row.requests)} 次</span>
                    <span>
                      单价 {row.blended_per_1m_usd != null ? `${money(row.blended_per_1m_usd)}/1M` : '—'}
                    </span>
                    <span>缓存 {fmtCacheRate(row.cache_hit_rate)}</span>
                  </div>
                </div>
              )
            })}
          </div>
        </article>

        {/* 3C: Period-over-Period Volume vs Rate/Mix Bridge */}
        <article className="awbCard">
          <div className="awbCardHead">
            <div>
              <h3>环比波动归因（价量分解）</h3>
              <p className="awbMuted">
                对比 {range.prev_start} 至 {range.prev_end}（等效 API 口径）
              </p>
            </div>
            <DeltaBadge pct={comp.api_delta_pct} invertGood />
          </div>
          <div className="awbBridgeList tnum">
            <div className="awbBridgeRow">
              <div className="awbBridgeTop">
                <span>上期总成本</span>
                <b>{money(comp.prev_api_spend_usd)}</b>
              </div>
              <div className="awbMiniBarTrack">
                <div
                  className="awbMiniBarFill"
                  style={{
                    width: `${(comp.prev_api_spend_usd / bridgeMax) * 100}%`,
                    background: '#94a3b8',
                  }}
                />
              </div>
            </div>

            <div className="awbBridgeRow">
              <div className="awbBridgeTop">
                <span>
                  ① 用量变化效应
                  <small className="awbMuted">（Token 量变动）</small>
                </span>
                <b className={comp.volume_effect_usd > 0 ? 'is-cost-up' : 'is-cost-down'}>
                  {comp.volume_effect_usd >= 0 ? '+' : ''}
                  {money(comp.volume_effect_usd)}
                </b>
              </div>
              <div className="awbMiniBarTrack">
                <div
                  className="awbMiniBarFill"
                  style={{
                    width: `${(Math.abs(comp.volume_effect_usd) / bridgeMax) * 100}%`,
                    background: comp.volume_effect_usd > 0 ? '#f59e0b' : '#10b981',
                  }}
                />
              </div>
            </div>

            <div className="awbBridgeRow">
              <div className="awbBridgeTop">
                <span>
                  ② 单价/结构效应
                  <small className="awbMuted">（模型切换与缓存率）</small>
                </span>
                <b className={comp.rate_mix_effect_usd > 0 ? 'is-cost-up' : 'is-cost-down'}>
                  {comp.rate_mix_effect_usd >= 0 ? '+' : ''}
                  {money(comp.rate_mix_effect_usd)}
                </b>
              </div>
              <div className="awbMiniBarTrack">
                <div
                  className="awbMiniBarFill"
                  style={{
                    width: `${(Math.abs(comp.rate_mix_effect_usd) / bridgeMax) * 100}%`,
                    background: comp.rate_mix_effect_usd > 0 ? '#ef4444' : '#059669',
                  }}
                />
              </div>
            </div>

            <div className="awbBridgeRow is-total">
              <div className="awbBridgeTop">
                <span>本期总成本</span>
                <b>{money(summary.api_spend_usd)}</b>
              </div>
              <div className="awbMiniBarTrack">
                <div
                  className="awbMiniBarFill"
                  style={{
                    width: `${(summary.api_spend_usd / bridgeMax) * 100}%`,
                    background: 'var(--accent, #2563eb)',
                  }}
                />
              </div>
            </div>
          </div>
          <div className="awbAttrFoot tnum">
            <span>
              净变动：{comp.api_delta_usd >= 0 ? '+' : ''}
              {money(comp.api_delta_usd)}
            </span>
            <span>
              Token 环比：
              {comp.tokens_delta_pct != null
                ? `${comp.tokens_delta_pct >= 0 ? '+' : ''}${comp.tokens_delta_pct.toFixed(1)}%`
                : '—'}
            </span>
          </div>
        </article>
      </section>

      {/* 4. Deterministic Optimization Insights */}
      {data.insights.length > 0 && (
        <section className="awbCard" aria-label="数据驱动降本洞察">
          <div className="awbCardHead">
            <div>
              <h3>成本优化洞察（基于本时段真实数据）</h3>
              <p className="awbMuted">自动识别长上下文溢价、低缓存会话、后台任务高价模型与定价缺口</p>
            </div>
          </div>
          <div className="awbInsightGrid">
            {data.insights.map(ins => (
              <div key={ins.id} className={`awbInsightCard is-${ins.severity}`}>
                <div className="awbInsightHead">
                  <span className={`awbTag ${ins.severity === 'warn' ? 'is-warn' : 'is-info'}`}>
                    {ins.severity === 'warn' ? '重点关注' : '优化线索'}
                  </span>
                  {ins.impact_usd != null && (
                    <strong className="tnum">{money(ins.impact_usd)}</strong>
                  )}
                </div>
                <h4>{ins.title}</h4>
                <p>{ins.summary}</p>
                {ins.id === 'unpriced_coverage' && (
                  <button
                    type="button"
                    className="awbBtnGhost awbBtnCompact"
                    onClick={() => onOpenPricingCatalog(true)}
                  >
                    前往定价目录补录 →
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 5. Period Model Cost & Unit Efficiency Matrix */}
      <section className="awbCard" aria-label="区间模型成本与单位效率矩阵">
        <div className="awbCardHead">
          <div>
            <h3>
              区间模型成本与单位效率矩阵（{sortedModels.length} 项）
            </h3>
            <p className="awbMuted">
              点击表头按指标排序；点击任意行展开五维成本拆解与生效单价
            </p>
          </div>
          <input
            type="search"
            className="awbInput awbCompactSearch"
            placeholder="筛选模型或平台…"
            value={modelQuery}
            onChange={e => setModelQuery(e.target.value)}
          />
        </div>

        {sortedModels.length === 0 ? (
          <div className="awbEmptyInline">当前筛选条件下暂无模型用量记录</div>
        ) : (
          <div className="awbTableWrap">
            <table className="awbTable awbFinopsTable">
              <thead>
                <tr>
                  <th>平台 / 模型</th>
                  <th className="is-num is-sortable" onClick={() => toggleSort('requests')}>
                    调用数{sortArrow('requests')}
                  </th>
                  <th className="is-num is-sortable" onClick={() => toggleSort('tokens')}>
                    总 Token{sortArrow('tokens')}
                  </th>
                  <th className="is-num is-sortable" onClick={() => toggleSort('spend')}>
                    等效花费 / 占比{sortArrow('spend')}
                  </th>
                  <th className="is-num is-sortable" onClick={() => toggleSort('blended')}>
                    综合单价 (/1M){sortArrow('blended')}
                  </th>
                  <th className="is-num is-sortable" onClick={() => toggleSort('cache_rate')}>
                    缓存命中{sortArrow('cache_rate')}
                  </th>
                  <th className="is-num is-sortable" onClick={() => toggleSort('savings')}>
                    缓存节省{sortArrow('savings')}
                  </th>
                  <th className="is-num is-sortable" onClick={() => toggleSort('lc_premium')}>
                    长上下文溢价{sortArrow('lc_premium')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {sortedModels.map(m => {
                  const rowKey = `${m.agent}::${m.model}`
                  const isOpen = expandedModelKey === rowKey
                  const agentMeta = getAgentMeta(m.agent)
                  return (
                    <React.Fragment key={rowKey}>
                      <tr
                        className={`is-clickable${isOpen ? ' is-selected' : ''}`}
                        onClick={() => setExpandedModelKey(isOpen ? null : rowKey)}
                      >
                        <td>
                          <div className="awbModelCell">
                            <span
                              className="awbAgentDot"
                              style={{ background: agentMeta.color }}
                              title={agentMeta.label}
                            />
                            <div>
                              <div className="awbModelName">{m.model}</div>
                              <small className="awbMuted">{agentMeta.label}</small>
                            </div>
                            {!m.priced && <span className="awbTag is-warn">未定价</span>}
                          </div>
                        </td>
                        <td className="is-num tnum">{fmt(m.requests)}</td>
                        <td className="is-num tnum">{fmtCompact(m.total_tokens)}</td>
                        <td className="is-num tnum">
                          <b>{m.priced ? money(m.spend_usd) : '未定价'}</b>
                          {m.priced && (
                            <small className="awbMuted"> ({m.share_pct.toFixed(1)}%)</small>
                          )}
                        </td>
                        <td className="is-num tnum">
                          {m.blended_per_1m_usd != null ? money(m.blended_per_1m_usd) : '—'}
                        </td>
                        <td className="is-num tnum">{fmtCacheRate(m.cache_hit_rate)}</td>
                        <td className="is-num tnum is-positive">
                          {m.priced ? money(m.savings_usd) : '—'}
                        </td>
                        <td className="is-num tnum">
                          {m.long_context_requests > 0 ? (
                            <span className="awbLcWarn">
                              {money(m.long_context_premium_usd)}
                              <small> ({fmt(m.long_context_requests)}次)</small>
                            </span>
                          ) : (
                            <span className="awbMuted">—</span>
                          )}
                        </td>
                      </tr>
                      {isOpen && (
                        <tr className="awbDetailRow">
                          <td colSpan={8}>
                            <div className="awbModelExpandGrid tnum">
                              <div>
                                <small className="awbMuted">五维成本拆解</small>
                                <div className="awbExpandChips">
                                  <span>新输入 {money(m.components.fresh_input)}</span>
                                  <span>缓存读 {money(m.components.cached_input)}</span>
                                  <span>缓存写 {money(m.components.cache_write)}</span>
                                  <span>输出 {money(m.components.output)}</span>
                                  <span>长上下文溢价 {money(m.components.long_context_premium)}</span>
                                </div>
                              </div>
                              <div>
                                <small className="awbMuted">Token 与单次效率</small>
                                <div className="awbExpandChips">
                                  <span>新输入 {fmtCompact(m.fresh_input_tokens)}</span>
                                  <span>缓存读 {fmtCompact(m.cached_input_tokens)}</span>
                                  <span>输出 {fmtCompact(m.output_tokens)}</span>
                                  <span>单次均价 {money(m.cost_per_request_usd)}</span>
                                </div>
                              </div>
                              <div>
                                <small className="awbMuted">当前生效单价（USD / 1M）</small>
                                <div className="awbExpandChips">
                                  {m.rate ? (
                                    <>
                                      <span>输入 ${m.rate.input_per_1m}</span>
                                      <span>缓存读 ${m.rate.cached_input_per_1m}</span>
                                      <span>输出 ${m.rate.output_per_1m}</span>
                                      {m.rate.long_context_threshold && (
                                        <span>
                                          &gt;{Math.round(m.rate.long_context_threshold / 1000)}K 阶梯
                                        </span>
                                      )}
                                    </>
                                  ) : (
                                    <button
                                      type="button"
                                      className="awbBtnGhost awbBtnCompact"
                                      onClick={e => {
                                        e.stopPropagation()
                                        onOpenPricingCatalog(true)
                                      }}
                                    >
                                      去定价目录补录单价 →
                                    </button>
                                  )}
                                </div>
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 6. Top-10 High-Cost Sessions (Pareto Hotspots) */}
      <section className="awbCard" aria-label="高成本 Top 10 会话归因">
        <div className="awbCardHead">
          <div>
            <h3>高成本 Top {data.top_sessions.length} 会话（80/20 帕累托归因）</h3>
            <p className="awbMuted">
              前 {data.top_sessions.length} 条会话合计占本时段总等效成本{' '}
              <b className="tnum">{summary.top10_session_share_pct.toFixed(1)}%</b>
              ；点击任意行直达会话浏览器复盘上下文
            </p>
          </div>
        </div>

        {data.top_sessions.length === 0 ? (
          <div className="awbEmptyInline">本时段暂无已定价会话记录</div>
        ) : (
          <div className="awbTableWrap">
            <table className="awbTable awbFinopsTable">
              <thead>
                <tr>
                  <th>#</th>
                  <th>会话标题 / 类型</th>
                  <th>平台 / 主力模型</th>
                  <th className="is-num">调用数</th>
                  <th className="is-num">总 Token</th>
                  <th className="is-num">缓存命中</th>
                  <th className="is-num">等效花费 / 占比</th>
                  <th className="is-num">最近活动</th>
                </tr>
              </thead>
              <tbody>
                {data.top_sessions.map((s, idx) => {
                  const agentMeta = getAgentMeta(s.agent)
                  const kindLabel =
                    s.session_kind === 'interactive'
                      ? '人工'
                      : s.session_kind === 'internal'
                        ? '后台'
                        : '未明'
                  const dayKey = s.last_request ? s.last_request.slice(0, 10) : range.end
                  return (
                    <tr
                      key={`${s.device_id}:${s.agent}:${s.native_id}`}
                      className="is-clickable"
                      onClick={() =>
                        onJumpToSession({
                          agent: s.agent as Agent,
                          native_id: s.native_id,
                          device_id: s.device_id,
                          day: dayKey,
                          title: s.title,
                          session_kind: s.session_kind,
                        })
                      }
                    >
                      <td className="tnum awbMuted">{idx + 1}</td>
                      <td>
                        <div className="awbSessionTitleCell">
                          <span className="awbSessionTitleText" title={s.title}>
                            {s.title}
                          </span>
                          <span
                            className={`awbTag ${
                              s.session_kind === 'interactive'
                                ? 'is-ok'
                                : s.session_kind === 'internal'
                                  ? 'is-info'
                                  : ''
                            }`}
                          >
                            {kindLabel}
                          </span>
                          {s.long_context_requests > 0 && (
                            <span
                              className="awbTag is-warn"
                              title={`触发超长上下文 ${s.long_context_requests} 次，溢价 ${money(s.long_context_premium_usd)}`}
                            >
                              长上下文 ×{s.long_context_requests}
                            </span>
                          )}
                        </div>
                      </td>
                      <td>
                        <div className="awbModelCell">
                          <span
                            className="awbAgentDot"
                            style={{ background: agentMeta.color }}
                          />
                          <div>
                            <div className="awbModelName">{s.primary_model}</div>
                            <small className="awbMuted">{agentMeta.label}</small>
                          </div>
                        </div>
                      </td>
                      <td className="is-num tnum">{fmt(s.requests)}</td>
                      <td className="is-num tnum">{fmtCompact(s.total_tokens)}</td>
                      <td className="is-num tnum">
                        <span
                          className={
                            s.cache_hit_rate != null && s.cache_hit_rate < 0.5 ? 'awbLcWarn' : ''
                          }
                        >
                          {fmtCacheRate(s.cache_hit_rate)}
                        </span>
                      </td>
                      <td className="is-num tnum">
                        <b>{money(s.spend_usd)}</b>
                        <small className="awbMuted"> ({s.share_pct.toFixed(1)}%)</small>
                      </td>
                      <td className="is-num tnum awbMuted">
                        {formatDateTime(s.last_request)}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}
