import { useMemo, useState } from 'react'
import {
  avgTokensPerCall,
  dayOf,
  fmt,
  fmtCacheRate,
  fmtCompact,
  fmtMoney,
  fmtPercent,
  formatDateTime,
  formatDuration,
  formatDurationCompact,
  formatRelative,
  formatTimeShort,
  friendlyDeviceName,
  requestCountLabel,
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
  type BudgetCurrency,
  type BudgetLimitStatus,
  type BudgetStatus,
  type DashboardTab,
  type Freshness,
  type HeatView,
  type ModelsCostSubView,
  type OverviewPulse,
  type OverviewSession,
  type ProjectionMeta,
  type SessionCounts,
  type SessionJumpTarget,
  type TimeCell,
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

function PulseDelta({
  pct,
  pp,
  title,
}: {
  pct?: number | null
  pp?: number | null
  title?: string
}) {
  const val = pp !== undefined ? pp : pct
  const isPp = pp !== undefined
  if (val === null || val === undefined || !Number.isFinite(val)) return null
  const dir = Math.abs(val) < 0.05 ? 'flat' : val > 0 ? 'up' : 'down'
  const arrow = dir === 'up' ? '↑' : dir === 'down' ? '↓' : '→'
  const sign = val > 0 ? '+' : ''
  return (
    <span
      className={`awbPulseDelta is-${dir} tnum`}
      title={title || '与上一等长周期环比变化'}
    >
      {arrow} {sign}
      {val.toFixed(1)}
      {isPp ? 'pp' : '%'}
    </span>
  )
}

interface OverviewSectionProps {
  data: Usage | null
  activity: Activity | null
  pulse: OverviewPulse | null
  freshness: Freshness | null
  sessionCounts: SessionCounts | null
  projectionMeta: ProjectionMeta | null
  archiveStatus: ArchiveStatus | null
  start: string
  end: string
  agent: Agent | ''
  currency: BudgetCurrency
  fxRate: number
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
  onJumpToTab: (tab: DashboardTab, subView?: ModelsCostSubView) => void
  budgetStatus?: BudgetStatus | null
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

type TrendDimension = 'platform' | 'token_comp' | 'runtime' | 'kind'

function MultiDimTrendChart({
  rows,
  grain,
  activityCells,
  agentList,
  activeAgent,
  unattributedTokens,
  onInspectDay,
  onFocusDay,
}: {
  rows: Trend[]
  grain: 'day' | 'week' | 'month'
  activityCells: TimeCell[]
  agentList: string[]
  activeAgent: Agent | ''
  unattributedTokens: number
  onInspectDay: (day: string) => void
  onFocusDay: (day: string, grain: 'day' | 'hour' | 'month') => void
}) {
  const [dim, setDim] = useState<TrendDimension>(activeAgent ? 'token_comp' : 'platform')
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)
  const [selectedPeriod, setSelectedPeriod] = useState<string | null>(null)

  const effectiveDim: TrendDimension =
    activeAgent && dim === 'platform' ? 'token_comp' : dim

  // Aggregate activity cells into matching trend periods when runtime mode is active
  const runtimeByPeriod = useMemo(() => {
    const map = new Map<string, { wall_ms: number; agent_ms: number; runs: number }>()
    for (const c of activityCells) {
      const rawDay = c.period.slice(0, 10)
      let key = rawDay
      if (grain === 'month') {
        key = rawDay.slice(0, 7) + '-01'
      } else if (grain === 'week' && /^\d{4}-\d{2}-\d{2}$/.test(rawDay)) {
        const d = new Date(`${rawDay}T12:00:00Z`)
        const wd = (d.getUTCDay() + 6) % 7
        d.setUTCDate(d.getUTCDate() - wd)
        key = d.toISOString().slice(0, 10)
      }
      const cur = map.get(key) || { wall_ms: 0, agent_ms: 0, runs: 0 }
      cur.wall_ms += c.wall_ms || 0
      cur.agent_ms += c.agent_ms || 0
      cur.runs += c.runs || 0
      map.set(key, cur)
    }
    return map
  }, [activityCells, grain])

  const presentAgents = useMemo(() => {
    const active = agentList.filter(a =>
      rows.some(r => (r.by_agent?.[a] || 0) > 0),
    )
    return active.length > 0 ? active : agentList
  }, [agentList, rows])

  const maxVal = useMemo(() => {
    if (effectiveDim === 'runtime') {
      const peakMs = Math.max(
        0,
        ...rows.map(r => {
          const rt = runtimeByPeriod.get(r.period)
          return Math.max(rt?.agent_ms || 0, rt?.wall_ms || 0)
        }),
      )
      return niceMax(Math.max(60_000, peakMs))
    }
    const peak = Math.max(0, ...rows.map(r => r.total_tokens))
    return niceMax(peak)
  }, [rows, effectiveDim, runtimeByPeriod])

  const hasData =
    effectiveDim === 'runtime'
      ? rows.some(r => (runtimeByPeriod.get(r.period)?.agent_ms || 0) > 0)
      : rows.some(r => r.total_tokens > 0)

  const W = 760
  const H = 252
  const padL = 56
  const padR = 16
  const padT = 16
  const padB = 32
  const plotW = W - padL - padR
  const plotH = H - padT - padB

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map(ratio => ({
    value: maxVal * ratio,
    y: padT + plotH * (1 - ratio),
  }))

  const count = rows.length
  const slotW = count > 0 ? plotW / count : plotW
  const barW = Math.max(3.5, Math.min(26, slotW * 0.68))
  const xCenter = (i: number) =>
    count <= 1 ? padL + plotW / 2 : padL + (i + 0.5) * slotW
  const yPos = (val: number) => padT + plotH - (Math.max(0, val) / maxVal) * plotH
  const tickStep = Math.max(1, Math.ceil(count / 8))

  const hovered = hoverIndex !== null ? rows[hoverIndex] : null
  const hoveredX = hoverIndex !== null ? xCenter(hoverIndex) : 0
  const unitLabel = grain === 'day' ? '日' : grain === 'week' ? '周' : '月'

  const selectedRow = useMemo(
    () => (selectedPeriod ? rows.find(r => r.period === selectedPeriod) || null : null),
    [rows, selectedPeriod],
  )

  const legendItems = useMemo(() => {
    if (effectiveDim === 'platform') {
      return presentAgents.map(a => ({
        key: a,
        label: getAgentMeta(a).label === 'Antigravity CLI (Nexus)' ? 'Nexus CLI' : getAgentMeta(a).label,
        color: getAgentMeta(a).color,
      }))
    }
    if (effectiveDim === 'token_comp') {
      return [
        { key: 'fresh', label: '新输入', color: 'var(--tok-fresh)' },
        { key: 'cache_read', label: '缓存读取', color: 'var(--tok-cache-read)' },
        { key: 'cache_write', label: '缓存写入', color: 'var(--tok-cache-write)' },
        { key: 'output', label: '输出', color: 'var(--tok-output)' },
      ]
    }
    if (effectiveDim === 'kind') {
      return [
        { key: 'interactive', label: '人工交互', color: 'var(--brand-600)' },
        { key: 'internal', label: '自动化与子代理', color: 'var(--chart-3)' },
        { key: 'unknown', label: '来源未明', color: 'var(--ink-faint)' },
      ]
    }
    return [
      { key: 'wall', label: '墙钟去重活跃时长', color: 'var(--brand-600)' },
      { key: 'parallel', label: '多任务并发叠加时长', color: 'var(--brand-100)' },
    ]
  }, [effectiveDim, presentAgents])

  return (
    <section className="awbCard awbBentoTrendCard" aria-label="多维趋势分析">
      <div className="awbCardHead">
        <div>
          <h3>多维趋势脉冲（按{unitLabel}）</h3>
          <p>
            点击任意柱体可非破坏性检视当日指标或一键回溯对话
            {unattributedTokens > 0 && effectiveDim !== 'runtime' && (
              <span className="awbMutedText">
                {' '}
                · 跨格未摊分 {fmtCompact(unattributedTokens)} Tok
              </span>
            )}
          </p>
        </div>
        <div className="awbSegmented" role="group" aria-label="趋势拆解维度">
          {!activeAgent && (
            <button
              type="button"
              className={effectiveDim === 'platform' ? 'is-active' : ''}
              onClick={() => setDim('platform')}
            >
              按平台
            </button>
          )}
          <button
            type="button"
            className={effectiveDim === 'token_comp' ? 'is-active' : ''}
            onClick={() => setDim('token_comp')}
          >
            Token 构成
          </button>
          <button
            type="button"
            className={effectiveDim === 'runtime' ? 'is-active' : ''}
            onClick={() => setDim('runtime')}
          >
            时间消耗
          </button>
          <button
            type="button"
            className={effectiveDim === 'kind' ? 'is-active' : ''}
            onClick={() => setDim('kind')}
          >
            人工 vs 自动
          </button>
        </div>
      </div>

      {!hasData ? (
        <div className="awbEmptyChart">所选时间范围内暂无可按{unitLabel}归属的记录</div>
      ) : (
        <div className="awbChartStage" onPointerLeave={() => setHoverIndex(null)}>
          <svg
            className="awbSvgChart"
            viewBox={`0 0 ${W} ${H}`}
            role="img"
            aria-label={`按${unitLabel}统计的多维趋势图`}
          >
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
                  {tick.value === 0
                    ? '0'
                    : effectiveDim === 'runtime'
                      ? formatDurationCompact(tick.value)
                      : fmtCompact(tick.value)}
                </text>
              </g>
            ))}

            <g>
              {rows.map((row, i) => {
                const cx = xCenter(i)
                const x = cx - barW / 2
                let segs: { val: number; color: string }[] = []

                if (effectiveDim === 'platform') {
                  segs = presentAgents.map(a => ({
                    val: row.by_agent?.[a] || 0,
                    color: getAgentMeta(a).color,
                  }))
                } else if (effectiveDim === 'token_comp') {
                  segs = [
                    { val: row.fresh_input_tokens, color: 'var(--tok-fresh)' },
                    { val: row.cached_input_tokens, color: 'var(--tok-cache-read)' },
                    { val: row.cache_creation_tokens, color: 'var(--tok-cache-write)' },
                    { val: row.output_tokens, color: 'var(--tok-output)' },
                  ]
                } else if (effectiveDim === 'kind') {
                  segs = [
                    { val: row.by_kind?.interactive || 0, color: 'var(--brand-600)' },
                    { val: row.by_kind?.internal || 0, color: 'var(--chart-3)' },
                    { val: row.by_kind?.unknown || 0, color: 'var(--ink-faint)' },
                  ]
                } else {
                  const rt = runtimeByPeriod.get(row.period)
                  const wall = rt?.wall_ms || 0
                  const extraParallel = Math.max(0, (rt?.agent_ms || 0) - wall)
                  segs = [
                    { val: wall, color: 'var(--brand-600)' },
                    { val: extraParallel, color: 'var(--brand-100)' },
                  ]
                }

                let acc = 0
                const isHovered = hoverIndex === i
                const isSel = selectedPeriod === row.period
                const nonZeroTopIdx = segs.reduce(
                  (last, s, idx) => (s.val > 0 ? idx : last),
                  -1,
                )

                return (
                  <g
                    key={row.period}
                    opacity={
                      selectedPeriod
                        ? isSel
                          ? 1
                          : 0.45
                        : hoverIndex !== null && !isHovered
                          ? 0.55
                          : 1
                    }
                  >
                    {segs.map((seg, sIdx) => {
                      if (seg.val <= 0) return null
                      const yBottom = yPos(acc)
                      acc += seg.val
                      const yTop = yPos(acc)
                      const h = Math.max(1, yBottom - yTop)
                      return (
                        <rect
                          key={sIdx}
                          x={x}
                          y={yTop}
                          width={barW}
                          height={h}
                          rx={sIdx === nonZeroTopIdx ? 2.5 : 0}
                          fill={seg.color}
                        />
                      )
                    })}
                  </g>
                )
              })}
            </g>

            {hoverIndex !== null && (
              <line
                x1={hoveredX}
                y1={padT}
                x2={hoveredX}
                y2={padT + plotH}
                stroke="var(--chart-crosshair)"
                strokeOpacity="0.36"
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
              return (
                <text
                  key={`tick-${row.period}`}
                  x={xCenter(i)}
                  y={H - 9}
                  textAnchor={i === 0 ? 'start' : i === count - 1 ? 'end' : 'middle'}
                  className="awbAxisText"
                >
                  {shortPeriodLabel(row.period, grain)}
                </text>
              )
            })}

            {rows.map((row, i) => (
              <rect
                key={`hit-${row.period}`}
                x={padL + i * slotW}
                y={padT}
                width={Math.max(4, slotW)}
                height={plotH}
                fill="transparent"
                style={{ cursor: 'pointer' }}
                onPointerEnter={() => setHoverIndex(i)}
                onPointerMove={() => setHoverIndex(i)}
                onClick={() =>
                  setSelectedPeriod(cur => (cur === row.period ? null : row.period))
                }
              />
            ))}
          </svg>

          {hovered && hoverIndex !== null && (
            <div
              className="awbChartTooltip"
              style={{
                left: `${Math.min(70, Math.max(4, (hoveredX / W) * 100))}%`,
              }}
            >
              <div className="awbTipTitle">
                <strong>{hovered.period}</strong>
                <span className="tnum">
                  {effectiveDim === 'runtime'
                    ? formatDurationCompact(runtimeByPeriod.get(hovered.period)?.wall_ms || 0)
                    : `${fmtCompact(hovered.total_tokens)} Tok`}
                </span>
              </div>

              {effectiveDim === 'platform' && (
                <div className="awbTipGrid">
                  {presentAgents.map(a => {
                    const v = hovered.by_agent?.[a] || 0
                    if (v <= 0) return null
                    const m = getAgentMeta(a)
                    return (
                      <div className="awbTipRowContents" key={a}>
                        <span>
                          <i style={{ background: m.color }} />
                          {m.label === 'Antigravity CLI (Nexus)' ? 'Nexus CLI' : m.label}
                        </span>
                        <b className="tnum">{fmtCompact(v)}</b>
                      </div>
                    )
                  })}
                </div>
              )}

              {effectiveDim === 'token_comp' && (
                <div className="awbTipGrid">
                  <span>
                    <i style={{ background: 'var(--tok-fresh)' }} />
                    新输入
                  </span>
                  <b className="tnum">{fmtCompact(hovered.fresh_input_tokens)}</b>
                  <span>
                    <i style={{ background: 'var(--tok-cache-read)' }} />
                    缓存读
                  </span>
                  <b className="tnum">{fmtCompact(hovered.cached_input_tokens)}</b>
                  <span>
                    <i style={{ background: 'var(--tok-output)' }} />
                    输出
                  </span>
                  <b className="tnum">{fmtCompact(hovered.output_tokens)}</b>
                </div>
              )}

              {effectiveDim === 'kind' && (
                <div className="awbTipGrid">
                  <span>
                    <i style={{ background: 'var(--brand-600)' }} />
                    人工交互
                  </span>
                  <b className="tnum">{fmtCompact(hovered.by_kind?.interactive || 0)}</b>
                  <span>
                    <i style={{ background: 'var(--chart-3)' }} />
                    自动化/子代理
                  </span>
                  <b className="tnum">{fmtCompact(hovered.by_kind?.internal || 0)}</b>
                </div>
              )}

              {effectiveDim === 'runtime' && (() => {
                const rt = runtimeByPeriod.get(hovered.period)
                return (
                  <div className="awbTipGrid">
                    <span>
                      <i style={{ background: 'var(--brand-600)' }} />
                      墙钟去重时长
                    </span>
                    <b className="tnum">{formatDuration(rt?.wall_ms || 0)}</b>
                    <span>
                      <i style={{ background: 'var(--brand-100)' }} />
                      Agent 累计执行
                    </span>
                    <b className="tnum">{formatDuration(rt?.agent_ms || 0)}</b>
                  </div>
                )
              })()}

              <div className="awbTipFoot tnum">
                <span>调用 {requestCountLabel(hovered)}</span>
                <span>点击柱体定位</span>
              </div>
            </div>
          )}

          <div className="awbLegendRow">
            {legendItems.map(item => (
              <span key={item.key}>
                <i style={{ background: item.color }} />
                {item.label}
              </span>
            ))}
          </div>
        </div>
      )}

      {selectedRow && (
        <div className="awbInspectBar" role="region" aria-label="选中日期操作条">
          <div className="awbInspectSummary tnum">
            <strong>{selectedRow.period}</strong>
            <span>
              Token <b>{fmtCompact(selectedRow.total_tokens)}</b> · 墙钟时长{' '}
              <b>
                {formatDurationCompact(runtimeByPeriod.get(selectedRow.period)?.wall_ms || 0)}
              </b>{' '}
              · 调用 <b>{requestCountLabel(selectedRow)}</b>
            </span>
          </div>
          <div className="awbInspectActions">
            <button
              type="button"
              className="awbBtnSecondary awbBtnSm"
              onClick={() => onInspectDay(selectedRow.period.slice(0, 10))}
            >
              查看该日对话 →
            </button>
            <button
              type="button"
              className="awbBtnPrimary awbBtnSm"
              onClick={() => {
                onFocusDay(
                  selectedRow.period.slice(0, 10),
                  grain === 'month' ? 'month' : 'day',
                )
                setSelectedPeriod(null)
              }}
            >
              聚焦该时段
            </button>
            <button
              type="button"
              className="awbIconBtn"
              onClick={() => setSelectedPeriod(null)}
              aria-label="关闭"
            >
              ×
            </button>
          </div>
        </div>
      )}
    </section>
  )
}

