import { useMemo, useState } from 'react'
import {
  avgTokensPerCall,
  dayOf,
  fmt,
  fmtCacheRate,
  fmtCompact,
  fmtMoney,
  fmtPercent,
  fmtUsd,
  formatDateTime,
  formatDurationCompact,
  formatRelative,
  formatTimeShort,
  friendlyDeviceName,
  requestCountLabel,
  sourceStatusLabel,
} from '../api'
import {
  buildOverviewCsv,
  buildOverviewMarkdown,
  copyMarkdown,
  downloadCsv,
  downloadMarkdown,
} from '../export'
import { HeatmapSection } from './HeatmapSection'
import {
  getAgentMeta,
  orderedAgents,
  precisionLabel,
  type Activity,
  type Agent,
  type ArchiveStatus,
  type BudgetLimitStatus,
  type BudgetStatus,
  type DashboardTab,
  type Freshness,
  type HeatView,
  type OverviewSession,
  type ProjectionMeta,
  type SessionCounts,
  type SessionJumpTarget,
  type Trend,
  type Usage,
} from '../types'

function budgetStatusMeta(status: BudgetLimitStatus): { label: string; tone: string } {
  switch (status) {
    case 'exceeded':
      return { label: '已超限', tone: 'is-err' }
    case 'critical':
      return { label: '临界预警', tone: 'is-err' }
    case 'warn':
      return { label: '达到预警', tone: 'is-warn' }
    case 'ok':
      return { label: '预算内', tone: 'is-ok' }
    default:
      return { label: '未设预算', tone: 'is-info' }
  }
}

interface OverviewSectionProps {
  data: Usage | null
  activity: Activity | null
  freshness: Freshness | null
  sessionCounts: SessionCounts | null
  projectionMeta: ProjectionMeta | null
  archiveStatus: ArchiveStatus | null
  start: string
  end: string
  agent: Agent | ''
  heatView: HeatView
  heatMetric: 'token' | 'time'
  runtimeExpanded: boolean
  loading: boolean
  activityLoading: boolean
  activityError: string
  onSelectAgent: (agent: Agent | '') => void
  onHeatMetricChange: (metric: 'token' | 'time') => void
  onToggleRuntimeExpanded: () => void
  onSelectHeatView: (view: Exclude<HeatView, 'custom'>, anchor?: string) => void
  onDrillDownGlobal: (day: string, grain: 'day' | 'hour' | 'month') => void
  onInspectDaySessions: (day: string) => void
  onJumpToSession: (target: SessionJumpTarget) => void
  onJumpToTab: (tab: DashboardTab) => void
  budgetStatus?: BudgetStatus | null
  onOpenBudget?: () => void
}

function niceMax(value: number): number {
  if (value <= 0) return 100
  const exp = Math.floor(Math.log10(value))
  const mag = Math.pow(10, exp)
  const norm = value / mag
  const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10
  return step * mag
}

function shortPeriodLabel(period: string, grain: 'day' | 'week' | 'month'): string {
  if (grain === 'month') return period.slice(0, 7)
  return period.slice(5, 10)
}

