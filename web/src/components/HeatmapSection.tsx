import { useEffect, useMemo, useState } from 'react'
import {
  currentHourHK,
  fmt,
  fmtCompact,
  fmtPercent,
  formatDateTime,
  formatDuration,
  formatDurationCompact,
  heatLevel,
  heatThresholds,
  movePeriod,
  periodLabel,
  requestCountLabel,
  today,
} from '../api'
import {
  getAgentMeta,
  orderedAgents,
  type Activity,
  type Freshness,
  type HeatView,
  type TimeCell,
  type Trend,
  type Usage,
} from '../types'

interface HeatmapSectionProps {
  usage: Usage | null
  activity: Activity | null
  freshness: Freshness | null
  start: string
  end: string
  heatView: HeatView
  heatMetric: 'token' | 'time'
  runtimeExpanded: boolean
  loading: boolean
  activityLoading: boolean
  activityError: string
  onHeatMetricChange: (metric: 'token' | 'time') => void
  onToggleRuntimeExpanded: () => void
  onSelectHeatView: (view: Exclude<HeatView, 'custom'>, anchor?: string) => void
  onDrillDownGlobal: (day: string, grain: 'day' | 'hour' | 'month') => void
  onInspectDaySessions: (day: string) => void
}

interface HoverState {
  row: Trend | TimeCell
  x: number
  y: number
  below: boolean
  note: string
}

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日']