export function OverviewSection({
  data,
  activity,
  pulse,
  freshness,
  sessionCounts,
  projectionMeta,
  archiveStatus,
  start,
  end,
  agent,
  currency,
  fxRate,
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
}: OverviewSectionProps) {
  const summary = data?.summary
  const sources = data?.sources || {}
  const agentList = useMemo(() => orderedAgents(Object.keys(sources)), [sources])

  const [streamTab, setStreamTab] = useState<'recent' | 'nexus' | 'anomalies'>('recent')
  const [diagSubTab, setDiagSubTab] = useState<'top_tokens' | 'high_context' | 'low_cache'>(
    'top_tokens',
  )
  const [showProvenance, setShowProvenance] = useState(false)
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

  const cost = data?.cost ?? null
  const effectiveFx = cost?.fx_usd_to_cny || budgetStatus?.fx_usd_to_cny || fxRate || 7.25
  const money = (usd: number | null | undefined, fallback = '—') =>
    fmtMoney(usd, currency, effectiveFx, fallback)

  const qualityIssuesCount =
    (data?.unattributed_tokens ? 1 : 0) +
    (data?.unallocated_usage?.length ? 1 : 0) +
    (summary?.request_count_unknown_rows ? 1 : 0) +
    (missingCacheTotal > 0 ? 1 : 0) +
    (cost?.unpriced_models?.length ? 1 : 0)

  const tokenParts = summary
    ? [
        { key: 'fresh', label: '新输入', value: summary.fresh_input_tokens, color: 'var(--tok-fresh)' },
        { key: 'cache_read', label: '缓存读', value: summary.cached_input_tokens, color: 'var(--tok-cache-read)' },
        { key: 'cache_write', label: '缓存写', value: summary.cache_creation_tokens, color: 'var(--tok-cache-write)' },
        { key: 'output', label: '输出', value: summary.output_tokens, color: 'var(--tok-output)' },
      ]
    : []

  const cacheRate = summary?.cache_hit_rate ?? null
  const comp = pulse?.comparison ?? null

  // Pillar 2: Time Consumption
  const rtSummary = activity?.summary
  const parallelism =
    rtSummary && rtSummary.wall_ms > 0 ? rtSummary.agent_ms / rtSummary.wall_ms : null
  const verifiedRatio =
    rtSummary && rtSummary.agent_ms > 0 ? rtSummary.verified_ms / rtSummary.agent_ms : null

  // Pillar 3: Conversations & Interactive vs Automated split
  const desktopCreated = sessionCounts
    ? (sessionCounts.interactive_sources.desktop || 0) +
      (sessionCounts.interactive_sources.gui || 0)
    : 0
  const kindBreakdown = data?.kind_breakdown ?? null
  const interactiveShare = useMemo(() => {
    if (!kindBreakdown) return null
    const inter = kindBreakdown.interactive?.total_tokens || 0
    const auto = kindBreakdown.internal?.total_tokens || 0
    const unk = kindBreakdown.unknown?.total_tokens || 0
    const sum = inter + auto + unk
    return sum > 0 ? inter / sum : null
  }, [kindBreakdown])

  // Pillar 4: Nexus Automations & Budget
  const nxPulse = pulse?.nexus
  const nxSummary = nxPulse?.summary
  const nxTaskRuns = nxSummary?.task_runs_total ?? 0
  const nxTaskOk = nxSummary?.task_runs_succeeded ?? 0
  const nxTaskFail = nxSummary?.task_runs_failed ?? 0
  const nxBrainRuns = nxSummary?.brain_runs_total ?? 0
  const nxDeliverables = nxSummary?.deliverables_count ?? 0
  const nxSuccessRate = nxTaskRuns > 0 ? nxTaskOk / nxTaskRuns : null

  const anomalies = data?.anomalies ?? null
  const highCtxRows = anomalies?.high_context_requests || []
  const lowCacheRows = anomalies?.low_cache_sessions || []
  const highCtxCount = anomalies?.summary?.high_context_count ?? highCtxRows.length
  const lowCacheCount = anomalies?.summary?.low_cache_session_count ?? lowCacheRows.length
  const totalAnomalies = highCtxCount + lowCacheCount

  const recentSessions = pulse?.recent_sessions || []
  const recentNexusItems = nxPulse?.recent_items || []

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
      {/* Compact Executive Header with Unified Provenance Popover & Export */}
      <div className="awbOverviewBar">
        <div className="awbOverviewBarLeft">
          <h2>全局总览</h2>
          <span className="awbMutedText tnum">
            {start} — {end} · {agent ? getAgentMeta(agent).label : '全部平台'}
            {comp && ` · 环比基准 ${comp.prev_start.slice(5)}–${comp.prev_end.slice(5)}`}
          </span>
        </div>

        <div className="awbOverviewBarRight">
          <div className="awbPopoverWrap">
            <button
              type="button"
              className={`awbProvenancePill ${qualityIssuesCount > 0 ? 'is-info' : 'is-ok'}`}
              onClick={() => setShowProvenance(v => !v)}
              aria-expanded={showProvenance}
              title="查看数据诚实性口径与边界披露"
            >
              <span>
                {cost?.coverage_ratio != null
                  ? `定价覆盖 ${fmtPercent(cost.coverage_ratio, 0)}`
                  : '原生事实口径'}
              </span>
              {qualityIssuesCount > 0 && (
                <em className="tnum">· {qualityIssuesCount} 项说明 ⓘ</em>
              )}
            </button>
            {showProvenance && (
              <div className="awbPopover awbProvenancePopover" role="dialog" aria-label="数据口径说明">
                <div className="awbPopoverHead">
                  <strong>数据口径与诚实边界披露</strong>
                  <button
                    type="button"
                    className="awbIconBtn"
                    onClick={() => setShowProvenance(false)}
                    aria-label="关闭"
                  >
                    ×
                  </button>
                </div>
                <ul className="awbProvList">
                  <li>所有指标均源自已归档原生事实，缺失字段不补算，未知调用按 ≥ 下界计。</li>
                  {projectionMeta && (
                    <li className="tnum">
                      当前投影版本：<b>v{projectionMeta.generation}.{projectionMeta.revision}</b>（更新于{' '}
                      {formatDateTime(projectionMeta.last_success_at)}）。
                    </li>
                  )}
                  {!!data?.unattributed_tokens && (
                    <li>
                      跨时间格汇总未摊分 Token：<b className="tnum">{fmt(data.unattributed_tokens)}</b>（已计入总量）。
                    </li>
                  )}
                  {missingCacheTotal > 0 && (
                    <li>
                      缺缓存明细原始记录：<b className="tnum">{fmt(missingCacheTotal)}</b> 条。
                    </li>
                  )}
                  {!!summary?.request_count_unknown_rows && (
                    <li>
                      缺原生调用计数的汇总行：<b className="tnum">{fmt(summary.request_count_unknown_rows)}</b> 项。
                    </li>
                  )}
                  {!!cost?.unpriced_models?.length && (
                    <li>
                      未登记单价模型（不按 0 充数）：<b className="tnum">{cost.unpriced_models.length}</b> 个（
                      {cost.unpriced_models.slice(0, 4).join(', ')}
                      {cost.unpriced_models.length > 4 ? '…' : ''}）。
                    </li>
                  )}
                  {!!activity?.source?.unknown_turn_boundaries && (
                    <li>
                      缺轮次结束标记记录：<b className="tnum">{fmt(activity.source.unknown_turn_boundaries)}</b> 条。
                    </li>
                  )}
                </ul>
              </div>
            )}
          </div>

          <div className="awbExportGroup" role="group" aria-label="导出总览报表">
            <button
              type="button"
              className="awbBtnSecondary awbBtnSm"
              disabled={!data}
              onClick={() => void handleCopyMd()}
            >
              {copiedReport ? '✓ 已复制 MD' : '复制 MD'}
            </button>
            <button
              type="button"
              className="awbBtnSecondary awbBtnSm"
              disabled={!data}
              onClick={handleExportMd}
            >
              导出 MD
            </button>
            <button
              type="button"
              className="awbBtnSecondary awbBtnSm"
              disabled={!data}
              onClick={handleExportCsv}
            >
              CSV
            </button>
          </div>
        </div>
      </div>

      {/* Layer 1: 4 Balanced Pillar KPIs (Token & Spend | Runtime & Parallelism | Conversations | Automations & Budget) */}
      <section className="awbKpiGrid" aria-label="四大核心全局指标">
        {/* Pillar 1: Token & Equivalent Spend */}
        <article className="awbKpiCard awbKpiPrimary">
          <div className="awbKpiLabel">
            <span>总处理 Token &amp; 算力价值</span>
            <PulseDelta pct={comp?.tokens_pct} />
          </div>
          <div className="awbKpiHeroRow">
            <div className="awbKpiValue tnum">
              {summary ? fmtCompact(summary.total_tokens) : loading ? '…' : '—'}
            </div>
            {cost?.estimated_spend_usd != null && (
              <span className="awbKpiInlineCost tnum" title="按公开 API 费率折算等效价值">
                ≈ {money(cost.estimated_spend_usd)}
              </span>
            )}
          </div>
          {summary && (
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
          )}
          <div className="awbKpiFoot tnum">
            <span>
              缓存命中 <b>{summary ? fmtCacheRate(cacheRate) : '—'}</b>
            </span>
            <span>
              节省 <b>{cost ? money(cost.cache_savings_usd) : '—'}</b>
            </span>
          </div>
        </article>

        {/* Pillar 2: Total Time Consumption (First-Screen Citizen!) */}
        <article className="awbKpiCard">
          <div className="awbKpiLabel">
            <span>整体时间消耗（墙钟活跃）</span>
            <PulseDelta pct={comp?.wall_ms_pct} />
          </div>
          <div className="awbKpiHeroRow">
            <div className="awbKpiValue tnum">
              {rtSummary
                ? formatDurationCompact(rtSummary.wall_ms)
                : activityLoading
                  ? '…'
                  : '—'}
            </div>
            {parallelism !== null && (
              <span
                className={`awbTag ${parallelism >= 1.25 ? 'is-ok' : 'is-info'} tnum`}
                title="累计执行时长 ÷ 墙钟去重时长"
              >
                {parallelism.toFixed(2)}× 并行
              </span>
            )}
          </div>
          <div className="awbGaugeWrap" aria-hidden="true">
            <div className="awbGaugeTrack">
              <div
                className="awbGaugeFill"
                style={{ width: `${Math.min(100, Math.max(6, (verifiedRatio || 0) * 100))}%` }}
              />
            </div>
          </div>
          <div className="awbKpiFoot tnum">
            <span>
              Agent 累计{' '}
              <b>{rtSummary ? formatDurationCompact(rtSummary.agent_ms) : '—'}</b>
            </span>
            <span>
              {rtSummary ? `${fmt(rtSummary.runs)} 段运行` : '并行重叠已去重'}
            </span>
          </div>
        </article>

        {/* Pillar 3: Overall Conversations & Human-vs-Auto Split */}
        <article className="awbKpiCard">
          <div className="awbKpiLabel">
            <span>整体对话与交互脉搏</span>
            <button
              type="button"
              className="awbLinkBtn"
              onClick={() => onJumpToTab('sessions')}
            >
              回溯对话 →
            </button>
          </div>
          <div className="awbKpiHeroRow">
            <div className="awbKpiValue tnum">
              {sessionCounts ? fmt(sessionCounts.created.interactive) : '—'}
            </div>
            <PulseDelta pct={comp?.interactive_sessions_pct} />
            <small className="awbMutedText">场新建顶层对话</small>
          </div>
          {interactiveShare !== null && (
            <div className="awbProportionBar" title="人工交互 vs 后台子任务 Token 占比">
              <span
                style={{
                  width: `${Math.max(3, interactiveShare * 100)}%`,
                  background: 'var(--brand-600)',
                }}
              />
              <span
                style={{
                  width: `${Math.max(3, (1 - interactiveShare) * 100)}%`,
                  background: 'var(--chart-3)',
                }}
              />
            </div>
          )}
          <div className="awbKpiFoot tnum">
            <span>
              活跃有记录 <b>{fmt(data?.session_count || 0)}</b>
            </span>
            <span>
              桌面 <b>{fmt(desktopCreated)}</b> · 人工占比{' '}
              <b>{interactiveShare !== null ? fmtPercent(interactiveShare, 0) : '—'}</b>
            </span>
          </div>
        </article>

        {/* Pillar 4: Nexus Automations & Budget Pulse */}
        <article className="awbKpiCard">
          {(pulse === null || nxPulse?.available) && (!agent || agent === 'nexus') ? (
            <>
              <div className="awbKpiLabel">
                <span>Nexus 自动化与后台产出</span>
                <button
                  type="button"
                  className="awbLinkBtn"
                  onClick={() => onJumpToTab('nexus')}
                >
                  自动化回溯 →
                </button>
              </div>
              <div className="awbKpiHeroRow">
                <div className="awbKpiValue tnum">
                  {pulse === null ? '…' : fmt(nxTaskRuns)}
                </div>
                <small className="awbMutedText">次任务执行</small>
                {nxTaskFail > 0 ? (
                  <span className="awbTag is-err tnum">{nxTaskFail} 失败</span>
                ) : nxSuccessRate !== null ? (
                  <span className="awbTag is-ok tnum">
                    成功率 {fmtPercent(nxSuccessRate, 0)}
                  </span>
                ) : null}
              </div>
              <div className="awbMiniChips tnum">
                <span>大脑巡检 {fmt(nxBrainRuns)}</span>
                <span>建卡/动作 {fmt(nxSummary?.brain_actions_count || 0)}</span>
                <span>交付物 {fmt(nxDeliverables)}</span>
              </div>
              <div className="awbKpiFoot tnum">
                {budgetStatus ? (
                  <>
                    <span>
                      今日花费{' '}
                      <b>{money(budgetStatus.today.utilized_usd, '$0.00')}</b>
                    </span>
                    <button
                      type="button"
                      className="awbLinkBtn"
                      onClick={() => onJumpToTab('models_cost', 'cost')}
                    >
                      本月 {money(budgetStatus.month.utilized_usd, '$0.00')} →
                    </button>
                  </>
                ) : (
                  <span>点击查看任务卷宗、跳过理由与交付成果</span>
                )}
              </div>
            </>
          ) : (
            <>
              <div className="awbKpiLabel">
                <span>模型调用与预算状态</span>
                <button
                  type="button"
                  className="awbLinkBtn"
                  onClick={() => onJumpToTab('models_cost', 'cost')}
                >
                  成本中心 →
                </button>
              </div>
              <div className="awbKpiDual">
                <div>
                  <div className="awbKpiValue tnum">
                    {summary ? requestCountLabel(summary) : '—'}
                  </div>
                  <small>已知 API 调用</small>
                </div>
                <div className="awbKpiDivider" />
                <div>
                  <div className="awbKpiValueSecondary tnum">
                    {summary
                      ? avgTokensPerCall(
                          summary.total_tokens,
                          summary.requests,
                          summary.request_count_unknown_rows || 0,
                        )
                      : '—'}
                  </div>
                  <small>单次均耗 Tok</small>
                </div>
              </div>
              <div className="awbKpiFoot tnum">
                {budgetStatus ? (
                  <>
                    <span>今日 {money(budgetStatus.today.utilized_usd, '$0.00')}</span>
                    <span>本月 {money(budgetStatus.month.utilized_usd, '$0.00')}</span>
                  </>
                ) : (
                  <span>按原生 API 调用计入</span>
                )}
              </div>
            </>
          )}
        </article>
      </section>

      {/* Layer 2: 12-Col Bento Analytical Canvas (7-col Multi-Dim Trend + 5-col Platform Efficiency Matrix) */}
      <div className="awbBentoMainGrid">
        <MultiDimTrendChart
          rows={data?.trend || []}
          grain={data?.trend_granularity || 'day'}
          activityCells={activity?.heatmap || []}
          agentList={agentList}
          activeAgent={agent}
          unattributedTokens={data?.unattributed_tokens || 0}
          onInspectDay={onInspectDaySessions}
          onFocusDay={onDrillDownGlobal}
        />

        <section className="awbCard awbPlatformMatrixCard" aria-label="平台来源与效率对比">
          <div className="awbCardHead">
            <div>
              <h3>平台分布与时间/算力矩阵</h3>
              <p>点击任意平台聚焦全局；同屏呈现 Token、墙钟时长与等效成本</p>
            </div>
            <button
              type="button"
              className="awbLinkBtn"
              onClick={() => onJumpToTab('models_cost', 'models')}
            >
              模型洞察 →
            </button>
          </div>

          <div className="awbPlatformMatrixList">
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
              const shortLabel =
                meta.label === 'Antigravity CLI (Nexus)' ? 'Nexus CLI' : meta.label

              return (
                <button
                  key={id}
                  type="button"
                  className={`awbPlatformRow${isSelected ? ' is-selected' : ''}`}
                  aria-pressed={isSelected}
                  onClick={() => onSelectAgent(isSelected ? '' : id)}
                  style={{ '--platform-color': meta.color } as React.CSSProperties}
                >
                  <div className="awbPlatformRowTop">
                    <div className="awbPlatformName">
                      <span
                        className="awbAgentBadge"
                        style={{ background: meta.soft, color: meta.ink }}
                      >
                        {meta.short}
                      </span>
                      <strong>{shortLabel}</strong>
                      <span className="awbPrecisionPill">{precisionLabel(src.precision)}</span>
                    </div>
                    <div className="awbPlatformRowPrimary tnum">
                      <strong>{fmtCompact(src.total_tokens)}</strong>
                      <span>{fmtPercent(share)}</span>
                    </div>
                  </div>

                  <div className="awbMiniBar">
                    <span
                      style={{
                        width: `${Math.min(100, Math.max(share > 0 ? 1.5 : 0, share * 100))}%`,
                        background: meta.color,
                      }}
                    />
                  </div>

                  <div className="awbPlatformRowMetrics tnum">
                    <span>
                      时长{' '}
                      <b>
                        {agentRuntime && agentRuntime.wall_ms > 0
                          ? formatDurationCompact(agentRuntime.wall_ms)
                          : '—'}
                      </b>
                    </span>
                    <span>
                      调用 <b>{requestCountLabel(src)}</b>
                    </span>
                    <span>
                      缓存 <b>{hitRate === null ? '—' : fmtPercent(hitRate, 0)}</b>
                    </span>
                    <span>
                      花费{' '}
                      <b>
                        {agentCost?.estimated_spend_usd != null
                          ? money(agentCost.estimated_spend_usd)
                          : '—'}
                      </b>
                    </span>
                  </div>
                </button>
              )
            })}
          </div>
        </section>
      </div>

      {/* Unified Activity Heatmap & Runtime Efficiency Band */}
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

      {/* Layer 3: Live Dual-Track Retrospection Stream (Recent Conversations | Recent Nexus | Top & Anomalies) */}
      <section className="awbCard awbStreamCard" aria-label="全局对话与自动化回溯流">
        <div className="awbCardHead">
          <div className="awbSegmented" role="tablist" aria-label="回溯动态流切换">
            <button
              type="button"
              role="tab"
              aria-selected={streamTab === 'recent'}
              className={streamTab === 'recent' ? 'is-active' : ''}
              onClick={() => setStreamTab('recent')}
            >
              <span>最近活跃对话</span>
              <em className="awbTabCount tnum">{recentSessions.length}</em>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={streamTab === 'nexus'}
              className={streamTab === 'nexus' ? 'is-active' : ''}
              onClick={() => setStreamTab('nexus')}
            >
              <span>最新 Nexus 自动化</span>
              <em className="awbTabCount tnum">{recentNexusItems.length}</em>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={streamTab === 'anomalies'}
              className={streamTab === 'anomalies' ? 'is-active' : ''}
              onClick={() => setStreamTab('anomalies')}
            >
              <span>高消耗排行 &amp; 效率诊断</span>
              {totalAnomalies > 0 && (
                <span className="awbTag is-warn tnum">{totalAnomalies} 预警</span>
              )}
            </button>
          </div>

          <button
            type="button"
            className="awbLinkBtn"
            onClick={() =>
              onJumpToTab(streamTab === 'nexus' ? 'nexus' : 'sessions')
            }
          >
            {streamTab === 'nexus' ? '打开 Nexus 自动化中心 →' : '打开完整对话工作台 →'}
          </button>
        </div>

        {/* Stream Tab 1: Recent Active Conversations (Directly fulfills Goal 1!) */}
        {streamTab === 'recent' && (
          <>
            {recentSessions.length === 0 ? (
              <div className="awbEmptyState">
                {loading ? '正在读取最近活跃对话…' : '所选区间内暂无顶层对话记录'}
              </div>
            ) : (
              <div className="awbStreamGrid">
                {recentSessions.map(row => {
                  const meta = getAgentMeta(row.agent)
                  return (
                    <article
                      key={`${row.device_id}:${row.agent}:${row.native_id}`}
                      className="awbStreamItem"
                      onClick={() =>
                        onJumpToSession({
                          agent: row.agent,
                          native_id: row.native_id,
                          device_id: row.device_id,
                          day: dayOf(row.last_at),
                          title: row.title,
                          session_kind: row.session_kind,
                          inspector_tab: 'conversation',
                        })
                      }
                    >
                      <div className="awbStreamItemTop">
                        <span
                          className="awbAgentChip"
                          style={{ background: meta.soft, color: meta.ink }}
                        >
                          <i style={{ background: meta.color }} />
                          {meta.label}
                        </span>
                        <span className="awbMetaChip">
                          {friendlyDeviceName(row.device_name) ||
                            deviceNameMap.get(row.device_id) ||
                            '本机'}
                        </span>
                        {(row.subagent_count || 0) > 0 && (
                          <span className="awbSubagentBadge tnum">
                            ↳ {row.subagent_count} 子代理
                          </span>
                        )}
                        <span className="awbCardTime tnum" title={formatDateTime(row.last_at)}>
                          {formatRelative(row.last_at)}
                        </span>
                      </div>

                      <h4 className="awbStreamItemTitle" title={row.title}>
                        {row.title}
                      </h4>

                      {row.preview && (
                        <p className="awbStreamItemPreview">{row.preview}</p>
                      )}

                      <div className="awbStreamItemFoot tnum">
                        {row.session_total_tokens != null && (
                          <span className="awbTokenPill">
                            {row.session_tokens_partial ? '≥ ' : ''}
                            {fmtCompact(row.session_total_tokens)} Tok
                          </span>
                        )}
                        {row.agent_ms > 0 && <span>耗时 {formatDurationCompact(row.agent_ms)}</span>}
                        {row.messages > 0 && <span>{fmt(row.messages)} 消息</span>}
                        {row.file_count > 0 && <span>{fmt(row.file_count)} 文件</span>}
                        <span className="awbRowAction" style={{ marginLeft: 'auto' }}>
                          回溯对话 →
                        </span>
                      </div>
                    </article>
                  )
                })}
              </div>
            )}
          </>
        )}

        {/* Stream Tab 2: Recent Nexus Automations */}
        {streamTab === 'nexus' && (
          <>
            {!nxPulse?.available ? (
              <div className="awbEmptyState">
                当前环境未检测到本机 Nexus 运行库，可切至「Nexus 自动化」查看已归档的 CLI 会话。
              </div>
            ) : recentNexusItems.length === 0 ? (
              <div className="awbEmptyState">所选区间内暂无显著的 Nexus 任务执行或分诊动作</div>
            ) : (
              <div className="awbStreamGrid">
                {recentNexusItems.map(item => {
                  const isOk =
                    item.status === 'succeeded' ||
                    item.status === 'ok' ||
                    item.status === 'completed'
                  const isErr =
                    item.status === 'failed' ||
                    item.status === 'error' ||
                    item.status === 'budget_exceeded'
                  return (
                    <article
                      key={`${item.kind}:${item.id}`}
                      className="awbStreamItem"
                      onClick={() =>
                        onJumpToSession({
                          agent: 'nexus',
                          native_id: item.awb_session?.native_id || '',
                          device_id: item.awb_session?.device_id || '',
                          day: item.occurred_at?.slice(0, 10) || undefined,
                          title: item.title,
                          nexus_ref_kind:
                            item.kind === 'task_run' ? 'task_run' : 'brain_audit',
                          nexus_ref_id: item.ref_id,
                        })
                      }
                    >
                      <div className="awbStreamItemTop">
                        <span
                          className={`awbTag ${
                            isErr ? 'is-err' : isOk ? 'is-ok' : 'is-warn'
                          }`}
                        >
                          {item.badge}
                        </span>
                        <span className="awbMutedText">{item.subtitle}</span>
                        <span className="awbCardTime tnum">
                          {formatRelative(item.occurred_at)}
                        </span>
                      </div>
                      <h4 className="awbStreamItemTitle">{item.title}</h4>
                      {item.summary && (
                        <p className="awbStreamItemPreview">{item.summary}</p>
                      )}
                      <div className="awbStreamItemFoot tnum">
                        {item.total_tokens > 0 && (
                          <span className="awbTokenPill">
                            {fmtCompact(item.total_tokens)} Tok
                          </span>
                        )}
                        {item.duration_ms > 0 && (
                          <span>耗时 {formatDurationCompact(item.duration_ms)}</span>
                        )}
                        {!!item.deliverables_count && (
                          <span>{item.deliverables_count} 份交付物</span>
                        )}
                        <span className="awbRowAction" style={{ marginLeft: 'auto' }}>
                          回溯详情 →
                        </span>
                      </div>
                    </article>
                  )
                })}
              </div>
            )}
          </>
        )}

        {/* Stream Tab 3: High Token Leaderboard + Efficiency Anomalies + Budget Strip */}
        {streamTab === 'anomalies' && (
          <div className="awbStackSm">
            {budgetStatus && (() => {
              const hasDay =
                budgetStatus.today.budget_usd != null && budgetStatus.today.budget_usd > 0
              const hasMonth =
                budgetStatus.month.budget_usd != null && budgetStatus.month.budget_usd > 0
              const scope = hasDay
                ? {
                    label: '今日预算进度',
                    utilized: budgetStatus.today.utilized_usd,
                    limit: budgetStatus.today.budget_usd,
                    ratio: budgetStatus.today.utilization_ratio,
                    status: budgetStatus.today.status,
                  }
                : hasMonth
                  ? {
                      label: '本月预算进度',
                      utilized: budgetStatus.month.utilized_usd,
                      limit: budgetStatus.month.budget_usd,
                      ratio: budgetStatus.month.utilization_ratio,
                      status: budgetStatus.month.status,
                    }
                  : null
              const badge = scope ? budgetStatusMeta(scope.status) : null
              return (
                <div className="awbOverviewBudgetStrip">
                  <div className="awbOverviewBudgetTop">
                    <div className="awbOverviewBudgetLeft">
                      <span className="awbOverviewBudgetTitle">
                        {scope ? scope.label : '实时成本与预算监控'}
                      </span>
                      {badge && <span className={`awbTag ${badge.tone}`}>{badge.label}</span>}
                    </div>
                    <button
                      type="button"
                      className="awbLinkBtn"
                      onClick={() => onJumpToTab('models_cost', 'cost')}
                    >
                      预算与定价设置 →
                    </button>
                  </div>
                  {scope ? (
                    <div className="awbOverviewBudgetProgress">
                      <div className="awbOverviewBudgetNums tnum">
                        <span>
                          <strong>{money(scope.utilized, '$0.00')}</strong> /{' '}
                          {money(scope.limit)}
                        </span>
                        {scope.ratio != null && <span>{fmtPercent(scope.ratio, 0)}</span>}
                      </div>
                      <div className="awbBudgetBarTrack">
                        <div
                          className={`awbBudgetBarFill is-${scope.status}`}
                          style={{
                            width: `${Math.min(100, Math.max(0, (scope.ratio || 0) * 100))}%`,
                          }}
                        />
                      </div>
                    </div>
                  ) : (
                    <div className="awbOverviewBudgetUnset tnum">
                      今日 {money(budgetStatus.today.utilized_usd, '$0.00')} · 本月累计{' '}
                      {money(budgetStatus.month.utilized_usd, '$0.00')}
                    </div>
                  )}
                </div>
              )
            })()}

            <div className="awbDiagSubBar">
              <div className="awbSegmented">
                <button
                  type="button"
                  className={diagSubTab === 'top_tokens' ? 'is-active' : ''}
                  onClick={() => setDiagSubTab('top_tokens')}
                >
                  高消耗会话 Top 8
                </button>
                <button
                  type="button"
                  className={diagSubTab === 'high_context' ? 'is-active' : ''}
                  onClick={() => setDiagSubTab('high_context')}
                >
                  超长上下文请求
                  <em className="awbTabCount tnum">{fmt(highCtxCount)}</em>
                </button>
                <button
                  type="button"
                  className={diagSubTab === 'low_cache' ? 'is-active' : ''}
                  onClick={() => setDiagSubTab('low_cache')}
                >
                  低缓存命中预警
                  <em className="awbTabCount tnum">{fmt(lowCacheCount)}</em>
                </button>
              </div>
            </div>

            {diagSubTab === 'top_tokens' && (
              <div className="awbTableWrap">
                <table className="awbTable awbTableCompact">
                  <thead>
                    <tr>
                      <th style={{ width: '36px' }}>#</th>
                      <th>会话标题</th>
                      <th>平台</th>
                      <th>设备</th>
                      <th className="num">处理 Token</th>
                      <th className="num">缓存命中</th>
                      <th className="num">调用</th>
                      <th className="num">最近活动</th>
                      <th className="num">操作</th>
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
                              inspector_tab: 'conversation',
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
                            {deviceNameMap.get(row.device_id) || '本机'}
                          </td>
                          <td className="num tnum">
                            <strong>{fmtCompact(row.total_tokens)}</strong>
                          </td>
                          <td className="num tnum">
                            {hitRate === null ? '—' : fmtPercent(hitRate)}
                          </td>
                          <td className="num tnum">{requestCountLabel(row)}</td>
                          <td className="num tnum awbMutedCell">
                            {formatTimeShort(row.last_request)}
                          </td>
                          <td className="num">
                            <span className="awbRowAction">回溯 →</span>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {diagSubTab === 'high_context' &&
              (highCtxRows.length === 0 ? (
                <div className="awbEmptyState">当前时段未触发单次超长上下文（≥100K）阈值</div>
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
                        <th className="num">操作</th>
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
                                inspector_tab: 'conversation',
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
                              <strong className="awbWarnNum">
                                {fmtCompact(row.input_tokens)}
                              </strong>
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
                              <span className="awbRowAction">回溯 →</span>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              ))}

            {diagSubTab === 'low_cache' &&
              (lowCacheRows.length === 0 ? (
                <div className="awbEmptyState">当前时段未发现低缓存命中会话</div>
              ) : (
                <div className="awbTableWrap">
                  <table className="awbTable awbTableCompact">
                    <thead>
                      <tr>
                        <th>平台 / 会话</th>
                        <th>类型</th>
                        <th className="num">累计输入</th>
                        <th className="num">缓存命中率</th>
                        <th className="num">调用数</th>
                        <th className="num">操作</th>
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
                                inspector_tab: 'conversation',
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
                                {row.session_kind === 'internal' ? '后台' : '人工'}
                              </span>
                            </td>
                            <td className="num tnum">
                              <strong>{fmtCompact(row.input_tokens)}</strong>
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
                              <span className="awbRowAction">回溯 →</span>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              ))}
          </div>
        )}
      </section>
    </div>
  )
}
