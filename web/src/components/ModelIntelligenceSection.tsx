import { useMemo, useState } from 'react'
import {
  avgTokensPerCall,
  fmt,
  fmtCacheRate,
  fmtCompact,
  fmtPercent,
  fmtUsd,
  formatTimeShort,
  requestCountLabel,
} from '../api'
import {
  buildModelReportCsv,
  buildModelReportMarkdown,
  copyMarkdown,
  downloadCsv,
  downloadMarkdown,
} from '../export'
import {
  getAgentMeta,
  type ModelReportData,
  type ReportModel,
  type ScatterPoint,
} from '../types'

interface ModelIntelligenceSectionProps {
  data: ModelReportData | null
  loading: boolean
  activeModel: string
  onSelectModel: (row: ReportModel) => void
  onClearModel: () => void
}

const SERIES_COLORS = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
  'var(--chart-6)',
]

type RankMetric = 'total_tokens' | 'requests' | 'output_tokens' | 'cached_input_tokens' | 'cache_hit_rate'
type HourMetric = 'total_tokens' | 'requests' | 'output_tokens' | 'cached_input_tokens'
type SortKey =
  | 'total_tokens'
  | 'share'
  | 'requests'
  | 'avg'
  | 'fresh_input_tokens'
  | 'cache_hit_rate'
  | 'output_tokens'
  | 'out_in_ratio'
  | 'estimated_spend_usd'
  | 'cache_savings_usd'

function modelKey(agent: string, model: string): string {
  return `${agent}:${model}`
}

function modelLabel(agent: string, model: string): string {
  return `${getAgentMeta(agent).label} · ${model}`
}

function niceMax(val: number): number {
  if (val <= 0) return 100
  const exp = Math.floor(Math.log10(val))
  const mag = Math.pow(10, exp)
  const norm = val / mag
  const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10
  return step * mag
}

function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) }
}

function donutArcPath(
  cx: number,
  cy: number,
  outerR: number,
  innerR: number,
  startDeg: number,
  endDeg: number,
): string {
  const span = Math.min(359.95, endDeg - startDeg)
  const end = startDeg + span
  const p1 = polarToCartesian(cx, cy, outerR, startDeg)
  const p2 = polarToCartesian(cx, cy, outerR, end)
  const p3 = polarToCartesian(cx, cy, innerR, end)
  const p4 = polarToCartesian(cx, cy, innerR, startDeg)
  const largeArc = span > 180 ? 1 : 0
  return [
    `M ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`,
    `A ${outerR} ${outerR} 0 ${largeArc} 1 ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`,
    `L ${p3.x.toFixed(2)} ${p3.y.toFixed(2)}`,
    `A ${innerR} ${innerR} 0 ${largeArc} 0 ${p4.x.toFixed(2)} ${p4.y.toFixed(2)}`,
    'Z',
  ].join(' ')
}