function TokenTrendChart({
  rows,
  grain,
  unattributedTokens,
}: {
  rows: Trend[]
  grain: 'day' | 'week' | 'month'
  unattributedTokens: number
}) {
  const [chartMode, setChartMode] = useState<'stacked' | 'total'>('stacked')
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)

  const hasData = rows.some(r => r.total_tokens > 0)
  const maxVal = useMemo(() => {
    const peak = Math.max(0, ...rows.map(r => r.total_tokens))
    return niceMax(peak)
  }, [rows])

  const W = 880
  const H = 264
  const padL = 56
  const padR = 18
  const padT = 18
  const padB = 34
  const plotW = W - padL - padR
  const plotH = H - padT - padB

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map(ratio => ({
    value: maxVal * ratio,
    y: padT + plotH * (1 - ratio),
  }))

  const count = rows.length
  const slotW = count > 0 ? plotW / count : plotW
  const barW = Math.max(3, Math.min(28, slotW * 0.68))

  const xCenter = (i: number) =>
    count <= 1 ? padL + plotW / 2 : padL + (i + 0.5) * slotW
  const xLine = (i: number) =>
    count <= 1 ? padL + plotW / 2 : padL + (i / (count - 1)) * plotW
  const yPos = (val: number) => padT + plotH - (Math.max(0, val) / maxVal) * plotH

  const tickStep = Math.max(1, Math.ceil(count / 8))
  const hovered = hoverIndex !== null ? rows[hoverIndex] : null
  const hoveredX =
    hoverIndex !== null ? (chartMode === 'stacked' ? xCenter(hoverIndex) : xLine(hoverIndex)) : 0
  const unitLabel = grain === 'day' ? '日' : grain === 'week' ? '周' : '月'

  const areaPath = useMemo(() => {
    if (!rows.length) return ''
    const topPts = rows.map((r, i) => `${xLine(i).toFixed(1)},${yPos(r.total_tokens).toFixed(1)}`)
    const base = (padT + plotH).toFixed(1)
    return `M ${xLine(0).toFixed(1)},${base} L ${topPts.join(' L ')} L ${xLine(rows.length - 1).toFixed(1)},${base} Z`
  }, [rows, maxVal])

  const linePoints = useMemo(
    () => rows.map((r, i) => `${xLine(i).toFixed(1)},${yPos(r.total_tokens).toFixed(1)}`).join(' '),
    [rows, maxVal],
  )

  return (
    <section className="awbCard awbTrendCard" aria-label="Token 趋势分析">
      <div className="awbCardHead">
        <div>
          <h3>Token 处理趋势（按{unitLabel}）</h3>
          <p>
            仅纳入原生边界可确定归属该时间格的用量；支持切换构成堆叠与总量趋势
            {unattributedTokens > 0 && (
              <span className="awbInlineWarn">
                {' '}
                · 另有 {fmtCompact(unattributedTokens)} Token 跨格计入总量
              </span>
            )}
          </p>
        </div>
        <div className="awbSegmented" role="group" aria-label="趋势图表模式">
          <button
            type="button"
            className={chartMode === 'stacked' ? 'is-active' : ''}
            aria-pressed={chartMode === 'stacked'}
            onClick={() => setChartMode('stacked')}
          >
            构成堆叠
          </button>
          <button
            type="button"
            className={chartMode === 'total' ? 'is-active' : ''}
            aria-pressed={chartMode === 'total'}
            onClick={() => setChartMode('total')}
          >
            总量趋势
          </button>
        </div>
      </div>

      {!hasData ? (
        <div className="awbEmptyChart">所选时间范围内暂无可按{unitLabel}归属的用量记录</div>
      ) : (
        <div className="awbChartStage" onPointerLeave={() => setHoverIndex(null)}>
          <svg
            className="awbSvgChart"
            viewBox={`0 0 ${W} ${H}`}
            role="img"
            aria-label={`按${unitLabel}统计的 Token 处理趋势图`}
          >
            <defs>
              <linearGradient id="awbTotalGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--chart-1)" stopOpacity="0.24" />
                <stop offset="100%" stopColor="var(--chart-1)" stopOpacity="0.01" />
              </linearGradient>
            </defs>

            {yTicks.map((tick, idx) => (
              <g key={idx}>
                <line
                  x1={padL}
                  y1={tick.y}
                  x2={W - padR}
                  y2={tick.y}
                  stroke={idx === 0 ? 'var(--chart-axis)' : 'var(--chart-grid)'}
                  strokeDasharray={idx === 0 ? undefined : '3 3'}
                />
                <text
                  x={padL - 8}
                  y={tick.y + 4}
                  textAnchor="end"
                  className="awbAxisText"
                >
                  {tick.value === 0 ? '0' : fmtCompact(tick.value)}
                </text>
              </g>
            ))}

            {chartMode === 'stacked' ? (
              <g>
                {rows.map((row, i) => {
                  const cx = xCenter(i)
                  const x = cx - barW / 2
                  const segs = [
                    { val: row.fresh_input_tokens, color: 'var(--tok-fresh)' },
                    { val: row.cached_input_tokens, color: 'var(--tok-cache-read)' },
                    { val: row.cache_creation_tokens, color: 'var(--tok-cache-write)' },
                    { val: row.output_tokens, color: 'var(--tok-output)' },
                  ]
                  let acc = 0
                  const isHovered = hoverIndex === i
                  return (
                    <g key={row.period} opacity={hoverIndex !== null && !isHovered ? 0.55 : 1}>
                      {segs.map((seg, sIdx) => {
                        if (seg.val <= 0) return null
                        const yBottom = yPos(acc)
                        acc += seg.val
                        const yTop = yPos(acc)
                        const h = Math.max(0.8, yBottom - yTop)
                        return (
                          <rect
                            key={sIdx}
                            x={x}
                            y={yTop}
                            width={barW}
                            height={h}
                            rx={sIdx === 3 ? 2 : 0}
                            fill={seg.color}
                          />
                        )
                      })}
                    </g>
                  )
                })}
              </g>
            ) : (
              <g>
                <path d={areaPath} fill="url(#awbTotalGrad)" />
                <polyline
                  points={linePoints}
                  fill="none"
                  stroke="var(--chart-1)"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                {rows.map((row, i) =>
                  row.total_tokens > 0 && (rows.length <= 32 || hoverIndex === i) ? (
                    <circle
                      key={row.period}
                      cx={xLine(i)}
                      cy={yPos(row.total_tokens)}
                      r={hoverIndex === i ? 5 : 2.8}
                      fill={hoverIndex === i ? 'var(--chart-1)' : 'var(--bg-surface)'}
                      stroke="var(--chart-1)"
                      strokeWidth="2"
                    />
                  ) : null,
                )}
              </g>
            )}

            {hoverIndex !== null && (
              <line
                x1={hoveredX}
                y1={padT}
                x2={hoveredX}
                y2={padT + plotH}
                stroke="var(--chart-crosshair)"
                strokeOpacity="0.4"
                strokeWidth="1"
                strokeDasharray="3 3"
                pointerEvents="none"
              />
            )}

            {rows.map((row, i) => {
              const minGapToEnd = Math.max(2, Math.ceil(tickStep * 0.6))
              const showTick =
                i === 0 ||
                i === count - 1 ||
                (i % tickStep === 0 && count - 1 - i >= minGapToEnd)
              if (!showTick) return null
              const tx = chartMode === 'stacked' ? xCenter(i) : xLine(i)
              return (
                <text
                  key={`tick-${row.period}`}
                  x={tx}
                  y={H - 10}
                  textAnchor={i === 0 ? 'start' : i === count - 1 ? 'end' : 'middle'}
                  className="awbAxisText"
                >
                  {shortPeriodLabel(row.period, grain)}
                </text>
              )
            })}

            {rows.map((row, i) => {
              const hx =
                chartMode === 'stacked'
                  ? padL + i * slotW
                  : i === 0
                    ? padL
                    : (xLine(i - 1) + xLine(i)) / 2
              const hw =
                chartMode === 'stacked'
                  ? slotW
                  : i === 0
                    ? count > 1
                      ? (xLine(1) - xLine(0)) / 2
                      : plotW
                    : i === count - 1
                      ? (xLine(i) - xLine(i - 1)) / 2
                      : (xLine(i + 1) - xLine(i - 1)) / 2
              return (
                <rect
                  key={`hit-${row.period}`}
                  x={Math.max(padL, hx)}
                  y={padT}
                  width={Math.max(4, hw)}
                  height={plotH}
                  fill="transparent"
                  onPointerEnter={() => setHoverIndex(i)}
                  onPointerMove={() => setHoverIndex(i)}
                />
              )
            })}
          </svg>

          {hovered && hoverIndex !== null && (
            <div
              className="awbChartTooltip"
              style={{
                left: `${Math.min(76, Math.max(4, (hoveredX / W) * 100))}%`,
              }}
            >
              <div className="awbTipTitle">
                <strong>{hovered.period}</strong>
                <span className="tnum">{fmt(hovered.total_tokens)} Token</span>
              </div>
              <div className="awbTipGrid">
                <span>
                  <i style={{ background: 'var(--tok-fresh)' }} />
                  新输入
                </span>
                <b className="tnum">{fmt(hovered.fresh_input_tokens)}</b>
                <span>
                  <i style={{ background: 'var(--tok-cache-read)' }} />
                  缓存读
                </span>
                <b className="tnum">{fmt(hovered.cached_input_tokens)}</b>
                <span>
                  <i style={{ background: 'var(--tok-cache-write)' }} />
                  缓存写
                </span>
                <b className="tnum">{fmt(hovered.cache_creation_tokens)}</b>
                <span>
                  <i style={{ background: 'var(--tok-output)' }} />
                  输出
                </span>
                <b className="tnum">{fmt(hovered.output_tokens)}</b>
              </div>
              <div className="awbTipFoot tnum">
                <span>
                  缓存命中{' '}
                  {hovered.input_tokens > 0
                    ? fmtPercent(hovered.cached_input_tokens / hovered.input_tokens)
                    : '—'}
                </span>
                <span>调用 {requestCountLabel(hovered)}</span>
              </div>
            </div>
          )}

          <div className="awbLegendRow">
            <span>
              <i style={{ background: 'var(--tok-fresh)' }} />
              新输入
            </span>
            <span>
              <i style={{ background: 'var(--tok-cache-read)' }} />
              缓存读取
            </span>
            <span>
              <i style={{ background: 'var(--tok-cache-write)' }} />
              缓存写入
            </span>
            <span>
              <i style={{ background: 'var(--tok-output)' }} />
              输出 Token
            </span>
          </div>
        </div>
      )}
    </section>
  )
}