export function HeatmapSection({
  usage,
  activity,
  freshness,
  start,
  end,
  heatView,
  heatMetric,
  runtimeExpanded,
  loading,
  activityLoading,
  activityError,
  onHeatMetricChange,
  onToggleRuntimeExpanded,
  onSelectHeatView,
  onDrillDownGlobal,
  onInspectDaySessions,
}: HeatmapSectionProps) {
  const [hover, setHover] = useState<HoverState | null>(null)
  const [focusIdx, setFocusIdx] = useState(0)
  const [selectedRow, setSelectedRow] = useState<Trend | TimeCell | null>(null)

  useEffect(() => {
    if (!hover) return
    const dismiss = () => setHover(null)
    window.addEventListener('scroll', dismiss, { passive: true, capture: true })
    return () => window.removeEventListener('scroll', dismiss, { capture: true })
  }, [hover])

  const heatRows = heatMetric === 'token' ? usage?.heatmap : activity?.heatmap
  const heatGrain =
    heatMetric === 'token' ? usage?.heatmap_granularity : activity?.heatmap_granularity

  const todayStr = today()
  const currHour = currentHourHK()

  const values = useMemo(
    () =>
      (heatRows || []).map(row =>
        heatMetric === 'token' ? (row as Trend).total_tokens : (row as TimeCell).wall_ms,
      ),
    [heatRows, heatMetric],
  )

  const thresholds = useMemo(() => heatThresholds(values), [values])

  const focusableIndices = useMemo(() => {
    if (!heatRows) return []
    const res: number[] = []
    heatRows.forEach((row, index) => {
      const day = row.period.slice(0, 10)
      const isFuture =
        day > todayStr ||
        (heatGrain === 'hour' && day === todayStr && Number(row.period.slice(-2)) > currHour)
      const isOutside = heatGrain !== 'month' && (day < start || day > end)
      const val =
        heatMetric === 'token' ? (row as Trend).total_tokens : (row as TimeCell).wall_ms
      if (!isFuture && !isOutside && val > 0) {
        res.push(index)
      }
    })
    return res
  }, [heatRows, heatGrain, heatMetric, start, end, todayStr, currHour])

  const activeCells = focusableIndices.length
  const currentFocus = focusableIndices.includes(focusIdx) ? focusIdx : focusableIndices[0]

  const layout: 'year' | 'month' | 'week' | 'day' | 'months' =
    heatView === 'custom'
      ? heatGrain === 'month'
        ? 'months'
        : (heatRows?.length || 0) > 31
          ? 'year'
          : 'month'
      : heatView

  const firstDay = heatRows?.[0]?.period?.slice(0, 10) || start
  const startWeekdayOffset =
    layout === 'year' || layout === 'month'
      ? (new Date(`${firstDay}T12:00:00Z`).getUTCDay() + 6) % 7
      : 0
  const totalWeeks = Math.ceil((startWeekdayOffset + (heatRows?.length || 0)) / 7)

  const monthMarkers = useMemo(() => {
    if (layout !== 'year' || !heatRows?.length) return []
    const seen = new Set<string>()
    const markers: { label: string; col: number }[] = []
    heatRows.forEach((row, idx) => {
      const ym = row.period.slice(0, 7)
      if (!seen.has(ym)) {
        seen.add(ym)
        const col = Math.floor((startWeekdayOffset + idx) / 7) + 1
        markers.push({ label: `${Number(ym.slice(5, 7))}月`, col })
      }
    })
    return markers
  }, [layout, heatRows, startWeekdayOffset])

  const formatThreshold = (v: number) =>
    heatMetric === 'token' ? fmtCompact(v) : formatDurationCompact(v)

  const legendStops = [
    { level: 0, label: '0' },
    { level: 1, label: thresholds[0] > 0 ? `≤${formatThreshold(thresholds[0])}` : 'L1' },
    { level: 2, label: thresholds[1] > 0 ? formatThreshold(thresholds[1]) : 'L2' },
    { level: 3, label: thresholds[2] > 0 ? formatThreshold(thresholds[2]) : 'L3' },
    { level: 4, label: thresholds[3] > 0 ? formatThreshold(thresholds[3]) : 'L4' },
    { level: 5, label: thresholds[3] > 0 ? `${formatThreshold(thresholds[3])}+` : 'L5' },
  ]

  const isHeatLoading = heatMetric === 'token' ? loading : activityLoading
  const showRuntimePanel = runtimeExpanded || heatMetric === 'time'

  // Runtime Efficiency derived metrics
  const byAgent = activity?.by_agent || {}
  const runtimeAgentList = useMemo(() => orderedAgents(Object.keys(byAgent)), [byAgent])
  const runtimeSummary = activity?.summary
  const parallelism =
    runtimeSummary && runtimeSummary.wall_ms > 0
      ? runtimeSummary.agent_ms / runtimeSummary.wall_ms
      : null
  const verifiedRatio =
    runtimeSummary && runtimeSummary.agent_ms > 0
      ? runtimeSummary.verified_ms / runtimeSummary.agent_ms
      : null
  const maxAgentMs = useMemo(
    () => Math.max(1, ...runtimeAgentList.map(id => byAgent[id]?.agent_ms || 0)),
    [runtimeAgentList, byAgent],
  )

  function showTooltip(el: HTMLElement, row: Trend | TimeCell, note: string, clientX: number) {
    const rect = el.getBoundingClientRect()
    const clampedX = Math.max(170, Math.min(window.innerWidth - 170, clientX))
    const below = rect.top < 140
    setHover({
      row,
      x: clampedX,
      y: below ? rect.bottom + 10 : rect.top - 10,
      below,
      note,
    })
  }

  function handleStep(delta: number) {
    if (heatView === 'custom') return
    setSelectedRow(null)
    setHover(null)
    onSelectHeatView(heatView, movePeriod(heatView, start, delta))
  }

  return (
    <section className="awbCard awbHeatCard" aria-label="活跃热图与运行时长分析">
      <div className="awbCardHead">
        <div>
          <h3>活跃热图与运行效率</h3>
          <p>
            {heatMetric === 'token'
              ? '按 Token 密度着色；仅计入可确定归属该时间格的用量，点击任意格子查看详情且不破坏全局范围'
              : '按并行去重后的墙钟时长（Wall Time）着色；同步呈现累计执行、并发加速比与核验覆盖率'}
          </p>
        </div>
        <div className="awbHeatHeaderControls">
          <div className="awbSegmented" role="group" aria-label="热力图指标">
            <button
              type="button"
              className={heatMetric === 'token' ? 'is-active' : ''}
              aria-pressed={heatMetric === 'token'}
              onClick={() => {
                onHeatMetricChange('token')
                setHover(null)
                setSelectedRow(null)
              }}
            >
              Token 密度
            </button>
            <button
              type="button"
              className={heatMetric === 'time' ? 'is-active' : ''}
              aria-pressed={heatMetric === 'time'}
              onClick={() => {
                onHeatMetricChange('time')
                setHover(null)
                setSelectedRow(null)
              }}
            >
              运行时长
            </button>
          </div>

          <div className="awbSegmented" role="group" aria-label="热力图时间粒度">
            {(
              [
                ['year', '按年'],
                ['month', '按月'],
                ['week', '按周'],
                ['day', '按日'],
              ] as const
            ).map(([view, label]) => (
              <button
                key={view}
                type="button"
                className={heatView === view ? 'is-active' : ''}
                aria-pressed={heatView === view}
                onClick={() => {
                  setSelectedRow(null)
                  setHover(null)
                  onSelectHeatView(view)
                }}
              >
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            className={`awbBtnSecondary awbRuntimeToggleBtn${showRuntimePanel ? ' is-open' : ''}`}
            aria-expanded={showRuntimePanel}
            onClick={onToggleRuntimeExpanded}
            title="按需展开或收起运行时长与并行效率详情"
          >
            <span>{showRuntimePanel ? '收起运行时长详情' : '展开运行时长详情'}</span>
            {runtimeSummary && !showRuntimePanel && (
              <em className="awbToggleStat tnum">{formatDurationCompact(runtimeSummary.wall_ms)}</em>
            )}
          </button>
        </div>
      </div>

      <div className="awbHeatPeriodBar">
        <div className="awbPeriodNav">
          <button
            type="button"
            className="awbBtnIcon"
            disabled={heatView === 'custom'}
            onClick={() => handleStep(-1)}
            aria-label="上一时段"
          >
            ‹
          </button>
          <strong className="tnum">{periodLabel(heatView, start, end)}</strong>
          <button
            type="button"
            className="awbBtnIcon"
            disabled={heatView === 'custom'}
            onClick={() => handleStep(1)}
            aria-label="下一时段"
          >
            ›
          </button>
          <button
            type="button"
            className="awbBtnGhost"
            onClick={() => {
              setSelectedRow(null)
              onSelectHeatView(heatView === 'custom' ? 'year' : heatView, todayStr)
            }}
          >
            回到当前
          </button>
        </div>
        <div className="awbHeatPeriodRight">
          {isHeatLoading && (
            <span className="awbInlineSyncBadge" role="status">
              {heatRows ? '更新中…' : '读取热力数据…'}
            </span>
          )}
          {heatRows && (
            <span className="awbMutedText tnum">
              {heatGrain === 'hour' ? '每格 1 小时' : heatGrain === 'month' ? '每格 1 月' : '每格 1 天'} ·{' '}
              <strong>{fmt(activeCells)}</strong> / {fmt(heatRows.length)} 格有记录
            </span>
          )}
        </div>
      </div>

      {!heatRows && isHeatLoading && (
        <div className="awbEmptyChart" role="status">
          正在读取所选时段的{heatMetric === 'token' ? 'Token 密度' : '运行时长'}热力数据…
        </div>
      )}

      {heatRows && (
        <div className={`awbHeatStage${isHeatLoading ? ' is-revalidating' : ''}`}>
          {layout === 'year' && (
            <div className="awbHeatYearWrap">
              <div className="awbHeatWeekAxis" aria-hidden="true">
                <span className="awbHeatCorner" />
                {WEEKDAYS.map(w => (
                  <span key={w}>{w}</span>
                ))}
              </div>
              <div className="awbHeatYearScroll">
                <div
                  className="awbHeatMonthLabels"
                  style={{ gridTemplateColumns: `repeat(${totalWeeks}, 15px)` }}
                  aria-hidden="true"
                >
                  {monthMarkers.map(m => (
                    <span key={`${m.label}-${m.col}`} style={{ gridColumnStart: m.col }}>
                      {m.label}
                    </span>
                  ))}
                </div>
                <div
                  className="awbHeatGridYear"
                  style={{ gridTemplateColumns: `repeat(${totalWeeks}, 15px)` }}
                  role="group"
                  aria-label={`${periodLabel(heatView, start, end)}热力图；方向键浏览有记录的格子`}
                >
                  {Array.from({ length: startWeekdayOffset }, (_, i) => (
                    <span key={`sp-${i}`} className="awbHeatSpacer" aria-hidden="true" />
                  ))}
                  {heatRows.map((row, index) => {
                    const day = row.period.slice(0, 10)
                    const isFuture = day > todayStr
                    const isOutside = day < start || day > end
                    const val =
                      heatMetric === 'token'
                        ? (row as Trend).total_tokens
                        : (row as TimeCell).wall_ms
                    const level = heatLevel(val, thresholds)
                    const isSelected = selectedRow?.period === row.period
                    const note = isFuture ? '尚未发生' : isOutside ? '不在所选范围' : ''

                    if (isFuture || isOutside || val <= 0) {
                      return (
                        <div
                          key={row.period}
                          className={`awbHeatCell lvl-${level}${isFuture ? ' is-future' : ''}${isOutside ? ' is-outside' : ''}`}
                          onPointerEnter={e => showTooltip(e.currentTarget, row, note, e.clientX)}
                          onPointerLeave={() => setHover(null)}
                          aria-hidden="true"
                        />
                      )
                    }
                    return (
                      <button
                        key={row.period}
                        type="button"
                        data-heat-idx={index}
                        tabIndex={currentFocus === index ? 0 : -1}
                        className={`awbHeatCell lvl-${level}${isSelected ? ' is-selected' : ''}`}
                        aria-label={`${row.period}，${heatMetric === 'token' ? `${fmt((row as Trend).total_tokens)} Token` : formatDuration((row as TimeCell).wall_ms)}`}
                        onPointerEnter={e => showTooltip(e.currentTarget, row, '', e.clientX)}
                        onPointerMove={e => showTooltip(e.currentTarget, row, '', e.clientX)}
                        onPointerLeave={() => setHover(null)}
                        onFocus={e => {
                          setFocusIdx(index)
                          const r = e.currentTarget.getBoundingClientRect()
                          showTooltip(e.currentTarget, row, '', r.left + r.width / 2)
                        }}
                        onBlur={() => setHover(null)}
                        onKeyDown={e => {
                          const delta =
                            e.key === 'ArrowLeft' || e.key === 'ArrowUp'
                              ? -1
                              : e.key === 'ArrowRight' || e.key === 'ArrowDown'
                                ? 1
                                : 0
                          if (!delta) return
                          e.preventDefault()
                          const pos = focusableIndices.indexOf(index)
                          const next =
                            focusableIndices[
                              Math.max(0, Math.min(focusableIndices.length - 1, pos + delta))
                            ]
                          setFocusIdx(next)
                          e.currentTarget.parentElement
                            ?.querySelector<HTMLButtonElement>(`[data-heat-idx="${next}"]`)
                            ?.focus()
                        }}
                        onClick={() => setSelectedRow(row)}
                      />
                    )
                  })}
                </div>
              </div>
            </div>
          )}

          {layout === 'month' && (
            <div className="awbHeatMonthWrap">
              <div className="awbHeatMonthWeekHead" aria-hidden="true">
                {WEEKDAYS.map(w => (
                  <span key={w}>周{w}</span>
                ))}
              </div>
              <div className="awbHeatGridMonth">
                {Array.from({ length: startWeekdayOffset }, (_, i) => (
                  <span key={`msp-${i}`} className="awbHeatSpacer" aria-hidden="true" />
                ))}
                {heatRows.map((row, index) => {
                  const day = row.period.slice(0, 10)
                  const isFuture = day > todayStr
                  const isOutside = day < start || day > end
                  const val =
                    heatMetric === 'token'
                      ? (row as Trend).total_tokens
                      : (row as TimeCell).wall_ms
                  const level = heatLevel(val, thresholds)
                  const isSelected = selectedRow?.period === row.period
                  const note = isFuture ? '尚未发生' : isOutside ? '不在所选范围' : ''
                  const cellContent = (
                    <>
                      <span className="awbCellDay tnum">{Number(day.slice(-2))}</span>
                      <b className="awbCellVal tnum">
                        {val > 0
                          ? heatMetric === 'token'
                            ? fmtCompact(val)
                            : formatDurationCompact(val)
                          : ''}
                      </b>
                    </>
                  )
                  if (isFuture || isOutside || val <= 0) {
                    return (
                      <div
                        key={row.period}
                        className={`awbHeatTile lvl-${level}${isFuture ? ' is-future' : ''}${isOutside ? ' is-outside' : ''}`}
                        onPointerEnter={e => showTooltip(e.currentTarget, row, note, e.clientX)}
                        onPointerLeave={() => setHover(null)}
                      >
                        {cellContent}
                      </div>
                    )
                  }
                  return (
                    <button
                      key={row.period}
                      type="button"
                      data-heat-idx={index}
                      className={`awbHeatTile lvl-${level}${isSelected ? ' is-selected' : ''}`}
                      onPointerEnter={e => showTooltip(e.currentTarget, row, '', e.clientX)}
                      onPointerMove={e => showTooltip(e.currentTarget, row, '', e.clientX)}
                      onPointerLeave={() => setHover(null)}
                      onClick={() => setSelectedRow(row)}
                    >
                      {cellContent}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {layout === 'week' && (
            <div className="awbHeatGridWeek">
              {heatRows.map(row => {
                const day = row.period.slice(0, 10)
                const isFuture = day > todayStr
                const val =
                  heatMetric === 'token'
                    ? (row as Trend).total_tokens
                    : (row as TimeCell).wall_ms
                const level = heatLevel(val, thresholds)
                const isSelected = selectedRow?.period === row.period
                const weekdayName = new Date(`${day}T12:00:00Z`).toLocaleDateString('zh-CN', {
                  weekday: 'short',
                  timeZone: 'UTC',
                })
                return (
                  <button
                    key={row.period}
                    type="button"
                    disabled={isFuture || val <= 0}
                    className={`awbHeatWeekTile lvl-${level}${isFuture ? ' is-future' : ''}${isSelected ? ' is-selected' : ''}`}
                    onPointerEnter={e =>
                      showTooltip(e.currentTarget, row, isFuture ? '尚未发生' : '', e.clientX)
                    }
                    onPointerLeave={() => setHover(null)}
                    onClick={() => setSelectedRow(row)}
                  >
                    <small>{weekdayName}</small>
                    <span className="tnum">{day.slice(5)}</span>
                    <strong className="tnum">
                      {val > 0
                        ? heatMetric === 'token'
                          ? fmtCompact(val)
                          : formatDurationCompact(val)
                        : '—'}
                    </strong>
                  </button>
                )
              })}
            </div>
          )}

          {layout === 'day' && (
            <div className="awbHeatGridDay">
              {heatRows.map(row => {
                const day = row.period.slice(0, 10)
                const hr = Number(row.period.slice(-2))
                const isFuture = day > todayStr || (day === todayStr && hr > currHour)
                const val =
                  heatMetric === 'token'
                    ? (row as Trend).total_tokens
                    : (row as TimeCell).wall_ms
                const level = heatLevel(val, thresholds)
                const isSelected = selectedRow?.period === row.period
                return (
                  <button
                    key={row.period}
                    type="button"
                    disabled={isFuture || val <= 0}
                    className={`awbHeatHourTile lvl-${level}${isFuture ? ' is-future' : ''}${isSelected ? ' is-selected' : ''}`}
                    onPointerEnter={e =>
                      showTooltip(e.currentTarget, row, isFuture ? '尚未发生' : '', e.clientX)
                    }
                    onPointerLeave={() => setHover(null)}
                    onClick={() => setSelectedRow(row)}
                  >
                    <span className="tnum">{String(hr).padStart(2, '0')}:00</span>
                    <b className="tnum">
                      {val > 0
                        ? heatMetric === 'token'
                          ? fmtCompact(val)
                          : formatDurationCompact(val)
                        : '—'}
                    </b>
                  </button>
                )
              })}
            </div>
          )}

          {layout === 'months' && (
            <div className="awbHeatGridMonths">
              {heatRows.map(row => {
                const ym = row.period.slice(0, 7)
                const val =
                  heatMetric === 'token'
                    ? (row as Trend).total_tokens
                    : (row as TimeCell).wall_ms
                const level = heatLevel(val, thresholds)
                const isSelected = selectedRow?.period === row.period
                return (
                  <button
                    key={row.period}
                    type="button"
                    disabled={val <= 0}
                    className={`awbHeatMonthCard lvl-${level}${isSelected ? ' is-selected' : ''}`}
                    onPointerEnter={e => showTooltip(e.currentTarget, row, '', e.clientX)}
                    onPointerLeave={() => setHover(null)}
                    onClick={() => setSelectedRow(row)}
                  >
                    <span className="tnum">{ym}</span>
                    <strong className="tnum">
                      {val > 0
                        ? heatMetric === 'token'
                          ? fmtCompact(val)
                          : formatDurationCompact(val)
                        : '—'}
                    </strong>
                  </button>
                )
              })}
            </div>
          )}

          {/* Numeric Quantile Legend */}
          <div className="awbHeatFooter">
            <span className="awbMutedText">
              空格仅表示暂无已归档记录，不代表未使用；斜纹代表未来时段
            </span>
            <div className="awbQuantileLegend tnum" aria-label="热力图分位数图例">
              <span className="awbLegendCap">分位刻度</span>
              {legendStops.map(stop => (
                <span key={stop.level} className="awbLegendStop">
                  <i className={`lvl-${stop.level}`} />
                  <small>{stop.label}</small>
                </span>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Non-destructive Selected Cell Inspection Bar */}
      {selectedRow && (
        <div className="awbInspectBar" role="region" aria-label="选中时段详情">
          <div className="awbInspectSummary">
            <strong className="tnum">
              {selectedRow.period}
              {heatGrain === 'hour' ? ':00' : ''}
            </strong>
            {heatMetric === 'token' ? (
              <span className="tnum">
                处理 <b>{fmt((selectedRow as Trend).total_tokens)}</b> Token · 新输入{' '}
                {fmt((selectedRow as Trend).fresh_input_tokens)} · 缓存读{' '}
                {fmt((selectedRow as Trend).cached_input_tokens)} · 输出{' '}
                {fmt((selectedRow as Trend).output_tokens)} · 调用{' '}
                {requestCountLabel(selectedRow as Trend)}
              </span>
            ) : (
              <span className="tnum">
                墙钟去重 <b>{formatDuration((selectedRow as TimeCell).wall_ms)}</b> · Agent 累计{' '}
                {formatDuration((selectedRow as TimeCell).agent_ms)} · 已核验{' '}
                {formatDuration((selectedRow as TimeCell).verified_ms)} ·{' '}
                {fmt((selectedRow as TimeCell).runs)} 段
              </span>
            )}
          </div>
          <div className="awbInspectActions">
            <button
              type="button"
              className="awbBtnSecondary"
              onClick={() => onInspectDaySessions(selectedRow.period.slice(0, 10))}
            >
              查看该日会话
            </button>
            {heatGrain !== 'hour' && (
              <button
                type="button"
                className="awbBtnPrimary"
                onClick={() => {
                  onDrillDownGlobal(selectedRow.period.slice(0, 10), heatGrain || 'day')
                  setSelectedRow(null)
                }}
              >
                切换全局范围
              </button>
            )}
            <button
              type="button"
              className="awbIconBtn"
              onClick={() => setSelectedRow(null)}
              aria-label="关闭选中条"
            >
              ×
            </button>
          </div>
        </div>
      )}

      {heatMetric === 'token' && !!usage?.unattributed_tokens && (
        <div className="awbCallout is-warn" style={{ marginTop: '12px' }}>
          <span>
            有 <strong className="tnum">{fmt(usage.unattributed_tokens)}</strong> Token
            已计入总处理 Token，但因原生汇总跨越当前时间格或缺少精确边界，无法分配至单一热力格。
            {heatGrain === 'hour' ? ' 可切换至按周或按月视图查看已确认的每日分布。' : ''}
          </span>
        </div>
      )}

      {/* Integrated Runtime Efficiency Strip (lazy-loaded on demand) */}
      {showRuntimePanel && (
        <div className="awbRuntimeStrip" aria-label="运行时长与并行效率分析">
          <div className="awbRuntimeStripHead">
            <div>
              <h4>运行时长与并行效率（{start} 至 {end}）</h4>
              <p>累计执行时长叠加并发任务，墙钟去重时长合并重叠活跃区间</p>
            </div>
            {activityLoading && (
              <span className="awbInlineSyncBadge" role="status">
                {activity ? '正在同步最新时长…' : '正在读取运行时长…'}
              </span>
            )}
          </div>

          {activityError && (
            <div className="awbCallout is-err" role="alert">
              {activityError}
            </div>
          )}

          {!!activity?.source.unknown_turn_boundaries && (
            <div className="awbCallout is-warn" role="status">
              <span>
                有 <strong className="tnum">{fmt(activity.source.unknown_turn_boundaries)}</strong>{' '}
                条助手记录缺少可核验的轮次结束信息，本范围时长可能偏低，不能视为完整实测。
              </span>
            </div>
          )}

          {activityLoading && !activity ? (
            <div className="awbEmptyState">正在读取所选时段的会话运行时长与各平台并行效率…</div>
          ) : activity && runtimeSummary ? (
            <>
              <div className="awbRuntimeKpiStrip" aria-label="运行时长四项指标">
                <div className="awbRuntimeKpi">
                  <div className="awbKpiLabel">
                    <span>累计执行时长</span>
                  </div>
                  <strong className="tnum">{formatDuration(runtimeSummary.agent_ms)}</strong>
                  <small className="tnum">共 {fmt(runtimeSummary.runs)} 段任务／估算片段</small>
                </div>

                <div className="awbRuntimeKpi">
                  <div className="awbKpiLabel">
                    <span>墙钟去重时长</span>
                  </div>
                  <strong className="tnum">{formatDuration(runtimeSummary.wall_ms)}</strong>
                  <small>所选时段所有活跃区间并集</small>
                </div>

                <div className="awbRuntimeKpi">
                  <div className="awbKpiLabel">
                    <span>并行加速比</span>
                    {parallelism !== null && parallelism >= 1.2 && (
                      <span className="awbTag is-ok">多任务并行</span>
                    )}
                  </div>
                  <strong className="tnum">
                    {parallelism === null ? '—' : `${parallelism.toFixed(2)}×`}
                  </strong>
                  <small>累计时长 ÷ 墙钟去重时长</small>
                </div>

                <div className="awbRuntimeKpi">
                  <div className="awbKpiLabel">
                    <span>已核验时长 %</span>
                    {verifiedRatio !== null && (
                      <span className="awbTag is-info tnum">{fmtPercent(verifiedRatio)}</span>
                    )}
                  </div>
                  <strong className="tnum">{formatDuration(runtimeSummary.verified_ms)}</strong>
                  <div className="awbGaugeTrack" aria-hidden="true">
                    <div
                      className="awbGaugeFill"
                      style={{ width: `${Math.min(100, (verifiedRatio || 0) * 100)}%` }}
                    />
                  </div>
                </div>
              </div>

              {runtimeAgentList.length > 0 && (
                <div className="awbRuntimeGrid" aria-label="分平台运行时长对比">
                  {runtimeAgentList.map(id => {
                    const row = byAgent[id]
                    if (!row) return null
                    const meta = getAgentMeta(id)
                    const ratio = row.wall_ms > 0 ? row.agent_ms / row.wall_ms : null
                    const vPct = row.agent_ms > 0 ? row.verified_ms / row.agent_ms : 0
                    const hasEstimate = id !== 'codex' || row.agent_ms > row.verified_ms
                    const barWidth = (row.agent_ms / maxAgentMs) * 100
                    return (
                      <article
                        key={id}
                        className="awbRuntimeCard"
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
                          <span className={`awbTag ${hasEstimate ? 'is-warn' : 'is-ok'}`}>
                            {hasEstimate ? '含估算' : '全核验'}
                          </span>
                        </div>

                        <div className="awbRuntimeMain tnum">
                          <strong>{formatDuration(row.agent_ms)}</strong>
                          <span>墙钟 {formatDuration(row.wall_ms)}</span>
                        </div>

                        <div className="awbMiniBar">
                          <span style={{ width: `${barWidth}%`, background: meta.color }} />
                        </div>

                        <dl className="awbPlatformStats tnum">
                          <div>
                            <dt>任务段</dt>
                            <dd>{fmt(row.runs)}</dd>
                          </div>
                          <div>
                            <dt>并行度</dt>
                            <dd>{ratio === null ? '—' : `${ratio.toFixed(2)}×`}</dd>
                          </div>
                          <div>
                            <dt>已核验</dt>
                            <dd>{row.agent_ms > 0 ? fmtPercent(vPct) : '—'}</dd>
                          </div>
                        </dl>
                      </article>
                    )
                  })}
                </div>
              )}

              <div className="awbRuntimeMethodFoot">
                <p className="awbMethodText">{activity.note}</p>
                <p className="awbMethodText tnum">
                  {freshness ? (
                    <>
                      最近收录消息：{formatDateTime(freshness.latest_received_message_at)}。
                      {freshness.realtime_pending !== undefined
                        ? `本机实时待传 ${fmt(freshness.realtime_pending)} 条，历史素材待传 ${fmt(freshness.history_pending || 0)} 条，待连续确认 ${fmt(freshness.received_waiting_ack || 0)} 条。`
                        : '该来源的实时队列状态尚不可核验。'}
                      {freshness.status === 'catching_up'
                        ? ' 正在追齐，当前统计尚不完整。'
                        : freshness.status === 'local_source_current'
                          ? ' 本机实时通道已追齐。'
                          : ' 同步新鲜度未确认。'}
                    </>
                  ) : (
                    '同步状态暂不可核验，请勿把当前数字当作完整实时统计。'
                  )}
                </p>
              </div>
            </>
          ) : null}
        </div>
      )}

      {hover && (
        <div
          className={`awbFloatingHeatTip${hover.below ? ' is-below' : ''}`}
          style={{ left: hover.x, top: hover.y }}
          role="status"
        >
          <div className="awbTipTitle tnum">
            <strong>
              {hover.row.period}
              {heatGrain === 'hour' ? ':00' : ''}
            </strong>
          </div>
          {hover.note ? (
            <div className="awbTipNote">{hover.note}</div>
          ) : heatMetric === 'token' ? (
            <div className="tnum">
              <div className="awbTipBig">{fmt((hover.row as Trend).total_tokens)} Token</div>
              <div className="awbTipSub">
                输入 {fmt((hover.row as Trend).input_tokens)} · 缓存读{' '}
                {fmt((hover.row as Trend).cached_input_tokens)} · 输出{' '}
                {fmt((hover.row as Trend).output_tokens)}
              </div>
              <div className="awbTipSub">调用 {requestCountLabel(hover.row as Trend)}</div>
            </div>
          ) : (
            <div className="tnum">
              <div className="awbTipBig">
                墙钟 {formatDuration((hover.row as TimeCell).wall_ms)}
              </div>
              <div className="awbTipSub">
                Agent 累计 {formatDuration((hover.row as TimeCell).agent_ms)} · 已核验{' '}
                {formatDuration((hover.row as TimeCell).verified_ms)}
              </div>
              <div className="awbTipSub">{fmt((hover.row as TimeCell).runs)} 段任务片段</div>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