export function ModelIntelligenceSection({
  data,
  loading,
  activeModel,
  onSelectModel,
  onClearModel,
}: ModelIntelligenceSectionProps) {
  const [rankMetric, setRankMetric] = useState<RankMetric>('total_tokens')
  const [hoveredSlice, setHoveredSlice] = useState<string | null>(null)
  const [seriesMode, setSeriesMode] = useState<'abs_tokens' | 'abs_requests' | 'share_pct'>(
    'abs_tokens',
  )
  const [trendHoverIdx, setTrendHoverIdx] = useState<number | null>(null)
  const [hourMetric, setHourMetric] = useState<HourMetric>('total_tokens')
  const [hourHover, setHourHover] = useState<number | null>(null)
  const [scatterScale, setScatterScale] = useState<'log' | 'linear'>('log')
  const [scatterHover, setScatterHover] = useState<{
    point: ScatterPoint
    xPct: number
    yPct: number
  } | null>(null)
  const [sortKey, setSortKey] = useState<SortKey>('total_tokens')
  const [sortDir, setSortDir] = useState<'desc' | 'asc'>('desc')
  const [copiedTable, setCopiedTable] = useState(false)

  const models = data?.models || []
  const totalTokens = useMemo(
    () => models.reduce((sum, r) => sum + r.total_tokens, 0),
    [models],
  )

  // Ranked bar data
  const topRanked = useMemo(() => {
    const valOf = (r: ReportModel) =>
      rankMetric === 'cache_hit_rate' ? r.cache_hit_rate ?? -1 : r[rankMetric]
    return [...models].sort((a, b) => valOf(b) - valOf(a)).slice(0, 7)
  }, [models, rankMetric])

  const maxRankVal = useMemo(() => {
    if (rankMetric === 'cache_hit_rate') return 1
    return Math.max(1, ...topRanked.map(r => r[rankMetric]))
  }, [topRanked, rankMetric])

  // SVG Donut slices (Top 5 + Other)
  const donutSlices = useMemo(() => {
    const top5 = models.slice(0, 5)
    const topSum = top5.reduce((s, r) => s + r.total_tokens, 0)
    const other = Math.max(0, totalTokens - topSum)
    const raw = [
      ...top5.map((r, i) => ({
        key: modelKey(r.agent, r.model),
        label: modelLabel(r.agent, r.model),
        shortName: r.model,
        value: r.total_tokens,
        color: SERIES_COLORS[i],
        modelRow: r as ReportModel | null,
      })),
      ...(other > 0
        ? [
            {
              key: '__other__',
              label: '其他模型',
              shortName: '其他模型',
              value: other,
              color: SERIES_COLORS[5],
              modelRow: null as ReportModel | null,
            },
          ]
        : []),
    ]
    let cursor = 0
    return raw.map(item => {
      const share = totalTokens > 0 ? item.value / totalTokens : 0
      const startDeg = cursor
      const endDeg = cursor + share * 360
      cursor = endDeg
      return { ...item, share, startDeg, endDeg }
    })
  }, [models, totalTokens])

  const activeDonut = donutSlices.find(s => s.key === hoveredSlice) || null

  // Multi-series Model Trend
  const periods = data?.periods || []
  const rawSeriesMetric = seriesMode === 'abs_requests' ? 'requests' : 'total_tokens'
  const seriesModels = useMemo(() => {
    if (!data) return []
    return models
      .filter(m =>
        data.series.some(
          s => s.agent === m.agent && s.model === m.model && s[rawSeriesMetric] > 0,
        ),
      )
      .slice(0, 5)
  }, [data, models, rawSeriesMetric])

  const seriesMatrix = useMemo(() => {
    if (!data) return []
    const lookup = new Map<string, number>()
    for (const s of data.series) {
      lookup.set(`${s.period}|${s.agent}|${s.model}`, s[rawSeriesMetric])
    }
    return periods.map(period => {
      const rawVals = seriesModels.map(
        m => lookup.get(`${period}|${m.agent}|${m.model}`) || 0,
      )
      const periodSum = rawVals.reduce((a, b) => a + b, 0)
      return {
        period,
        rawVals,
        pctVals: rawVals.map(v => (periodSum > 0 ? (v / periodSum) * 100 : 0)),
        periodSum,
      }
    })
  }, [data, periods, seriesModels, rawSeriesMetric])

  const trendMax = useMemo(() => {
    if (seriesMode === 'share_pct') return 100
    const peak = Math.max(0, ...seriesMatrix.flatMap(r => r.rawVals))
    return niceMax(peak)
  }, [seriesMatrix, seriesMode])

  // 24-Hour Diurnal Distribution
  const hourBuckets = useMemo(() => {
    const arr = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      total_tokens: 0,
      requests: 0,
      output_tokens: 0,
      cached_input_tokens: 0,
    }))
    if (!data) return arr
    for (const row of data.hours) {
      if (row.hour >= 0 && row.hour < 24) {
        arr[row.hour].total_tokens += row.total_tokens
        arr[row.hour].requests += row.requests
        arr[row.hour].output_tokens += row.output_tokens
        arr[row.hour].cached_input_tokens += row.cached_input_tokens
      }
    }
    return arr
  }, [data])

  const maxHourVal = Math.max(1, ...hourBuckets.map(h => h[hourMetric]))
  const totalHourVal = hourBuckets.reduce((s, h) => s + h[hourMetric], 0)
  const peakHour = useMemo(() => {
    let best = hourBuckets[0]
    for (const b of hourBuckets) {
      if (b[hourMetric] > best[hourMetric]) best = b
    }
    return best
  }, [hourBuckets, hourMetric])

  // Scatter plot with Linear / Log scale
  const points = data?.points || []
  const scatterBounds = useMemo(() => {
    const maxIn = Math.max(10, ...points.map(p => p.input_tokens))
    const maxOut = Math.max(10, ...points.map(p => p.output_tokens))
    return {
      maxIn: niceMax(maxIn),
      maxOut: niceMax(maxOut),
      logMaxIn: Math.ceil(Math.log10(Math.max(10, maxIn))),
      logMaxOut: Math.ceil(Math.log10(Math.max(10, maxOut))),
    }
  }, [points])

  const modelColorIndex = useMemo(() => {
    const map = new Map<string, string>()
    models.forEach((m, i) => {
      map.set(modelKey(m.agent, m.model), SERIES_COLORS[i % SERIES_COLORS.length])
    })
    return map
  }, [models])

  // Sortable Model Table
  const sortedModels = useMemo(() => {
    const getSortVal = (r: ReportModel): number => {
      switch (sortKey) {
        case 'total_tokens':
          return r.total_tokens
        case 'share':
          return totalTokens > 0 ? r.total_tokens / totalTokens : 0
        case 'requests':
          return r.requests
        case 'avg':
          return (r.request_count_unknown_rows || 0) > 0 || r.requests <= 0
            ? -1
            : r.total_tokens / r.requests
        case 'fresh_input_tokens':
          return r.fresh_input_tokens
        case 'cache_hit_rate':
          return r.cache_hit_rate ?? -1
        case 'output_tokens':
          return r.output_tokens
        case 'out_in_ratio':
          return r.input_tokens > 0 ? r.output_tokens / r.input_tokens : -1
        case 'estimated_spend_usd':
          return r.cost?.priced && r.cost.estimated_spend_usd != null
            ? r.cost.estimated_spend_usd
            : -1
        case 'cache_savings_usd':
          return r.cost?.priced && r.cost.cache_savings_usd != null
            ? r.cost.cache_savings_usd
            : -1
      }
    }
    return [...models].sort((a, b) => {
      const diff = getSortVal(a) - getSortVal(b)
      return sortDir === 'desc' ? -diff : diff
    })
  }, [models, sortKey, sortDir, totalTokens])

  function toggleSort(key: SortKey) {
    if (sortKey === key) {
      setSortDir(d => (d === 'desc' ? 'asc' : 'desc'))
    } else {
      setSortKey(key)
      setSortDir('desc')
    }
  }

  const sortIndicator = (key: SortKey) =>
    sortKey === key ? (sortDir === 'desc' ? ' ↓' : ' ↑') : ''

  if (!data) {
    return (
      <section className="awbCard">
        <div className="awbEmptyState">
          {loading ? '正在计算模型洞察指标…' : '暂无模型分析数据'}
        </div>
      </section>
    )
  }

  // Multi-series SVG geometry
  const TW = 680
  const TH = 250
  const tPadL = 54
  const tPadR = 16
  const tPadT = 18
  const tPadB = 34
  const tPlotW = TW - tPadL - tPadR
  const tPlotH = TH - tPadT - tPadB
  const tx = (i: number) =>
    periods.length <= 1 ? tPadL + tPlotW / 2 : tPadL + (i / (periods.length - 1)) * tPlotW
  const ty = (v: number) => tPadT + tPlotH - (Math.max(0, v) / trendMax) * tPlotH
  const tTickStep = Math.max(1, Math.ceil(periods.length / 7))
  const hoveredPeriod = trendHoverIdx !== null ? seriesMatrix[trendHoverIdx] : null

  // Scatter SVG geometry
  const SW = 620
  const SH = 250
  const sPadL = 54
  const sPadR = 18
  const sPadT = 16
  const sPadB = 36
  const sPlotW = SW - sPadL - sPadR
  const sPlotH = SH - sPadT - sPadB

  const sx = (val: number) => {
    if (scatterScale === 'linear') {
      return sPadL + (Math.max(0, val) / scatterBounds.maxIn) * sPlotW
    }
    const logVal = Math.log10(Math.max(1, val))
    return sPadL + (Math.min(scatterBounds.logMaxIn, logVal) / Math.max(1, scatterBounds.logMaxIn)) * sPlotW
  }
  const sy = (val: number) => {
    if (scatterScale === 'linear') {
      return sPadT + sPlotH - (Math.max(0, val) / scatterBounds.maxOut) * sPlotH
    }
    const logVal = Math.log10(Math.max(1, val))
    return (
      sPadT +
      sPlotH -
      (Math.min(scatterBounds.logMaxOut, logVal) / Math.max(1, scatterBounds.logMaxOut)) * sPlotH
    )
  }

  const scatterXTicks =
    scatterScale === 'linear'
      ? [0, 0.25, 0.5, 0.75, 1].map(r => ({ val: scatterBounds.maxIn * r, pos: sPadL + r * sPlotW }))
      : Array.from({ length: scatterBounds.logMaxIn + 1 }, (_, p) => ({
          val: Math.pow(10, p),
          pos: sx(Math.pow(10, p)),
        }))

  const scatterYTicks =
    scatterScale === 'linear'
      ? [0, 0.25, 0.5, 0.75, 1].map(r => ({
          val: scatterBounds.maxOut * r,
          pos: sPadT + sPlotH * (1 - r),
        }))
      : Array.from({ length: scatterBounds.logMaxOut + 1 }, (_, p) => ({
          val: Math.pow(10, p),
          pos: sy(Math.pow(10, p)),
        }))

  return (
    <div className="awbStack">
      <div className="awbSectionHead">
        <div>
          <h2>模型智能与效率洞察</h2>
          <p>
            跨模型规模占比、趋势演变、24 小时节律与输入/输出特征分布；点击任意模型聚焦全局分析
          </p>
        </div>
        <div className="awbHeadBadges">
          <span className="awbPillStatic tnum">{fmt(models.length)} 个活跃模型</span>
          {activeModel && (
            <button type="button" className="awbClearChip" onClick={onClearModel}>
              当前筛选：{activeModel} ×
            </button>
          )}
        </div>
      </div>

      {/* Row 1: SVG Donut + Ranked Bar */}
      <div className="awbGrid2Asym">
        <article className="awbCard">
          <div className="awbCardHead">
            <div>
              <h3>模型份额构成</h3>
              <p>处理 Token 占比（前 5 模型及其他）；点击扇区聚焦</p>
            </div>
          </div>
          {totalTokens <= 0 ? (
            <div className="awbEmptyChart">所选范围暂无模型用量</div>
          ) : (
            <div className="awbDonutLayout">
              <svg
                className="awbDonutSvg"
                viewBox="0 0 210 210"
                role="img"
                aria-label="模型处理 Token 占比环形图"
              >
                {donutSlices.map(s => {
                  const isActive = hoveredSlice === s.key
                  return (
                    <path
                      key={s.key}
                      d={donutArcPath(
                        105,
                        105,
                        isActive ? 94 : 88,
                        56,
                        s.startDeg,
                        s.endDeg,
                      )}
                      fill={s.color}
                      stroke="var(--bg-surface)"
                      strokeWidth="2"
                      opacity={hoveredSlice && !isActive ? 0.45 : 1}
                      style={{ cursor: s.modelRow ? 'pointer' : 'default', transition: 'all 140ms ease' }}
                      onPointerEnter={() => setHoveredSlice(s.key)}
                      onPointerLeave={() => setHoveredSlice(null)}
                      onClick={() => s.modelRow && onSelectModel(s.modelRow)}
                    />
                  )
                })}
                <text x="105" y="99" textAnchor="middle" className="awbDonutCenterVal tnum">
                  {activeDonut ? fmtPercent(activeDonut.share) : fmtCompact(totalTokens)}
                </text>
                <text x="105" y="118" textAnchor="middle" className="awbDonutCenterSub">
                  {activeDonut
                    ? activeDonut.shortName.length > 16
                      ? activeDonut.shortName.slice(0, 15) + '…'
                      : activeDonut.shortName
                    : '总处理 Token'}
                </text>
              </svg>

              <div className="awbDonutLegend">
                {donutSlices.map(s => (
                  <button
                    key={s.key}
                    type="button"
                    className={`awbDonutLegendRow${hoveredSlice === s.key ? ' is-active' : ''}`}
                    disabled={!s.modelRow}
                    onPointerEnter={() => setHoveredSlice(s.key)}
                    onPointerLeave={() => setHoveredSlice(null)}
                    onClick={() => s.modelRow && onSelectModel(s.modelRow)}
                  >
                    <i style={{ background: s.color }} />
                    <span title={s.label}>{s.label}</span>
                    <b className="tnum">{fmtPercent(s.share)}</b>
                    <small className="tnum">{fmtCompact(s.value)}</small>
                  </button>
                ))}
              </div>
            </div>
          )}
        </article>

        <article className="awbCard">
          <div className="awbCardHead">
            <div>
              <h3>模型排行对比</h3>
              <p>前 7 模型横向对比；点击任意条目筛选整站</p>
            </div>
            <select
              className="awbSelectSmall"
              aria-label="排行指标"
              value={rankMetric}
              onChange={e => setRankMetric(e.target.value as RankMetric)}
            >
              <option value="total_tokens">处理 Token</option>
              <option value="requests">已知调用次数</option>
              <option value="output_tokens">输出 Token</option>
              <option value="cached_input_tokens">缓存读取</option>
              <option value="cache_hit_rate">缓存命中率</option>
            </select>
          </div>

          {topRanked.length === 0 ? (
            <div className="awbEmptyChart">所选范围暂无模型数据</div>
          ) : (
            <div className="awbRankedBars">
              {topRanked.map((row, idx) => {
                const key = modelKey(row.agent, row.model)
                const rawVal =
                  rankMetric === 'cache_hit_rate'
                    ? row.cache_hit_rate ?? 0
                    : row[rankMetric]
                const pct = Math.min(100, (Math.max(0, rawVal) / maxRankVal) * 100)
                const color = modelColorIndex.get(key) || SERIES_COLORS[idx % SERIES_COLORS.length]
                const meta = getAgentMeta(row.agent)
                return (
                  <button
                    key={key}
                    type="button"
                    className={`awbRankRow${hoveredSlice === key ? ' is-active' : ''}`}
                    onPointerEnter={() => setHoveredSlice(key)}
                    onPointerLeave={() => setHoveredSlice(null)}
                    onClick={() => onSelectModel(row)}
                  >
                    <div className="awbRankInfo">
                      <span
                        className="awbAgentMiniDot"
                        style={{ background: meta.color }}
                        title={meta.label}
                      />
                      <span className="awbRankName" title={modelLabel(row.agent, row.model)}>
                        {row.model}
                      </span>
                      <small className="awbMutedText">{meta.label}</small>
                    </div>
                    <div className="awbRankTrack">
                      <span style={{ width: `${pct}%`, background: color }} />
                    </div>
                    <strong className="awbRankValue tnum">
                      {rankMetric === 'requests'
                        ? requestCountLabel(row)
                        : rankMetric === 'cache_hit_rate'
                          ? fmtCacheRate(row.cache_hit_rate)
                          : fmtCompact(rawVal)}
                    </strong>
                  </button>
                )
              })}
            </div>
          )}
        </article>
      </div>

      {/* Row 2: Multi-Series Trend + 24-Hour Diurnal */}
      <div className="awbGrid2Asym">
        <article className="awbCard">
          <div className="awbCardHead">
            <div>
              <h3>多模型趋势对比</h3>
              <p>
                按{data.grain === 'day' ? '日' : data.grain === 'week' ? '周' : '月'}对比前 5
                活跃模型 · 仅含原生边界可归属的用量
              </p>
            </div>
            <div className="awbSegmented" role="group" aria-label="趋势显示模式">
              <button
                type="button"
                className={seriesMode === 'abs_tokens' ? 'is-active' : ''}
                onClick={() => setSeriesMode('abs_tokens')}
              >
                Token
              </button>
              <button
                type="button"
                className={seriesMode === 'share_pct' ? 'is-active' : ''}
                onClick={() => setSeriesMode('share_pct')}
              >
                占比 %
              </button>
              <button
                type="button"
                className={seriesMode === 'abs_requests' ? 'is-active' : ''}
                onClick={() => setSeriesMode('abs_requests')}
              >
                调用数
              </button>
            </div>
          </div>

          {seriesModels.length === 0 || !seriesMatrix.some(r => r.periodSum > 0) ? (
            <div className="awbEmptyChart">所选区间内暂无可对比的时间序列数据</div>
          ) : (
            <div className="awbChartStage" onPointerLeave={() => setTrendHoverIdx(null)}>
              <svg
                className="awbSvgChart"
                viewBox={`0 0 ${TW} ${TH}`}
                role="img"
                aria-label="多模型时间趋势折线图"
              >
                {[0, 0.25, 0.5, 0.75, 1].map((ratio, idx) => {
                  const val = trendMax * ratio
                  const y = tPadT + tPlotH * (1 - ratio)
                  return (
                    <g key={idx}>
                      <line
                        x1={tPadL}
                        y1={y}
                        x2={TW - tPadR}
                        y2={y}
                        stroke={idx === 0 ? 'var(--chart-axis)' : 'var(--chart-grid)'}
                        strokeDasharray={idx === 0 ? undefined : '3 3'}
                      />
                      <text x={tPadL - 8} y={y + 4} textAnchor="end" className="awbAxisText">
                        {seriesMode === 'share_pct'
                          ? `${Math.round(val)}%`
                          : val === 0
                            ? '0'
                            : fmtCompact(val)}
                      </text>
                    </g>
                  )
                })}

                {seriesModels.map((m, mIdx) => {
                  const color =
                    modelColorIndex.get(modelKey(m.agent, m.model)) ||
                    SERIES_COLORS[mIdx % SERIES_COLORS.length]
                  const pts = seriesMatrix
                    .map((row, i) => {
                      const v = seriesMode === 'share_pct' ? row.pctVals[mIdx] : row.rawVals[mIdx]
                      return `${tx(i).toFixed(1)},${ty(v).toFixed(1)}`
                    })
                    .join(' ')
                  return (
                    <g key={modelKey(m.agent, m.model)}>
                      <polyline
                        points={pts}
                        fill="none"
                        stroke={color}
                        strokeWidth="2.3"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                      {trendHoverIdx !== null && (
                        <circle
                          cx={tx(trendHoverIdx)}
                          cy={ty(
                            seriesMode === 'share_pct'
                              ? seriesMatrix[trendHoverIdx].pctVals[mIdx]
                              : seriesMatrix[trendHoverIdx].rawVals[mIdx],
                          )}
                          r="4.2"
                          fill={color}
                          stroke="var(--bg-surface)"
                          strokeWidth="1.8"
                        />
                      )}
                    </g>
                  )
                })}

                {trendHoverIdx !== null && (
                  <line
                    x1={tx(trendHoverIdx)}
                    y1={tPadT}
                    x2={tx(trendHoverIdx)}
                    y2={tPadT + tPlotH}
                    stroke="var(--chart-crosshair)"
                    strokeOpacity="0.35"
                    strokeDasharray="3 3"
                    pointerEvents="none"
                  />
                )}

                {periods.map((p, i) => {
                  if (i !== 0 && i !== periods.length - 1 && i % tTickStep !== 0) return null
                  return (
                    <text
                      key={p}
                      x={tx(i)}
                      y={TH - 10}
                      textAnchor={i === 0 ? 'start' : i === periods.length - 1 ? 'end' : 'middle'}
                      className="awbAxisText"
                    >
                      {data.grain === 'month' ? p.slice(0, 7) : p.slice(5)}
                    </text>
                  )
                })}

                {periods.map((p, i) => {
                  const slot = periods.length > 1 ? tPlotW / (periods.length - 1) : tPlotW
                  const hx = Math.max(tPadL, tx(i) - slot / 2)
                  return (
                    <rect
                      key={`hit-${p}`}
                      x={hx}
                      y={tPadT}
                      width={Math.max(6, slot)}
                      height={tPlotH}
                      fill="transparent"
                      onPointerEnter={() => setTrendHoverIdx(i)}
                      onPointerMove={() => setTrendHoverIdx(i)}
                    />
                  )
                })}
              </svg>

              {hoveredPeriod && trendHoverIdx !== null && (
                <div
                  className="awbChartTooltip"
                  style={{
                    left: `${Math.min(68, Math.max(4, (tx(trendHoverIdx) / TW) * 100))}%`,
                  }}
                >
                  <div className="awbTipTitle tnum">
                    <strong>{hoveredPeriod.period}</strong>
                  </div>
                  <div className="awbTipGrid">
                    {seriesModels.map((m, idx) => {
                      const val = hoveredPeriod.rawVals[idx]
                      const pct = hoveredPeriod.pctVals[idx]
                      const color =
                        modelColorIndex.get(modelKey(m.agent, m.model)) ||
                        SERIES_COLORS[idx % SERIES_COLORS.length]
                      return (
                        <div className="awbTipRowContents" key={modelKey(m.agent, m.model)}>
                          <span>
                            <i style={{ background: color }} />
                            {m.model}
                          </span>
                          <b className="tnum">
                            {seriesMode === 'share_pct'
                              ? `${pct.toFixed(1)}%`
                              : fmtCompact(val)}
                          </b>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}

              <div className="awbLegendRow">
                {seriesModels.map((m, idx) => {
                  const color =
                    modelColorIndex.get(modelKey(m.agent, m.model)) ||
                    SERIES_COLORS[idx % SERIES_COLORS.length]
                  return (
                    <button
                      key={modelKey(m.agent, m.model)}
                      type="button"
                      className="awbLegendBtn"
                      onClick={() => onSelectModel(m)}
                    >
                      <i style={{ background: color }} />
                      <span>{modelLabel(m.agent, m.model)}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </article>

        <article className="awbCard">
          <div className="awbCardHead">
            <div>
              <h3>24 小时节律分布</h3>
              <p>
                香港时间逐小时分布
                {peakHour && peakHour[hourMetric] > 0 && (
                  <span className="awbPeakBadge tnum">
                    {' '}
                    · 峰值 {String(peakHour.hour).padStart(2, '0')}:00（
                    {hourMetric === 'requests'
                      ? `${fmt(peakHour.requests)} 次`
                      : fmtCompact(peakHour[hourMetric])}
                    ）
                  </span>
                )}
              </p>
            </div>
            <select
              className="awbSelectSmall"
              aria-label="小时分布指标"
              value={hourMetric}
              onChange={e => setHourMetric(e.target.value as HourMetric)}
            >
              <option value="total_tokens">总 Token</option>
              <option value="requests">调用次数</option>
              <option value="output_tokens">输出 Token</option>
              <option value="cached_input_tokens">缓存读取</option>
            </select>
          </div>

          {totalHourVal <= 0 ? (
            <div className="awbEmptyChart">
              当前记录无法确定逐小时分布，不代表没有使用
            </div>
          ) : (
            <div className="awbHourChartWrap" onPointerLeave={() => setHourHover(null)}>
              <div className="awbHourBars" role="img" aria-label="24小时分布柱状图">
                {hourBuckets.map(b => {
                  const val = b[hourMetric]
                  const heightPct = val > 0 ? Math.max(4, (val / maxHourVal) * 100) : 2
                  const isPeak = peakHour && b.hour === peakHour.hour && val > 0
                  const isHov = hourHover === b.hour
                  return (
                    <div
                      key={b.hour}
                      className={`awbHourCol${isHov ? ' is-hover' : ''}${isPeak ? ' is-peak' : ''}`}
                      onPointerEnter={() => setHourHover(b.hour)}
                    >
                      <div className="awbHourBarTrack">
                        <span style={{ height: `${heightPct}%` }} />
                      </div>
                      <small className="tnum">
                        {b.hour % 4 === 0 ? String(b.hour).padStart(2, '0') : ''}
                      </small>
                    </div>
                  )
                })}
              </div>

              {hourHover !== null && (
                <div className="awbHourDetailBar tnum">
                  <strong>
                    {String(hourHover).padStart(2, '0')}:00–
                    {String(hourHover).padStart(2, '0')}:59
                  </strong>
                  <span>总 Token {fmtCompact(hourBuckets[hourHover].total_tokens)}</span>
                  <span>调用 {fmt(hourBuckets[hourHover].requests)}</span>
                  <span>输出 {fmtCompact(hourBuckets[hourHover].output_tokens)}</span>
                  <span>缓存读 {fmtCompact(hourBuckets[hourHover].cached_input_tokens)}</span>
                </div>
              )}
              <p className="awbFinePrint">
                含完整落在同一小时内的 Hermes 原生汇总；跨小时不摊分。
              </p>
            </div>
          )}
        </article>
      </div>

      {/* Row 3: Input vs Output Scatter Plot (Linear / Log) */}
      <article className="awbCard">
        <div className="awbCardHead">
          <div>
            <h3>单次请求特征分布（输入 vs 输出 Token）</h3>
            <p>
              共 {fmt(data.point_count)} 次逐请求记录（均匀抽样至多 400 点，不含 Hermes
              汇总与计数器差分）；对数轴可清晰展开长上下文离群点
            </p>
          </div>
          <div className="awbSegmented" role="group" aria-label="散点图坐标轴刻度">
            <button
              type="button"
              className={scatterScale === 'log' ? 'is-active' : ''}
              aria-pressed={scatterScale === 'log'}
              onClick={() => setScatterScale('log')}
            >
              对数轴 (Log)
            </button>
            <button
              type="button"
              className={scatterScale === 'linear' ? 'is-active' : ''}
              aria-pressed={scatterScale === 'linear'}
              onClick={() => setScatterScale('linear')}
            >
              线性轴 (Linear)
            </button>
          </div>
        </div>

        {points.length === 0 ? (
          <div className="awbEmptyChart">此筛选范围暂无逐次请求级散点数据</div>
        ) : (
          <div className="awbChartStage" onPointerLeave={() => setScatterHover(null)}>
            <svg
              className="awbSvgChart"
              viewBox={`0 0 ${SW} ${SH}`}
              role="img"
              aria-label="单次请求输入与输出 Token 散点图"
            >
              {scatterYTicks.map((t, idx) => (
                <g key={`sy-${idx}`}>
                  <line
                    x1={sPadL}
                    y1={t.pos}
                    x2={SW - sPadR}
                    y2={t.pos}
                    stroke={idx === 0 ? 'var(--chart-axis)' : 'var(--chart-grid)'}
                    strokeDasharray={idx === 0 ? undefined : '3 3'}
                  />
                  <text x={sPadL - 8} y={t.pos + 4} textAnchor="end" className="awbAxisText">
                    {fmtCompact(t.val)}
                  </text>
                </g>
              ))}
              {scatterXTicks.map((t, idx) => (
                <g key={`sx-${idx}`}>
                  <line
                    x1={t.pos}
                    y1={sPadT}
                    x2={t.pos}
                    y2={sPadT + sPlotH}
                    stroke={idx === 0 ? 'var(--chart-axis)' : 'var(--chart-grid-faint)'}
                  />
                  <text x={t.pos} y={SH - 12} textAnchor="middle" className="awbAxisText">
                    {fmtCompact(t.val)}
                  </text>
                </g>
              ))}

              <text x={SW - sPadR} y={SH - 2} textAnchor="end" className="awbAxisCaption">
                输入 Token →
              </text>
              <text x={sPadL + 4} y={sPadT + 10} textAnchor="start" className="awbAxisCaption">
                ↑ 输出 Token
              </text>

              {points.map((pt, idx) => {
                const cx = sx(pt.input_tokens)
                const cy = sy(pt.output_tokens)
                const color =
                  modelColorIndex.get(modelKey(pt.agent, pt.model)) ||
                  getAgentMeta(pt.agent).color
                const isHov = scatterHover?.point === pt
                return (
                  <circle
                    key={idx}
                    cx={cx}
                    cy={cy}
                    r={isHov ? 6 : 3.6}
                    fill={color}
                    fillOpacity={isHov ? 1 : 0.72}
                    stroke={isHov ? 'var(--ink-primary)' : 'var(--bg-surface)'}
                    strokeWidth={isHov ? 1.8 : 0.9}
                    style={{ cursor: 'pointer' }}
                    onPointerEnter={() =>
                      setScatterHover({
                        point: pt,
                        xPct: (cx / SW) * 100,
                        yPct: (cy / SH) * 100,
                      })
                    }
                  />
                )
              })}
            </svg>

            {scatterHover && (
              <div
                className="awbChartTooltip"
                style={{
                  left: `${Math.min(72, Math.max(4, scatterHover.xPct))}%`,
                }}
              >
                <div className="awbTipTitle">
                  <strong>{modelLabel(scatterHover.point.agent, scatterHover.point.model)}</strong>
                  <span className="tnum">{formatTimeShort(scatterHover.point.at)}</span>
                </div>
                <div className="awbTipGrid tnum">
                  <span>总输入</span>
                  <b>{fmt(scatterHover.point.input_tokens)}</b>
                  <span>其中缓存读</span>
                  <b>{fmt(scatterHover.point.cached_input_tokens)}</b>
                  <span>输出</span>
                  <b>{fmt(scatterHover.point.output_tokens)}</b>
                  <span>总处理</span>
                  <b>{fmt(scatterHover.point.total_tokens)}</b>
                </div>
              </div>
            )}
          </div>
        )}
      </article>

      {/* Row 4: Sortable Analytical Model Table */}
      <article className="awbCard">
        <div className="awbCardHead">
          <div>
            <h3>全量模型分析明细表</h3>
            <p>点击列头排序，点击模型行即可聚焦筛选整个仪表盘；单次均耗在调用计数不完整时诚实显示为 —</p>
          </div>
          <div className="awbExportGroup" role="group" aria-label="导出模型明细报表">
            <button
              type="button"
              className="awbBtnSecondary awbBtnSm"
              disabled={sortedModels.length === 0}
              onClick={() => {
                const { headers, rows } = buildModelReportCsv(sortedModels, totalTokens)
                downloadCsv('awb-models-report.csv', headers, rows)
              }}
            >
              导出 CSV
            </button>
            <button
              type="button"
              className="awbBtnSecondary awbBtnSm"
              disabled={sortedModels.length === 0}
              onClick={() => {
                const md = buildModelReportMarkdown(data, sortedModels, totalTokens)
                void copyMarkdown(md).then(ok => {
                  if (ok) {
                    setCopiedTable(true)
                    window.setTimeout(() => setCopiedTable(false), 1800)
                  }
                })
              }}
            >
              {copiedTable ? '✓ 已复制 Markdown' : '复制 Markdown 报表'}
            </button>
            <button
              type="button"
              className="awbBtnSecondary awbBtnSm"
              disabled={sortedModels.length === 0}
              onClick={() => {
                const md = buildModelReportMarkdown(data, sortedModels, totalTokens)
                downloadMarkdown('awb-models-report.md', md)
              }}
            >
              导出 MD
            </button>
          </div>
        </div>
        <div className="awbTableWrap">
          <table className="awbTable">
            <thead>
              <tr>
                <th>平台</th>
                <th>模型</th>
                <th className="num">
                  <button type="button" className="awbSortBtn" onClick={() => toggleSort('total_tokens')}>
                    处理总量{sortIndicator('total_tokens')}
                  </button>
                </th>
                <th className="num">
                  <button type="button" className="awbSortBtn" onClick={() => toggleSort('share')}>
                    占比{sortIndicator('share')}
                  </button>
                </th>
                <th className="num">
                  <button type="button" className="awbSortBtn" onClick={() => toggleSort('requests')}>
                    调用数{sortIndicator('requests')}
                  </button>
                </th>
                <th className="num">
                  <button type="button" className="awbSortBtn" onClick={() => toggleSort('avg')}>
                    单次均耗{sortIndicator('avg')}
                  </button>
                </th>
                <th className="num">
                  <button type="button" className="awbSortBtn" onClick={() => toggleSort('fresh_input_tokens')}>
                    新输入{sortIndicator('fresh_input_tokens')}
                  </button>
                </th>
                <th className="num">
                  <button type="button" className="awbSortBtn" onClick={() => toggleSort('cache_hit_rate')}>
                    缓存命中率{sortIndicator('cache_hit_rate')}
                  </button>
                </th>
                <th className="num">
                  <button type="button" className="awbSortBtn" onClick={() => toggleSort('output_tokens')}>
                    输出{sortIndicator('output_tokens')}
                  </button>
                </th>
                <th className="num">
                  <button type="button" className="awbSortBtn" onClick={() => toggleSort('out_in_ratio')}>
                    输出/输入比{sortIndicator('out_in_ratio')}
                  </button>
                </th>
                <th className="num">
                  <button type="button" className="awbSortBtn" onClick={() => toggleSort('estimated_spend_usd')}>
                    估算花费{sortIndicator('estimated_spend_usd')}
                  </button>
                </th>
                <th className="num">
                  <button type="button" className="awbSortBtn" onClick={() => toggleSort('cache_savings_usd')}>
                    缓存节省{sortIndicator('cache_savings_usd')}
                  </button>
                </th>
              </tr>
            </thead>
            <tbody>
              {sortedModels.map(row => {
                const meta = getAgentMeta(row.agent)
                const share = totalTokens > 0 ? row.total_tokens / totalTokens : 0
                const outIn =
                  row.input_tokens > 0 ? row.output_tokens / row.input_tokens : null
                const isSelected = activeModel === row.model
                const isPriced = Boolean(row.cost?.priced)
                return (
                  <tr
                    key={modelKey(row.agent, row.model)}
                    className={`awbClickableRow${isSelected ? ' is-selected' : ''}`}
                    onClick={() => onSelectModel(row)}
                  >
                    <td>
                      <span
                        className="awbAgentChip"
                        style={{ background: meta.soft, color: meta.ink }}
                      >
                        <i style={{ background: meta.color }} />
                        {meta.label}
                      </span>
                    </td>
                    <td className="mono awbModelNameCell">{row.model}</td>
                    <td className="num tnum">
                      <strong>{fmt(row.total_tokens)}</strong>
                    </td>
                    <td className="num tnum">{fmtPercent(share)}</td>
                    <td className="num tnum">{requestCountLabel(row)}</td>
                    <td
                      className="num tnum"
                      title={
                        (row.request_count_unknown_rows || 0) > 0
                          ? '存在未知调用数的记录，不计算单次均值'
                          : undefined
                      }
                    >
                      {avgTokensPerCall(
                        row.total_tokens,
                        row.requests,
                        row.request_count_unknown_rows || 0,
                      )}
                    </td>
                    <td className="num tnum">{fmt(row.fresh_input_tokens)}</td>
                    <td className="num tnum">
                      <div className="awbInlineRateCell">
                        <div className="awbTinyBar">
                          <span
                            style={{
                              width: `${Math.min(100, (row.cache_hit_rate || 0) * 100)}%`,
                            }}
                          />
                        </div>
                        <span>{fmtCacheRate(row.cache_hit_rate)}</span>
                      </div>
                    </td>
                    <td className="num tnum">{fmt(row.output_tokens)}</td>
                    <td className="num tnum">
                      {outIn === null ? '—' : `${(outIn * 100).toFixed(1)}%`}
                    </td>
                    <td
                      className="num tnum"
                      title={
                        isPriced
                          ? row.cost?.tier
                            ? `公开 API 定价档位：${row.cost.tier}`
                            : '按公开 API 费率参考估算'
                          : '该模型未登记单价，不计入估算'
                      }
                    >
                      {isPriced && row.cost?.estimated_spend_usd != null ? (
                        <strong>{fmtUsd(row.cost.estimated_spend_usd)}</strong>
                      ) : (
                        <span className="awbMutedText">未定价</span>
                      )}
                    </td>
                    <td className="num tnum">
                      {isPriced && row.cost?.cache_savings_usd != null ? (
                        <span className="awbOkNum">
                          {fmtUsd(row.cost.cache_savings_usd, '—')}
                        </span>
                      ) : (
                        <span className="awbMutedText">—</span>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <p className="awbFinePrint" style={{ marginTop: '12px' }}>
          {data.note} 缓存命中率是 Token 占比而非请求成功率；缺失缓存字段不补算，未登记单价的模型诚实标为“未定价”。
        </p>
      </article>
    </div>
  )
}