export function OverviewSection({
  data,
  activity,
  freshness,
  sessionCounts,
  projectionMeta,
  archiveStatus,
  start,
  end,
  agent,
  heatView,
  heatMetric,
  runtimeExpanded,
  loading,
  activityLoading,
  activityError,
  onSelectAgent,
  onHeatMetricChange,
  onToggleRuntimeExpanded,
  onSelectHeatView,
  onDrillDownGlobal,
  onInspectDaySessions,
  onJumpToSession,
  onJumpToTab,
  budgetStatus = null,
  onOpenBudget,
}: OverviewSectionProps) {
  const summary = data?.summary
  const sources = data?.sources || {}
  const agentList = useMemo(() => orderedAgents(Object.keys(sources)), [sources])

  const [anomalyTab, setAnomalyTab] = useState<'high_context' | 'low_cache'>('high_context')
  const [anomaliesOpen, setAnomaliesOpen] = useState(true)
  const [showUnpricedList, setShowUnpricedList] = useState(false)
  const [copiedReport, setCopiedReport] = useState(false)

  const deviceNameMap = useMemo(() => {
    const map = new Map<string, string>()
    archiveStatus?.devices.forEach(d => map.set(d.id, friendlyDeviceName(d.name)))
    return map
  }, [archiveStatus])

  const topSessions: OverviewSession[] = useMemo(() => {
    if (!data?.sessions?.length) return []
    return data.sessions
      .filter(
        row =>
          !(
            (row.agent || '').toLowerCase() === 'antigravity' &&
            (row.session_kind === 'internal' || row.session_source === 'subagent')
          ),
      )
      .sort((a, b) => b.total_tokens - a.total_tokens)
      .slice(0, 8)
  }, [data?.sessions])

  const maxSessionTokens = Math.max(1, topSessions[0]?.total_tokens || 1)
  const totalPlatformTokens = useMemo(
    () => agentList.reduce((acc, k) => acc + (sources[k]?.total_tokens || 0), 0),
    [agentList, sources],
  )

  const missingCacheTotal = useMemo(() => {
    const scopeAgents = agent ? [agent] : agentList
    return scopeAgents.reduce(
      (acc, k) =>
        acc + (sources[k]?.missing_cache_read || 0) + (sources[k]?.missing_cache_write || 0),
      0,
    )
  }, [agent, agentList, sources])

  const qualityIssuesCount =
    (data?.unattributed_tokens ? 1 : 0) +
    (data?.unallocated_usage?.length ? 1 : 0) +
    (summary?.request_count_unknown_rows ? 1 : 0) +
    (missingCacheTotal > 0 ? 1 : 0) +
    agentList.filter(k => (sources[k]?.partial_rows || 0) > 0 || (sources[k]?.counter_intervals || 0) > 0)
      .length

  const tokenParts = summary
    ? [
        { key: 'fresh', label: '新输入', value: summary.fresh_input_tokens, color: 'var(--tok-fresh)' },
        { key: 'cache_read', label: '缓存读', value: summary.cached_input_tokens, color: 'var(--tok-cache-read)' },
        { key: 'cache_write', label: '缓存写', value: summary.cache_creation_tokens, color: 'var(--tok-cache-write)' },
        { key: 'output', label: '输出', value: summary.output_tokens, color: 'var(--tok-output)' },
      ]
    : []

  const unknownReq = summary?.request_count_unknown_rows || 0
  const avgPerCall = summary
    ? avgTokensPerCall(summary.total_tokens, summary.requests, unknownReq)
    : '—'
  const cacheRate = summary?.cache_hit_rate ?? null
  const desktopCreated = sessionCounts
    ? (sessionCounts.interactive_sources.desktop || 0) +
      (sessionCounts.interactive_sources.gui || 0)
    : 0

  const kindBreakdown = data?.kind_breakdown ?? null
  const kindItems = useMemo(() => {
    if (!kindBreakdown) return []
    const raw = [
      {
        key: 'interactive' as const,
        label: '人工交互',
        sub: 'interactive',
        color: 'var(--brand-600)',
        row: kindBreakdown.interactive,
      },
      {
        key: 'internal' as const,
        label: '后台子任务',
        sub: 'internal',
        color: 'var(--chart-3)',
        row: kindBreakdown.internal,
      },
      {
        key: 'unknown' as const,
        label: '来源未明',
        sub: 'unknown',
        color: 'var(--ink-faint)',
        row: kindBreakdown.unknown,
      },
    ].filter(item => !!item.row)
    const sumTokens = raw.reduce((acc, item) => acc + (item.row?.total_tokens || 0), 0)
    return raw.map(item => {
      const share = sumTokens > 0 ? item.row.total_tokens / sumTokens : 0
      const hitRate =
        item.row.input_tokens > 0
          ? item.row.cached_input_tokens / item.row.input_tokens
          : null
      return { ...item, share, hitRate }
    })
  }, [kindBreakdown])

  const cost = data?.cost ?? null
  const anomalies = data?.anomalies ?? null
  const highCtxRows = anomalies?.high_context_requests || []
  const lowCacheRows = anomalies?.low_cache_sessions || []
  const highCtxCount = anomalies?.summary?.high_context_count ?? highCtxRows.length
  const lowCacheCount = anomalies?.summary?.low_cache_session_count ?? lowCacheRows.length
  const totalAnomalies = highCtxCount + lowCacheCount

  function handleExportCsv() {
    if (!data) return
    const { headers, rows } = buildOverviewCsv(data, start, end)
    downloadCsv(`awb-overview-${start}_${end}.csv`, headers, rows)
  }

  function handleExportMd() {
    if (!data) return
    const md = buildOverviewMarkdown(data, start, end, agent)
    downloadMarkdown(`awb-overview-${start}_${end}.md`, md)
  }

  async function handleCopyMd() {
    if (!data) return
    const md = buildOverviewMarkdown(data, start, end, agent)
    const ok = await copyMarkdown(md)
    if (ok) {
      setCopiedReport(true)
      window.setTimeout(() => setCopiedReport(false), 1800)
    }
  }

  return (
    <div className="awbStack">
      {/* Executive Summary Bar with One-Click Export */}
      <div className="awbOverviewBar">
        <div className="awbOverviewBarLeft">
          <h2>总览分析</h2>
          <span className="awbMutedText tnum">
            {start} — {end} · {agent ? getAgentMeta(agent).label : '全部平台'}
          </span>
        </div>
        <div className="awbExportGroup" role="group" aria-label="导出总览报表">
          <button
            type="button"
            className="awbBtnSecondary awbBtnSm"
            disabled={!data}
            onClick={() => void handleCopyMd()}
            title="复制 Markdown 格式周报到剪贴板"
          >
            {copiedReport ? '✓ 已复制 Markdown' : '复制 Markdown'}
          </button>
          <button
            type="button"
            className="awbBtnSecondary awbBtnSm"
            disabled={!data}
            onClick={handleExportMd}
            title="下载 Markdown 报表文件"
          >
            导出 MD
          </button>
          <button
            type="button"
            className="awbBtnSecondary awbBtnSm"
            disabled={!data}
            onClick={handleExportCsv}
            title="下载 UTF-8 CSV 报表（Excel/WPS 友好）"
          >
            导出 CSV
          </button>
        </div>
      </div>

      {/* 4 Executive KPI Cards */}
      <section className="awbKpiGrid" aria-label="核心分析指标">
        <article className="awbKpiCard awbKpiPrimary">
          <div className="awbKpiLabel">
            <span>总处理 Token</span>
            <small className="tnum">
              {start} — {end}
            </small>
          </div>
          <div className="awbKpiValue tnum">
            {summary ? fmtCompact(summary.total_tokens) : loading ? '…' : '—'}
          </div>
          <div className="awbKpiSub tnum">
            {summary ? `精确 ${fmt(summary.total_tokens)} Token` : '正在读取底库投影…'}
          </div>
          {summary && (
            <>
              <div
                className="awbProportionBar"
                role="img"
                aria-label={tokenParts.map(p => `${p.label} ${fmt(p.value)}`).join('，')}
              >
                {tokenParts.map(p => {
                  const pct = summary.total_tokens > 0 ? (p.value / summary.total_tokens) * 100 : 0
                  if (pct <= 0) return null
                  return (
                    <span
                      key={p.key}
                      style={{ width: `${pct}%`, background: p.color }}
                      title={`${p.label}：${fmt(p.value)}（${pct.toFixed(1)}%）`}
                    />
                  )
                })}
              </div>
              <div className="awbKpiMiniGrid">
                {tokenParts.map(p => (
                  <div key={p.key}>
                    <span>
                      <i style={{ background: p.color }} />
                      {p.label}
                    </span>
                    <b className="tnum">{fmtCompact(p.value)}</b>
                  </div>
                ))}
              </div>
            </>
          )}
        </article>

        <article className="awbKpiCard">
          <div className="awbKpiLabel">
            <span>缓存效率（Cache Hit Rate）</span>
            {missingCacheTotal > 0 && (
              <span className="awbTag is-warn" title={`当前时段有 ${fmt(missingCacheTotal)} 条原始记录缺失缓存字段，不补算`}>
                缺字段
              </span>
            )}
          </div>
          <div className="awbKpiValue tnum">
            {summary ? fmtCacheRate(cacheRate) : loading ? '…' : '—'}
          </div>
          <div className="awbGaugeWrap" aria-hidden="true">
            <div className="awbGaugeTrack">
              <div
                className="awbGaugeFill"
                style={{ width: `${Math.min(100, Math.max(0, (cacheRate || 0) * 100))}%` }}
              />
            </div>
            <div className="awbGaugeTicks tnum">
              <span>0%</span>
              <span>50%</span>
              <span>100%</span>
            </div>
          </div>
          <div className="awbKpiFoot tnum">
            {summary ? (
              <>
                <span>缓存读 {fmtCompact(summary.cached_input_tokens)}</span>
                <span>总输入 {fmtCompact(summary.input_tokens)}</span>
              </>
            ) : (
              <span>缓存读取 ÷ 全部输入</span>
            )}
          </div>
        </article>

        <article className="awbKpiCard">
          <div className="awbKpiLabel">
            <span>模型调用与单次均耗</span>
            {unknownReq > 0 && (
              <span className="awbTag is-warn" title={`另有 ${fmt(unknownReq)} 项缺调用计数或跨边界`}>
                下界值
              </span>
            )}
          </div>
          <div className="awbKpiDual">
            <div>
              <div className="awbKpiValue tnum">
                {summary ? requestCountLabel(summary) : loading ? '…' : '—'}
              </div>
              <small>已知 API 调用</small>
            </div>
            <div className="awbKpiDivider" />
            <div>
              <div className="awbKpiValueSecondary tnum">{avgPerCall}</div>
              <small>单次均耗 Token</small>
            </div>
          </div>
          <p className="awbKpiNote">
            {unknownReq > 0
              ? `另有 ${fmt(unknownReq)} 项缺调用计数或跨日期（不补 0，不计算均值）。`
              : '按原生 API 调用计入（含后台与辅助模型调用，非人工提问轮次）。'}
          </p>
        </article>

        <article className="awbKpiCard">
          <div className="awbKpiLabel">
            <span>新增顶层对话</span>
            <button
              type="button"
              className="awbLinkBtn"
              onClick={() => onJumpToTab('sessions')}
            >
              浏览会话 →
            </button>
          </div>
          <div className="awbKpiValue tnum">
            {sessionCounts ? fmt(sessionCounts.created.interactive) : '—'}
          </div>
          {sessionCounts ? (
            <>
              <div className="awbMiniChips tnum">
                <span>桌面 {fmt(desktopCreated)}</span>
                <span>后台 {fmt(sessionCounts.created.internal)}</span>
                <span>未明 {fmt(sessionCounts.created.unknown)}</span>
              </div>
              <p className="awbKpiNote">
                {sessionCounts.undated_historical_records > 0
                  ? `另有 ${fmt(sessionCounts.undated_historical_records)} 条历史记录缺创建时间，未分配本期；不按模型筛选。`
                  : '按原生创建时间归属；不把子任务当顶层窗口，后台 Token 仍计入总量。'}
              </p>
            </>
          ) : (
            <p className="awbKpiNote">正在读取原生创建时间与来源分类…</p>
          )}
        </article>
      </section>

      {/* P1 Executive Insight Strip: Interactive vs Internal Split + Cost & Cache Savings */}
      {(kindBreakdown || cost || budgetStatus) && (
        <section className="awbInsightGrid2" aria-label="归属拆解与等价算力估算">
          {/* Left Card: Interactive vs Internal Token Split */}
          <article className="awbCard awbInsightCard">
            <div className="awbCardHead">
              <div>
                <h3>人工对话 vs 后台子任务 · Token 归属拆解</h3>
                <p>区分人工交互与后台子任务 / Cron 驱动的 Token 消耗占比与缓存效率</p>
              </div>
              {kindBreakdown && (
                <span className="awbPrecisionPill tnum">
                  共 {fmt(kindItems.reduce((s, x) => s + (x.row.session_count || 0), 0))} 会话
                </span>
              )}
            </div>

            {!kindBreakdown ? (
              <div className="awbEmptyChart">后端暂未返回会话类型 Token 拆解</div>
            ) : (
              <>
                <div
                  className="awbSplitBar"
                  role="img"
                  aria-label={kindItems
                    .map(k => `${k.label} ${fmtPercent(k.share)}`)
                    .join('，')}
                >
                  {kindItems.map(item =>
                    item.share > 0 ? (
                      <span
                        key={item.key}
                        style={{
                          width: `${Math.max(1.2, item.share * 100)}%`,
                          background: item.color,
                        }}
                        title={`${item.label} (${item.sub})：${fmt(item.row.total_tokens)} Token（${fmtPercent(item.share)}）`}
                      />
                    ) : null,
                  )}
                </div>

                <div className="awbKindCols">
                  {kindItems.map(item => (
                    <div key={item.key} className="awbKindCol">
                      <div className="awbKindColHead">
                        <span className="awbKindLabel">
                          <i style={{ background: item.color }} aria-hidden="true" />
                          <strong>{item.label}</strong>
                        </span>
                        <span className="awbKindPct tnum">{fmtPercent(item.share)}</span>
                      </div>
                      <div
                        className="awbKindVal tnum"
                        title={`精确 ${fmt(item.row.total_tokens)} Token`}
                      >
                        {fmtCompact(item.row.total_tokens)}
                      </div>
                      <div className="awbKindMeta tnum">
                        <span>
                          会话{' '}
                          <b>
                            {item.row.session_count != null
                              ? fmt(item.row.session_count)
                              : '—'}
                          </b>
                        </span>
                        <span>
                          缓存 <b>{item.hitRate === null ? '—' : fmtPercent(item.hitRate)}</b>
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </article>

          {/* Right Card: Equivalent API Cost & Cache Savings */}
          <article className="awbCard awbInsightCard">
            <div className="awbCardHead">
              <div>
                <h3>等价算力估算 &amp; 缓存节省</h3>
                <p>按公开 API 费率折算的参考价值，真实反映 Prompt Cache 成本收益</p>
              </div>
              <span className="awbTag is-info">参考估算</span>
            </div>

            {!cost ? (
              <div className="awbEmptyChart">当前响应尚未附带算力费用估算</div>
            ) : (
              <>
                <div className="awbCostTrio tnum">
                  <div className="awbCostItem is-primary">
                    <small>估算 API 价值</small>
                    <strong>
                      {cost.estimated_spend_usd != null
                        ? fmtUsd(cost.estimated_spend_usd)
                        : '暂无已定价消耗'}
                    </strong>
                    <span>{cost.currency || 'USD'} · 已覆盖模型合计</span>
                  </div>
                  <div className="awbCostItem is-savings">
                    <small>Prompt Cache 节省</small>
                    <strong>
                      {cost.cache_savings_usd != null
                        ? fmtUsd(cost.cache_savings_usd, '—')
                        : '—'}
                    </strong>
                    <span>
                      {cost.without_cache_usd &&
                      cost.without_cache_usd > 0 &&
                      cost.cache_savings_usd != null
                        ? `节省率 ${fmtPercent(cost.cache_savings_usd / cost.without_cache_usd)}`
                        : '相比无缓存全量输入'}
                    </span>
                  </div>
                  <div className="awbCostItem">
                    <small>无缓存原价</small>
                    <strong className="awbCostMuted">
                      {cost.without_cache_usd != null
                        ? fmtUsd(cost.without_cache_usd, '—')
                        : '—'}
                    </strong>
                    <span>若全部按新输入计费</span>
                  </div>
                </div>

                <div className="awbCoverageBlock">
                  <div className="awbCoverageHead tnum">
                    <span>
                      已覆盖定价{' '}
                      <strong>
                        {cost.coverage_ratio != null ? fmtPercent(cost.coverage_ratio) : '—'}
                      </strong>
                    </span>
                    <small>
                      已定价 {fmtCompact(cost.priced_tokens)} · 未定价{' '}
                      {fmtCompact(cost.unpriced_tokens)} Token
                    </small>
                  </div>
                  <div className="awbGaugeTrack" aria-hidden="true">
                    <div
                      className="awbGaugeFill"
                      style={{
                        width: `${Math.min(100, Math.max(0, (cost.coverage_ratio || 0) * 100))}%`,
                      }}
                    />
                  </div>
                </div>

                {cost.unpriced_models && cost.unpriced_models.length > 0 && (
                  <div className="awbUnpricedNotice">
                    <button
                      type="button"
                      className="awbUnpricedToggle"
                      title={cost.unpriced_models.join(', ')}
                      onClick={() => setShowUnpricedList(v => !v)}
                      aria-expanded={showUnpricedList}
                    >
                      <span className="awbTag is-warn">未登记单价</span>
                      <span>
                        另有 <b>{fmt(cost.unpriced_models.length)}</b>{' '}
                        个未登记单价模型（不计入估算，绝不按 $0 充数）
                      </span>
                      <small>{showUnpricedList ? '收起 ▲' : '查看列表 ▼'}</small>
                    </button>
                    {showUnpricedList && (
                      <div className="awbUnpricedChips mono">
                        {cost.unpriced_models.map(m => (
                          <span key={m}>{m}</span>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {cost.note && <p className="awbFinePrint">{cost.note}</p>}
              </>
            )}

            {budgetStatus && (() => {
              const currency = budgetStatus.config.currency_display || 'USD'
              const fx = budgetStatus.fx_usd_to_cny || 7.25
              const hasDayBudget = budgetStatus.today.budget_usd != null && budgetStatus.today.budget_usd > 0
              const hasMonthBudget = budgetStatus.month.budget_usd != null && budgetStatus.month.budget_usd > 0
              const primaryScope = hasDayBudget
                ? {
                    label: '今日预算',
                    utilized: budgetStatus.today.utilized_usd,
                    limit: budgetStatus.today.budget_usd,
                    ratio: budgetStatus.today.utilization_ratio,
                    status: budgetStatus.today.status,
                  }
                : hasMonthBudget
                  ? {
                      label: '本月预算',
                      utilized: budgetStatus.month.utilized_usd,
                      limit: budgetStatus.month.budget_usd,
                      ratio: budgetStatus.month.utilization_ratio,
                      status: budgetStatus.month.status,
                    }
                  : null
              const secondaryScope =
                hasDayBudget && hasMonthBudget
                  ? {
                      label: '本月',
                      utilized: budgetStatus.month.utilized_usd,
                      limit: budgetStatus.month.budget_usd,
                      ratio: budgetStatus.month.utilization_ratio,
                      status: budgetStatus.month.status,
                    }
                  : null
              const openBudget = () => {
                if (onOpenBudget) onOpenBudget()
                else onJumpToTab('budget')
              }
              const badge = primaryScope ? budgetStatusMeta(primaryScope.status) : null
              return (
                <div className="awbOverviewBudgetStrip">
                  <div className="awbOverviewBudgetTop">
                    <div className="awbOverviewBudgetLeft">
                      <span className="awbOverviewBudgetTitle">
                        {primaryScope ? primaryScope.label : '实时预算监控'}
                      </span>
                      {badge ? (
                        <span className={`awbTag ${badge.tone}`}>{badge.label}</span>
                      ) : (
                        <button
                          type="button"
                          className="awbLinkBtn awbOverviewBudgetCta"
                          onClick={openBudget}
                        >
                          设置日/月预算
                        </button>
                      )}
                      {budgetStatus.alerts.length > 0 && (
                        <span className="awbTag is-err tnum">
                          {budgetStatus.alerts.length} 条告警
                        </span>
                      )}
                    </div>
                    <button type="button" className="awbLinkBtn" onClick={openBudget}>
                      进入预算与定价 →
                    </button>
                  </div>

                  {primaryScope ? (
                    <div className="awbOverviewBudgetProgress">
                      <div className="awbOverviewBudgetNums tnum">
                        <span>
                          <strong>{fmtMoney(primaryScope.utilized, currency, fx, '$0.00')}</strong>
                          {' / '}
                          {fmtMoney(primaryScope.limit, currency, fx, '—')}
                          {primaryScope.ratio != null && (
                            <em>（{fmtPercent(primaryScope.ratio, 0)}）</em>
                          )}
                        </span>
                        {secondaryScope && (
                          <span className="awbMutedText">
                            {secondaryScope.label}{' '}
                            {fmtMoney(secondaryScope.utilized, currency, fx, '$0.00')} /{' '}
                            {fmtMoney(secondaryScope.limit, currency, fx, '—')}
                          </span>
                        )}
                      </div>
                      <div className="awbBudgetBarTrack" aria-hidden="true">
                        <div
                          className={`awbBudgetBarFill is-${primaryScope.status}`}
                          style={{
                            width: `${Math.min(100, Math.max(0, (primaryScope.ratio || 0) * 100))}%`,
                          }}
                        />
                      </div>
                    </div>
                  ) : (
                    <div className="awbOverviewBudgetUnset tnum">
                      <span>
                        今日消耗 <b>{fmtMoney(budgetStatus.today.utilized_usd, currency, fx, '$0.00')}</b> · 本月累计{' '}
                        <b>{fmtMoney(budgetStatus.month.utilized_usd, currency, fx, '$0.00')}</b>
                      </span>
                    </div>
                  )}

                  <div className="awbOverviewBudgetFoot tnum">
                    <span>
                      币种 {currency} · 1 USD ≈ ¥{fx.toFixed(2)}
                    </span>
                    <span>
                      官网定价同步：
                      {budgetStatus.pricing_synced_at
                        ? `${formatRelative(budgetStatus.pricing_synced_at)}（${formatTimeShort(budgetStatus.pricing_synced_at)}）`
                        : '尚未同步'}
                    </span>
                  </div>
                </div>
              )
            })()}
          </article>
        </section>
      )}

      {/* P1 Abnormal Consumption & Efficiency Diagnostics */}
      {anomalies && (
        <section className="awbCard awbAnomalyCard" aria-label="异常消耗与效率诊断">
          <div className="awbCardHead">
            <div className="awbAnomalyTitleWrap">
              <div>
                <h3>异常消耗与效率诊断</h3>
                <p className="tnum">
                  监控单次输入 ≥{fmtCompact(anomalies.summary.high_context_threshold)} 的超长上下文请求，以及累计输入 ≥
                  {fmtCompact(anomalies.summary.low_cache_min_input)} 且缓存命中 &lt;
                  {fmtPercent(anomalies.summary.low_cache_threshold, 0)} 的低效会话
                </p>
              </div>
            </div>
            <div className="awbAnomalyControls">
              {totalAnomalies === 0 ? (
                <span className="awbHealthyPill">
                  <i aria-hidden="true" />
                  所选时段未发现异常高上下文或低缓存消耗
                </span>
              ) : (
                <>
                  <div className="awbSegmented" role="tablist" aria-label="异常诊断维度">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={anomalyTab === 'high_context'}
                      className={anomalyTab === 'high_context' ? 'is-active' : ''}
                      onClick={() => {
                        setAnomalyTab('high_context')
                        setAnomaliesOpen(true)
                      }}
                    >
                      单次超长上下文 Top
                      <em className="awbTabCount tnum">{fmt(highCtxCount)}</em>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={anomalyTab === 'low_cache'}
                      className={anomalyTab === 'low_cache' ? 'is-active' : ''}
                      onClick={() => {
                        setAnomalyTab('low_cache')
                        setAnomaliesOpen(true)
                      }}
                    >
                      低缓存命中会话预警
                      <em className="awbTabCount tnum">{fmt(lowCacheCount)}</em>
                    </button>
                  </div>
                  <button
                    type="button"
                    className="awbBtnGhost awbBtnSm"
                    onClick={() => setAnomaliesOpen(v => !v)}
                    aria-expanded={anomaliesOpen}
                  >
                    {anomaliesOpen ? '收起' : '展开'}
                  </button>
                </>
              )}
            </div>
          </div>

          {totalAnomalies > 0 && anomaliesOpen && (
            <>
              {anomalyTab === 'high_context' ? (
                highCtxRows.length === 0 ? (
                  <div className="awbEmptyState">
                    当前时段未触发单次超长上下文（≥{fmtCompact(anomalies.summary.high_context_threshold)}）阈值
                  </div>
                ) : (
                  <div className="awbTableWrap">
                    <table className="awbTable awbTableCompact">
                      <thead>
                        <tr>
                          <th>平台 / 会话</th>
                          <th>模型</th>
                          <th className="num">单次输入</th>
                          <th className="num">新输入 / 缓存读</th>
                          <th className="num">缓存命中</th>
                          <th className="num">发生时间</th>
                          <th className="num">定位</th>
                        </tr>
                      </thead>
                      <tbody>
                        {highCtxRows.map((row, idx) => {
                          const meta = getAgentMeta(row.agent)
                          return (
                            <tr
                              key={`${row.device_id}:${row.agent}:${row.native_id}:${row.occurred_at}:${idx}`}
                              className="awbClickableRow"
                              onClick={() =>
                                onJumpToSession({
                                  agent: row.agent,
                                  native_id: row.native_id,
                                  device_id: row.device_id,
                                  day: dayOf(row.occurred_at),
                                  title: row.title,
                                })
                              }
                            >
                              <td className="awbAnomalySessionCell">
                                <span
                                  className="awbAgentDot"
                                  style={{ background: meta.color }}
                                  title={meta.label}
                                />
                                <span className="awbAnomalyTitle" title={row.title}>
                                  {row.title || row.native_id}
                                </span>
                              </td>
                              <td className="mono">{row.model}</td>
                              <td className="num tnum">
                                <strong className="awbWarnNum">{fmtCompact(row.input_tokens)}</strong>
                              </td>
                              <td className="num tnum awbMutedCell">
                                {fmtCompact(row.fresh_input_tokens)} /{' '}
                                {fmtCompact(row.cached_input_tokens)}
                              </td>
                              <td className="num tnum">
                                {row.cache_hit_rate === null
                                  ? '未知'
                                  : fmtPercent(row.cache_hit_rate)}
                              </td>
                              <td className="num tnum awbMutedCell">
                                {formatTimeShort(row.occurred_at)}
                              </td>
                              <td className="num">
                                <span className="awbRowAction">定位会话 →</span>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )
              ) : lowCacheRows.length === 0 ? (
                <div className="awbEmptyState">
                  当前时段未发现满足低缓存预警条件的会话
                </div>
              ) : (
                <div className="awbTableWrap">
                  <table className="awbTable awbTableCompact">
                    <thead>
                      <tr>
                        <th>平台 / 会话</th>
                        <th>类型</th>
                        <th className="num">累计输入</th>
                        <th className="num">新输入 / 缓存读</th>
                        <th className="num">缓存命中率</th>
                        <th className="num">调用数</th>
                        <th className="num">定位</th>
                      </tr>
                    </thead>
                    <tbody>
                      {lowCacheRows.map((row, idx) => {
                        const meta = getAgentMeta(row.agent)
                        return (
                          <tr
                            key={`${row.device_id}:${row.agent}:${row.native_id}:${idx}`}
                            className="awbClickableRow"
                            onClick={() =>
                              onJumpToSession({
                                agent: row.agent,
                                native_id: row.native_id,
                                device_id: row.device_id,
                                day: end,
                                title: row.title,
                                session_kind: row.session_kind,
                              })
                            }
                          >
                            <td className="awbAnomalySessionCell">
                              <span
                                className="awbAgentDot"
                                style={{ background: meta.color }}
                                title={meta.label}
                              />
                              <span className="awbAnomalyTitle" title={row.title}>
                                {row.title || row.native_id}
                              </span>
                            </td>
                            <td>
                              <span className="awbMetaChip">
                                {row.session_kind === 'internal'
                                  ? '后台'
                                  : row.session_kind === 'interactive'
                                    ? '人工'
                                    : '未明'}
                              </span>
                            </td>
                            <td className="num tnum">
                              <strong>{fmtCompact(row.input_tokens)}</strong>
                            </td>
                            <td className="num tnum awbMutedCell">
                              {fmtCompact(row.fresh_input_tokens)} /{' '}
                              {fmtCompact(row.cached_input_tokens)}
                            </td>
                            <td className="num tnum">
                              <span className="awbTag is-err">
                                {row.cache_hit_rate === null
                                  ? '未知'
                                  : fmtPercent(row.cache_hit_rate)}
                              </span>
                            </td>
                            <td className="num tnum">{fmt(row.requests)}</td>
                            <td className="num">
                              <span className="awbRowAction">定位会话 →</span>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </section>
      )}

      {/* Main Interactive Trend Chart */}
      <TokenTrendChart
        rows={data?.trend || []}
        grain={data?.trend_granularity || 'day'}
        unattributedTokens={data?.unattributed_tokens || 0}
      />

      {/* Unified Activity Heatmap & Runtime Efficiency Analytical Band */}
      <HeatmapSection
        usage={data}
        activity={activity}
        freshness={freshness}
        start={start}
        end={end}
        heatView={heatView}
        heatMetric={heatMetric}
        runtimeExpanded={runtimeExpanded}
        loading={loading}
        activityLoading={activityLoading}
        activityError={activityError}
        onHeatMetricChange={onHeatMetricChange}
        onToggleRuntimeExpanded={onToggleRuntimeExpanded}
        onSelectHeatView={onSelectHeatView}
        onDrillDownGlobal={onDrillDownGlobal}
        onInspectDaySessions={onInspectDaySessions}
      />

      {/* Platform / Agent Comparison Strip */}
      {data && (
        <section className="awbSection" aria-label="平台来源对比">
          <div className="awbSectionHead">
            <div>
              <h2>平台来源与覆盖对比</h2>
              <p>点击平台卡片即可聚焦筛选全站视图；各平台口径与归属精度独立标注</p>
            </div>
            <button
              type="button"
              className="awbLinkBtn"
              onClick={() => onJumpToTab('models')}
            >
              深入模型洞察 →
            </button>
          </div>
          <div className="awbPlatformGrid">
            {agentList.map(id => {
              const src = sources[id]
              if (!src) return null
              const meta = getAgentMeta(id)
              const share =
                totalPlatformTokens > 0 ? src.total_tokens / totalPlatformTokens : 0
              const hitRate =
                src.input_tokens > 0 ? src.cached_input_tokens / src.input_tokens : null
              const agentRuntime = activity?.by_agent?.[id]
              const agentCost = cost?.by_agent?.[id]
              const isSelected = agent === id
              return (
                <button
                  key={id}
                  type="button"
                  className={`awbPlatformCard${isSelected ? ' is-selected' : ''}`}
                  aria-pressed={isSelected}
                  onClick={() => onSelectAgent(isSelected ? '' : id)}
                  style={{ '--platform-color': meta.color } as React.CSSProperties}
                >
                  <div className="awbPlatformHead">
                    <div className="awbPlatformName">
                      <span
                        className="awbAgentBadge"
                        style={{ background: meta.soft, color: meta.ink }}
                      >
                        {meta.short}
                      </span>
                      <strong>{meta.label}</strong>
                    </div>
                    <span className="awbPrecisionPill">{precisionLabel(src.precision)}</span>
                  </div>

                  <div className="awbPlatformMetric">
                    <strong className="tnum">{fmtCompact(src.total_tokens)}</strong>
                    <span className="tnum">{fmtPercent(share)}</span>
                  </div>
                  <div className="awbMiniBar">
                    <span
                      style={{
                        width: `${Math.min(100, share * 100)}%`,
                        background: meta.color,
                      }}
                    />
                  </div>

                  <dl className="awbPlatformStats tnum">
                    <div>
                      <dt>调用</dt>
                      <dd>{requestCountLabel(src)}</dd>
                    </div>
                    <div>
                      <dt>缓存命中</dt>
                      <dd>{hitRate === null ? '—' : fmtPercent(hitRate)}</dd>
                    </div>
                    <div>
                      <dt>状态</dt>
                      <dd>{sourceStatusLabel(src)}</dd>
                    </div>
                  </dl>

                  {agentRuntime && (
                    <div className="awbPlatformRuntimePill tnum">
                      <span>运行时长</span>
                      <b>
                        墙钟 {formatDurationCompact(agentRuntime.wall_ms)} · 累计{' '}
                        {formatDurationCompact(agentRuntime.agent_ms)}
                      </b>
                    </div>
                  )}

                  {agentCost && agentCost.estimated_spend_usd != null && (
                    <div className="awbPlatformRuntimePill tnum">
                      <span>参考估算</span>
                      <b>
                        {fmtUsd(agentCost.estimated_spend_usd)}
                        {agentCost.cache_savings_usd != null && agentCost.cache_savings_usd > 0
                          ? ` · 省 ${fmtUsd(agentCost.cache_savings_usd)}`
                          : ''}
                      </b>
                    </div>
                  )}

                  <div className="awbPlatformMeta">
                    <small className="tnum">
                      跨度：{dayOf(src.earliest)} 至 {dayOf(src.latest)}
                    </small>
                    {!!src.partial_rows && (
                      <small className="awbMetaWarn" style={{ whiteSpace: 'nowrap' }}>
                        跨界 {fmt(src.partial_rows)} 项未计入
                      </small>
                    )}
                    {!!((src.missing_cache_read || 0) + (src.missing_cache_write || 0)) && (
                      <small className="awbMetaWarn">
                        缺缓存字段：读 {fmt(src.missing_cache_read || 0)} / 写{' '}
                        {fmt(src.missing_cache_write || 0)}
                      </small>
                    )}
                    {!!src.request_count_unknown_rows && (
                      <small className="awbMetaWarn">
                        {fmt(src.request_count_unknown_rows)} 项调用数未知（按 ≥ 下界计）
                      </small>
                    )}
                  </div>
                </button>
              )
            })}
          </div>
        </section>
      )}

      {/* Top Sessions Leaderboard */}
      <section className="awbCard" aria-label="高消耗会话排行">
        <div className="awbCardHead">
          <div>
            <h3>高消耗会话 Top 8</h3>
            <p>
              当前筛选范围内的 Token 消耗主力会话（共 {fmt(data?.session_count || 0)}{' '}
              个有记录会话）；点击直达会话详情与逐请求明细
            </p>
          </div>
          <button
            type="button"
            className="awbLinkBtn"
            onClick={() => onJumpToTab('sessions')}
          >
            打开会话浏览器 →
          </button>
        </div>

        {topSessions.length === 0 ? (
          <div className="awbEmptyState">
            {loading ? '正在加载高消耗会话…' : '当前筛选范围暂无会话用量记录'}
          </div>
        ) : (
          <div className="awbTableWrap">
            <table className="awbTable">
              <thead>
                <tr>
                  <th style={{ width: '40px' }}>#</th>
                  <th>会话标题</th>
                  <th>平台</th>
                  <th>设备</th>
                  <th className="num">处理 Token</th>
                  <th className="num">缓存命中</th>
                  <th className="num">调用</th>
                  <th className="num">最近活动</th>
                  <th className="num" style={{ width: '88px' }}>
                    操作
                  </th>
                </tr>
              </thead>
              <tbody>
                {topSessions.map((row, idx) => {
                  const meta = getAgentMeta(row.agent)
                  const hitRate =
                    row.input_tokens > 0
                      ? row.cached_input_tokens / row.input_tokens
                      : null
                  const barPct = (row.total_tokens / maxSessionTokens) * 100
                  return (
                    <tr
                      key={`${row.device_id}:${row.agent}:${row.native_id}`}
                      className="awbClickableRow"
                      onClick={() =>
                        onJumpToSession({
                          agent: row.agent,
                          native_id: row.native_id,
                          device_id: row.device_id,
                          day: dayOf(row.last_request),
                          title: row.title,
                          session_kind: row.session_kind,
                        })
                      }
                    >
                      <td className="tnum awbRankCell">{idx + 1}</td>
                      <td className="awbTitleCell">
                        <div className="awbSessionTitleLine" title={row.title}>
                          {row.title}
                        </div>
                        <div className="awbInlineBarTrack">
                          <span
                            style={{ width: `${barPct}%`, background: meta.color }}
                          />
                        </div>
                      </td>
                      <td>
                        <span
                          className="awbAgentChip"
                          style={{ background: meta.soft, color: meta.ink }}
                        >
                          <i style={{ background: meta.color }} />
                          {meta.label}
                        </span>
                      </td>
                      <td className="awbMutedCell">
                        {deviceNameMap.get(row.device_id) || '未知设备'}
                      </td>
                      <td className="num tnum">
                        <strong>{fmt(row.total_tokens)}</strong>
                      </td>
                      <td className="num tnum">{hitRate === null ? '—' : fmtPercent(hitRate)}</td>
                      <td className="num tnum">{requestCountLabel(row)}</td>
                      <td className="num tnum awbMutedCell">
                        {formatTimeShort(row.last_request)}
                      </td>
                      <td className="num">
                        <span className="awbRowAction">查看 →</span>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Collapsible Data Quality & Provenance Drawer */}
      <details className="awbProvenanceDrawer">
        <summary>
          <div className="awbProvSummaryLeft">
            <strong>数据口径与质量披露</strong>
            {projectionMeta && (
              <span className="tnum">
                投影 v{projectionMeta.generation}.{projectionMeta.revision} · 更新于{' '}
                {formatDateTime(projectionMeta.last_success_at)}
              </span>
            )}
          </div>
          <div className="awbProvSummaryRight">
            {qualityIssuesCount > 0 ? (
              <span className="awbTag is-warn">{qualityIssuesCount} 项边界说明</span>
            ) : (
              <span className="awbTag is-ok">数据完整</span>
            )}
          </div>
        </summary>
        <div className="awbProvBody">
          {data?.note && <p>{data.note}</p>}
          <p>
            原生记录未提供的缓存字段无法补算，显示总量可能偏低；等价算力费用仅为公开 API 费率参考估算，未登记单价的模型不计入且不归零。
            {loading ? '正在刷新已发布投影…' : ''}
          </p>
          <div className="awbProvGrid tnum">
            <div>
              <small>跨时间格未分配 Token</small>
              <strong>{fmt(data?.unattributed_tokens || 0)}</strong>
              <span>已计入总处理 Token，但不强行摊分至单一时间格</span>
            </div>
            <div>
              <small>未分配用量条目</small>
              <strong>{fmt(data?.unallocated_usage?.length || 0)}</strong>
              <span>缺少归属边界或被上游标记为 unallocated</span>
            </div>
            <div>
              <small>未知调用次数条目</small>
              <strong>{fmt(summary?.request_count_unknown_rows || 0)}</strong>
              <span>计数器区间或无 call count 的汇总行，不按 0 估算</span>
            </div>
            <div>
              <small>投影新鲜度</small>
              <strong>
                {projectionMeta?.freshness === 'current' ? '已追平' : projectionMeta?.freshness || '—'}
              </strong>
              <span>
                seq {fmt(projectionMeta?.projected_seq)} / {fmt(projectionMeta?.source_latest_seq)}
              </span>
            </div>
          </div>

          {!!data?.unallocated_usage?.length && (
            <div className="awbTableWrap" style={{ marginTop: '12px' }}>
              <table className="awbTable awbTableCompact">
                <thead>
                  <tr>
                    <th>平台</th>
                    <th>会话</th>
                    <th className="num">用量</th>
                    <th>未分配原因</th>
                    <th className="num">截止时间</th>
                  </tr>
                </thead>
                <tbody>
                  {data.unallocated_usage.slice(0, 20).map((item, idx) => (
                    <tr key={`${item.native_id}:${idx}`}>
                      <td>{getAgentMeta(item.agent).label}</td>
                      <td className="mono">{item.native_id.slice(0, 16)}</td>
                      <td className="num tnum">{fmt(item.amount)}</td>
                      <td>{item.reason || '未提供原因'}</td>
                      <td className="num tnum">{formatDateTime(item.until)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </details>
    </div>
  )
}
