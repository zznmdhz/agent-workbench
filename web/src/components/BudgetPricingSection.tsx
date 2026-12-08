import { useEffect, useMemo, useRef, useState } from 'react'
import {
  fmt,
  fmtCompact,
  fmtMoney,
  fmtPercent,
  formatDateTime,
  formatRelative,
  formatTimeShort,
  today,
} from '../api'
import {
  getAgentMeta,
  orderedAgents,
  type AgentBillingMode,
  type AgentBudgetSetting,
  type BudgetAccountingMode,
  type BudgetConfig,
  type BudgetCurrency,
  type BudgetDailySeriesItem,
  type BudgetLimitStatus,
  type BudgetStatus,
  type CostAnalytics,
  type ManualRatePayload,
  type PricingCatalog,
  type PricingModelEntry,
  type PricingRate,
  type PricingSyncResult,
  type SessionJumpTarget,
} from '../types'
import { CostAnalyticsView } from './CostAnalyticsView'

export interface BudgetPricingSectionProps {
  budget: BudgetStatus | null
  costAnalytics: CostAnalytics | null
  pricing: PricingCatalog | null
  loading: boolean
  costLoading: boolean
  pricingLoading: boolean
  syncing: boolean
  savingConfig: boolean
  savingRate: boolean
  syncResult: PricingSyncResult | null
  actionMessage: string
  actionError: string
  onClearActionFeedback: () => void
  onSaveBudgetConfig: (patch: Partial<BudgetConfig>) => Promise<void>
  onSyncPricing: () => Promise<void>
  onSaveManualRate: (model: string, payload: ManualRatePayload) => Promise<void>
  onDeleteManualRate: (model: string) => Promise<void>
  onJumpToSession: (target: SessionJumpTarget) => void
  onRefresh: () => void
}

const DEFAULT_AGENT_IDS = ['antigravity', 'hermes', 'codex', 'claude'] as const

function niceMoneyMax(value: number): number {
  if (value <= 0) return 1
  const exp = Math.floor(Math.log10(value))
  const mag = Math.pow(10, exp)
  const norm = value / mag
  const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10
  return step * mag
}

function statusPillInfo(status: BudgetLimitStatus): { label: string; cls: string } {
  switch (status) {
    case 'exceeded':
      return { label: '已超限', cls: 'is-err' }
    case 'critical':
      return { label: '临界预警', cls: 'is-err' }
    case 'warn':
      return { label: '接近阈值', cls: 'is-warn' }
    case 'ok':
      return { label: '健康预算内', cls: 'is-ok' }
    default:
      return { label: '未设预算', cls: 'is-neutral' }
  }
}

function alertScopeLabel(scope: string): string {
  switch (scope) {
    case 'today':
      return '今日预算'
    case 'week':
      return '本周预算'
    case 'month':
      return '本月预算'
    case 'agent':
      return '平台上限'
    default:
      return scope || '预算'
  }
}

function fmtPer1M(val: number | null | undefined): string {
  if (val === null || val === undefined || Number.isNaN(val)) return '—'
  if (val === 0) return '$0'
  if (val < 0.01) return `$${val.toFixed(4)}`
  if (val < 1) return `$${Number(val.toFixed(3))}`
  return `$${Number(val.toFixed(2))}`
}

function safeHref(url: string | null | undefined): string | null {
  if (!url) return null
  const trimmed = url.trim()
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
    return trimmed
  }
  return null
}

function parseOptionalNumber(raw: string): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const n = Number(trimmed)
  if (!Number.isFinite(n) || n < 0) return Number.NaN
  return n
}

function BudgetDailyChart({
  series,
  mode,
  currency,
  fxRate,
  dailyBudgetUsd,
}: {
  series: BudgetDailySeriesItem[]
  mode: BudgetAccountingMode
  currency: BudgetCurrency
  fxRate: number
  dailyBudgetUsd: number | null
}) {
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)

  const values = useMemo(
    () =>
      series.map(item =>
        mode === 'actual_billing' ? item.actual_billing_usd : item.equivalent_api_usd,
      ),
    [series, mode],
  )

  const hasData = values.some(v => v > 0) || (dailyBudgetUsd != null && dailyBudgetUsd > 0)

  const yMax = useMemo(() => {
    const peak = Math.max(0, ...values, dailyBudgetUsd && dailyBudgetUsd > 0 ? dailyBudgetUsd : 0)
    return niceMoneyMax(peak * 1.08)
  }, [values, dailyBudgetUsd])

  const W = 880
  const H = 264
  const padL = 62
  const padR = 20
  const padT = 20
  const padB = 34
  const plotW = W - padL - padR
  const plotH = H - padT - padB

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map(ratio => ({
    value: yMax * ratio,
    y: padT + plotH * (1 - ratio),
  }))

  const count = series.length
  const slotW = count > 0 ? plotW / count : plotW
  const barW = Math.max(5, Math.min(22, slotW * 0.64))
  const xCenter = (i: number) =>
    count <= 1 ? padL + plotW / 2 : padL + (i + 0.5) * slotW
  const yPos = (val: number) => padT + plotH - (Math.max(0, val) / yMax) * plotH
  const tickStep = Math.max(1, Math.ceil(count / 8))

  const hovered = hoverIndex !== null ? series[hoverIndex] : null
  const hoveredX = hoverIndex !== null ? xCenter(hoverIndex) : 0
  const budgetY =
    dailyBudgetUsd != null && dailyBudgetUsd > 0 && dailyBudgetUsd <= yMax
      ? yPos(dailyBudgetUsd)
      : null

  return (
    <section className="awbCard" aria-label="近 30 天每日成本趋势">
      <div className="awbCardHead">
        <div>
          <h3>近 30 天每日成本趋势</h3>
          <p>
            当前口径：{mode === 'actual_billing' ? '实际账单口径（含订阅日摊销 + API 实耗）' : '全量等效 API 价值'}
            {dailyBudgetUsd != null && dailyBudgetUsd > 0
              ? ` · 虚线为日预算警戒线（${fmtMoney(dailyBudgetUsd, currency, fxRate)}）`
              : ' · 悬停任意柱体查看当日模型与平台构成'}
          </p>
        </div>
        <div className="awbHeadBadges">
          <span className="awbPillStatic tnum">近 {series.length} 天</span>
        </div>
      </div>

      {!hasData ? (
        <div className="awbEmptyChart">近 30 天暂无已定价成本记录，可点击上方“立即同步官网定价”刷新单价表</div>
      ) : (
        <div className="awbChartStage" onPointerLeave={() => setHoverIndex(null)}>
          <svg
            className="awbSvgChart"
            viewBox={`0 0 ${W} ${H}`}
            role="img"
            aria-label="近 30 天每日成本趋势柱状图"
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
                <text x={padL - 8} y={tick.y + 4} textAnchor="end" className="awbAxisText">
                  {tick.value === 0 ? (currency === 'CNY' ? '¥0' : '$0') : fmtMoney(tick.value, currency, fxRate, '0')}
                </text>
              </g>
            ))}

            {series.map((row, i) => {
              const val = values[i] || 0
              const cx = xCenter(i)
              const x = cx - barW / 2
              const yTop = yPos(val)
              const h = val > 0 ? Math.max(2, padT + plotH - yTop) : 0
              const barY = padT + plotH - h
              const isOver = dailyBudgetUsd != null && dailyBudgetUsd > 0 && val > dailyBudgetUsd
              const isHovered = hoverIndex === i
              const fill = isOver
                ? 'var(--err-fg)'
                : mode === 'actual_billing'
                  ? 'var(--chart-2)'
                  : 'var(--chart-1)'
              return (
                <g key={row.date} opacity={hoverIndex !== null && !isHovered ? 0.5 : 1}>
                  {h > 0 && (
                    <rect
                      x={x}
                      y={barY}
                      width={barW}
                      height={h}
                      rx={Math.min(2.5, h / 2)}
                      fill={fill}
                    />
                  )}
                </g>
              )
            })}

            {budgetY !== null && dailyBudgetUsd !== null && (
              <g pointerEvents="none">
                <line
                  x1={padL}
                  y1={budgetY}
                  x2={W - padR}
                  y2={budgetY}
                  stroke="var(--warn-fg)"
                  strokeWidth="1.6"
                  strokeDasharray="6 4"
                />
                <rect
                  x={W - padR - 118}
                  y={Math.max(padT, budgetY - 21)}
                  width={118}
                  height={18}
                  rx={4}
                  fill="var(--warn-bg)"
                  stroke="var(--warn-border)"
                />
                <text
                  x={W - padR - 59}
                  y={Math.max(padT + 12, budgetY - 9)}
                  textAnchor="middle"
                  className="awbBudgetLineText"
                >
                  日预算 {fmtMoney(dailyBudgetUsd, currency, fxRate)}
                </text>
              </g>
            )}

            {hoverIndex !== null && (
              <line
                x1={hoveredX}
                y1={padT}
                x2={hoveredX}
                y2={padT + plotH}
                stroke="var(--chart-crosshair)"
                strokeOpacity="0.38"
                strokeWidth="1"
                strokeDasharray="3 3"
                pointerEvents="none"
              />
            )}

            {series.map((row, i) => {
              const minGapToEnd = Math.max(2, Math.ceil(tickStep * 0.6))
              const showTick =
                i === 0 ||
                i === count - 1 ||
                (i % tickStep === 0 && count - 1 - i >= minGapToEnd)
              if (!showTick) return null
              return (
                <text
                  key={`tick-${row.date}`}
                  x={xCenter(i)}
                  y={H - 10}
                  textAnchor={i === 0 ? 'start' : i === count - 1 ? 'end' : 'middle'}
                  className="awbAxisText"
                >
                  {row.date.slice(5, 10)}
                </text>
              )
            })}

            {series.map((row, i) => (
              <rect
                key={`hit-${row.date}`}
                x={padL + i * slotW}
                y={padT}
                width={Math.max(4, slotW)}
                height={plotH}
                fill="transparent"
                onPointerEnter={() => setHoverIndex(i)}
                onPointerMove={() => setHoverIndex(i)}
              />
            ))}
          </svg>

          {hovered && hoverIndex !== null && (
            <div
              className="awbChartTooltip"
              style={{
                left: `${Math.min(72, Math.max(4, (hoveredX / W) * 100))}%`,
              }}
            >
              <div className="awbTipTitle">
                <strong>{hovered.date}</strong>
                <span className="tnum">{fmtCompact(hovered.total_tokens)} Token</span>
              </div>
              <div className="awbTipGrid">
                <span>
                  <i style={{ background: 'var(--chart-1)' }} />
                  等效 API 成本
                </span>
                <b className="tnum">{fmtMoney(hovered.equivalent_api_usd, currency, fxRate, '$0.00')}</b>
                <span>
                  <i style={{ background: 'var(--chart-2)' }} />
                  实际账单口径
                </span>
                <b className="tnum">{fmtMoney(hovered.actual_billing_usd, currency, fxRate, '$0.00')}</b>
                <span>
                  <i style={{ background: 'var(--tok-cache-read)' }} />
                  缓存节省
                </span>
                <b className="tnum">{fmtMoney(hovered.cache_savings_usd, currency, fxRate, '$0.00')}</b>
              </div>
              <div className="awbTipFoot tnum">
                <span>主力模型：{hovered.top_model || '—'}</span>
                <span>{hovered.top_agent ? getAgentMeta(hovered.top_agent).label : '—'}</span>
              </div>
            </div>
          )}

          <div className="awbLegendRow">
            <span>
              <i
                style={{
                  background: mode === 'actual_billing' ? 'var(--chart-2)' : 'var(--chart-1)',
                }}
              />
              {mode === 'actual_billing' ? '实际账单成本' : '等效 API 成本'}
            </span>
            {dailyBudgetUsd != null && dailyBudgetUsd > 0 && (
              <>
                <span>
                  <i style={{ background: 'var(--err-fg)' }} />
                  超出日预算
                </span>
                <span>
                  <i style={{ background: 'var(--warn-fg)' }} />
                  日预算警戒线（{fmtMoney(dailyBudgetUsd, currency, fxRate)}）
                </span>
              </>
            )}
          </div>
        </div>
      )}
    </section>
  )
}

interface AgentFormDraft {
  billing_mode: AgentBillingMode
  monthly_fee_usd: string
  daily_cap_usd: string
  monthly_cap_usd: string
}

interface BudgetFormDraft {
  daily_budget_usd: string
  weekly_budget_usd: string
  monthly_budget_usd: string
  warn_pct: string
  critical_pct: string
  auto_sync_daily: boolean
  agent_settings: Record<string, AgentFormDraft>
}

interface RateEditorDraft {
  model: string
  isNew: boolean
  isExistingEntry: boolean
  input_per_1m: string
  cached_input_per_1m: string
  cache_write_per_1m: string
  output_per_1m: string
  long_context_threshold: string
  long_context_input_per_1m: string
  long_context_output_per_1m: string
  tier: string
  effective_from: string
  locked: boolean
}

function buildConfigDraft(config: BudgetConfig): BudgetFormDraft {
  const agentKeys = orderedAgents([
    ...DEFAULT_AGENT_IDS,
    ...Object.keys(config.agent_settings || {}),
  ])
  const agentDrafts: Record<string, AgentFormDraft> = {}
  for (const key of agentKeys) {
    const s = config.agent_settings?.[key]
    agentDrafts[key] = {
      billing_mode: s?.billing_mode || (key === 'hermes' ? 'api' : 'subscription'),
      monthly_fee_usd: s?.monthly_fee_usd != null ? String(s.monthly_fee_usd) : '0',
      daily_cap_usd: s?.daily_cap_usd != null ? String(s.daily_cap_usd) : '',
      monthly_cap_usd: s?.monthly_cap_usd != null ? String(s.monthly_cap_usd) : '',
    }
  }
  return {
    daily_budget_usd: config.daily_budget_usd != null ? String(config.daily_budget_usd) : '',
    weekly_budget_usd: config.weekly_budget_usd != null ? String(config.weekly_budget_usd) : '',
    monthly_budget_usd: config.monthly_budget_usd != null ? String(config.monthly_budget_usd) : '',
    warn_pct: String(Math.round((config.alert_thresholds?.warn ?? 0.7) * 100)),
    critical_pct: String(Math.round((config.alert_thresholds?.critical ?? 0.9) * 100)),
    auto_sync_daily: Boolean(config.auto_sync_daily),
    agent_settings: agentDrafts,
  }
}

export function BudgetPricingSection({
  budget,
  costAnalytics,
  pricing,
  loading,
  costLoading,
  pricingLoading,
  syncing,
  savingConfig,
  savingRate,
  syncResult,
  actionMessage,
  actionError,
  onClearActionFeedback,
  onSaveBudgetConfig,
  onSyncPricing,
  onSaveManualRate,
  onDeleteManualRate,
  onJumpToSession,
  onRefresh,
}: BudgetPricingSectionProps) {
  const [subTab, setSubTab] = useState<'analytics' | 'budget' | 'pricing'>('analytics')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [dismissedSync, setDismissedSync] = useState(false)
  const [localCurrency, setLocalCurrency] = useState<BudgetCurrency | null>(null)
  const [localMode, setLocalMode] = useState<BudgetAccountingMode | null>(null)
  const [configDraft, setConfigDraft] = useState<BudgetFormDraft | null>(null)
  const [configFormError, setConfigFormError] = useState('')

  // Pricing catalog filters & manual calibration editor
  const [catalogSearch, setCatalogSearch] = useState('')
  const [onlyUnpriced, setOnlyUnpriced] = useState(false)
  const [onlyInDb, setOnlyInDb] = useState(false)
  const [rateEditor, setRateEditor] = useState<RateEditorDraft | null>(null)
  const [rateEditorError, setRateEditorError] = useState('')

  const editorSectionRef = useRef<HTMLDivElement | null>(null)

  // Reset sync banner visibility when a new syncResult arrives
  useEffect(() => {
    if (syncResult) setDismissedSync(false)
  }, [syncResult])

  // Sync draft when server config updates
  useEffect(() => {
    if (budget?.config) {
      setLocalCurrency(null)
      setLocalMode(null)
      setConfigDraft(buildConfigDraft(budget.config))
    }
  }, [budget?.config])

  const currency: BudgetCurrency = localCurrency ?? budget?.config.currency_display ?? 'USD'
  const accountingMode: BudgetAccountingMode =
    localMode ?? budget?.config.accounting_mode ?? 'equivalent_api'
  const fxRate = budget?.fx_usd_to_cny || pricing?.fx_usd_to_cny || 7.25
  const altCurrency: BudgetCurrency = currency === 'USD' ? 'CNY' : 'USD'

  const handleToggleCurrency = (next: BudgetCurrency) => {
    if (next === currency) return
    setLocalCurrency(next)
    void onSaveBudgetConfig({ currency_display: next })
  }

  const handleToggleMode = (next: BudgetAccountingMode) => {
    if (next === accountingMode) return
    setLocalMode(next)
    void onSaveBudgetConfig({ accounting_mode: next })
  }

  async function handleSubmitConfig(e: React.FormEvent) {
    e.preventDefault()
    if (!configDraft) return
    setConfigFormError('')

    const daily = parseOptionalNumber(configDraft.daily_budget_usd)
    const weekly = parseOptionalNumber(configDraft.weekly_budget_usd)
    const monthly = parseOptionalNumber(configDraft.monthly_budget_usd)
    if (Number.isNaN(daily) || Number.isNaN(weekly) || Number.isNaN(monthly)) {
      setConfigFormError('预算金额必须为非负数字，或留空表示不设限。')
      return
    }

    const warnPct = Number(configDraft.warn_pct)
    const critPct = Number(configDraft.critical_pct)
    if (
      !Number.isFinite(warnPct) ||
      !Number.isFinite(critPct) ||
      warnPct <= 0 ||
      critPct > 100 ||
      warnPct >= critPct
    ) {
      setConfigFormError('告警阈值须满足 0 < 预警百分比 < 临界百分比 ≤ 100。')
      return
    }

    const nextAgents: Record<string, AgentBudgetSetting> = {}
    for (const [id, row] of Object.entries(configDraft.agent_settings)) {
      const fee = row.monthly_fee_usd.trim() === '' ? 0 : Number(row.monthly_fee_usd)
      const dCap = parseOptionalNumber(row.daily_cap_usd)
      const mCap = parseOptionalNumber(row.monthly_cap_usd)
      if (!Number.isFinite(fee) || fee < 0 || Number.isNaN(dCap) || Number.isNaN(mCap)) {
        setConfigFormError(`${getAgentMeta(id).label} 的月费或上限金额必须为非负数字。`)
        return
      }
      nextAgents[id] = {
        billing_mode: row.billing_mode,
        monthly_fee_usd: fee,
        daily_cap_usd: dCap,
        monthly_cap_usd: mCap,
      }
    }

    await onSaveBudgetConfig({
      daily_budget_usd: daily,
      weekly_budget_usd: weekly,
      monthly_budget_usd: monthly,
      alert_thresholds: {
        warn: Number((warnPct / 100).toFixed(4)),
        critical: Number((critPct / 100).toFixed(4)),
      },
      auto_sync_daily: configDraft.auto_sync_daily,
      agent_settings: nextAgents,
    })
    setSettingsOpen(false)
  }

  function openRateEditor(
    modelName: string,
    existingRate?: PricingRate | null,
    isNew = false,
  ) {
    setSubTab('pricing')
    setRateEditorError('')
    setRateEditor({
      model: modelName,
      isNew,
      isExistingEntry: Boolean(existingRate),
      input_per_1m: existingRate ? String(existingRate.input_per_1m ?? 0) : '',
      cached_input_per_1m: existingRate ? String(existingRate.cached_input_per_1m ?? 0) : '0',
      cache_write_per_1m: existingRate ? String(existingRate.cache_write_per_1m ?? 0) : '0',
      output_per_1m: existingRate ? String(existingRate.output_per_1m ?? 0) : '',
      long_context_threshold:
        existingRate?.long_context_threshold != null
          ? String(existingRate.long_context_threshold)
          : '',
      long_context_input_per_1m:
        existingRate?.long_context_input_per_1m != null
          ? String(existingRate.long_context_input_per_1m)
          : '',
      long_context_output_per_1m:
        existingRate?.long_context_output_per_1m != null
          ? String(existingRate.long_context_output_per_1m)
          : '',
      tier: existingRate?.tier || 'custom',
      effective_from: today(),
      locked: existingRate?.locked ?? true,
    })
    window.setTimeout(() => {
      editorSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 40)
  }

  async function handleSubmitRate(e: React.FormEvent) {
    e.preventDefault()
    if (!rateEditor) return
    setSubTab('pricing')
    setRateEditorError('')

    const modelName = rateEditor.model.trim()
    if (!modelName) {
      setRateEditorError('请填写模型名称。')
      return
    }

    const input = Number(rateEditor.input_per_1m)
    const cached = rateEditor.cached_input_per_1m.trim() === '' ? 0 : Number(rateEditor.cached_input_per_1m)
    const cacheWrite = rateEditor.cache_write_per_1m.trim() === '' ? 0 : Number(rateEditor.cache_write_per_1m)
    const output = Number(rateEditor.output_per_1m)

    if (
      !Number.isFinite(input) ||
      input < 0 ||
      !Number.isFinite(cached) ||
      cached < 0 ||
      !Number.isFinite(cacheWrite) ||
      cacheWrite < 0 ||
      !Number.isFinite(output) ||
      output < 0
    ) {
      setRateEditorError('单价必须为非负数字（单位：USD / 1M Token）。')
      return
    }

    const lcThreshold = parseOptionalNumber(rateEditor.long_context_threshold)
    const lcInput = parseOptionalNumber(rateEditor.long_context_input_per_1m)
    const lcOutput = parseOptionalNumber(rateEditor.long_context_output_per_1m)
    if (Number.isNaN(lcThreshold) || Number.isNaN(lcInput) || Number.isNaN(lcOutput)) {
      setRateEditorError('长上下文阶梯参数必须为非负数字或留空。')
      return
    }

    const payload: ManualRatePayload = {
      input_per_1m: input,
      cached_input_per_1m: cached,
      cache_write_per_1m: cacheWrite,
      output_per_1m: output,
      tier: rateEditor.tier.trim() || 'custom',
      locked: rateEditor.locked,
      effective_from: rateEditor.effective_from.trim() || today(),
    }
    if (lcThreshold != null && lcThreshold > 0) {
      payload.long_context_threshold = Math.round(lcThreshold)
      if (lcInput != null) payload.long_context_input_per_1m = lcInput
      if (lcOutput != null) payload.long_context_output_per_1m = lcOutput
    }

    await onSaveManualRate(modelName, payload)
    setRateEditor(null)
  }

  async function handleDeleteRate(modelName: string) {
    if (!window.confirm(`确定删除「${modelName}」的自定义单价吗？删除后将在下次同步或匹配前缀规则时生效。`)) {
      return
    }
    await onDeleteManualRate(modelName)
    if (rateEditor?.model === modelName) {
      setRateEditor(null)
    }
  }

  const agentOrder = useMemo(() => {
    const keys = [
      ...DEFAULT_AGENT_IDS,
      ...Object.keys(budget?.by_agent || {}),
    ]
    return orderedAgents(keys)
  }, [budget?.by_agent])

  // Compute overall subscription ROI (sum of subscription agents' equivalent API value / total monthly subscription fees)
  const totalSubscriptionRoi = useMemo(() => {
    if (!budget) return null
    const fees = budget.month.subscription_fees_usd
    if (!fees || fees <= 0) return null
    let subApiValue = 0
    for (const row of Object.values(budget.by_agent || {})) {
      if (row.billing_mode === 'subscription' && row.monthly_fee_usd > 0) {
        subApiValue += row.month_api_usd || 0
      }
    }
    return subApiValue / fees
  }, [budget])

  const todayModelsTotalSpend = useMemo(() => {
    if (!budget?.today_models?.length) return 0
    return budget.today_models.reduce((acc, row) => acc + (row.estimated_spend_usd || 0), 0)
  }, [budget?.today_models])

  // Combined catalog rows (unpriced DB models + priced catalog models)
  type CatalogRow = {
    model: string
    priced: boolean
    in_db: boolean
    entry: PricingModelEntry | null
  }

  const filteredCatalogRows = useMemo<CatalogRow[]>(() => {
    if (!pricing) return []
    const pricedMap = new Map<string, PricingModelEntry>()
    for (const item of pricing.models || []) {
      pricedMap.set(item.model, item)
    }
    const rows: CatalogRow[] = []
    for (const unpriced of pricing.unpriced_db_models || []) {
      if (!pricedMap.has(unpriced)) {
        rows.push({ model: unpriced, priced: false, in_db: true, entry: null })
      }
    }
    for (const entry of pricing.models || []) {
      rows.push({
        model: entry.model,
        priced: true,
        in_db: Boolean(entry.in_db),
        entry,
      })
    }

    const q = catalogSearch.trim().toLowerCase()
    return rows.filter(row => {
      if (onlyUnpriced && row.priced) return false
      if (onlyInDb && !row.in_db) return false
      if (!q) return true
      const hay = [
        row.model,
        row.entry?.tier || '',
        row.entry?.source || '',
        row.entry?.canonical_id || '',
      ]
        .join(' ')
        .toLowerCase()
      return hay.includes(q)
    })
  }, [pricing, catalogSearch, onlyUnpriced, onlyInDb])

  const todayStatus = statusPillInfo(budget?.today.status || 'unset')
  const monthStatus = statusPillInfo(budget?.month.status || 'unset')

  const todayUtilized =
    budget == null
      ? 0
      : accountingMode === 'actual_billing'
        ? budget.today.actual_billing_usd
        : budget.today.equivalent_api_usd
  const monthUtilized =
    budget == null
      ? 0
      : accountingMode === 'actual_billing'
        ? budget.month.actual_billing_usd
        : budget.month.equivalent_api_usd
  const weekUtilized =
    budget == null
      ? 0
      : accountingMode === 'actual_billing'
        ? budget.week.actual_billing_usd
        : budget.week.equivalent_api_usd

  const todayRatio =
    budget?.today.budget_usd && budget.today.budget_usd > 0
      ? todayUtilized / budget.today.budget_usd
      : budget?.today.utilization_ratio ?? null
  const monthRatio =
    budget?.month.budget_usd && budget.month.budget_usd > 0
      ? monthUtilized / budget.month.budget_usd
      : budget?.month.utilization_ratio ?? null

  return (
    <div className="awbStack">
      {/* Action Header */}
      <section className="awbBudgetActionBar" aria-label="成本与预算控制台">
        <div className="awbBudgetActionLeft">
          <h2>成本分析与预算中心</h2>
          <span className="awbMutedText tnum">
            {costAnalytics
              ? `分析区间 ${costAnalytics.range.start} — ${costAnalytics.range.end}（${costAnalytics.range.days} 天）`
              : budget
                ? `${budget.day} · 时区 ${budget.tz}`
                : loading
                  ? '正在读取成本与预算核算…'
                  : '等待数据'}
            {budget?.pricing_synced_at
              ? ` · 定价更新于 ${formatRelative(budget.pricing_synced_at)}（${formatTimeShort(budget.pricing_synced_at)}）`
              : ' · 尚未同步官网定价'}
          </span>
        </div>

        <div className="awbBudgetActionControls">
          <div className="awbCurrencyGroup">
            <div className="awbSegmented" role="group" aria-label="显示币种">
              <button
                type="button"
                className={currency === 'USD' ? 'is-active' : ''}
                aria-pressed={currency === 'USD'}
                onClick={() => handleToggleCurrency('USD')}
              >
                USD $
              </button>
              <button
                type="button"
                className={currency === 'CNY' ? 'is-active' : ''}
                aria-pressed={currency === 'CNY'}
                onClick={() => handleToggleCurrency('CNY')}
              >
                CNY ¥
              </button>
            </div>
            <span
              className="awbFxBadge tnum"
              title={
                pricing?.fx_synced_at
                  ? `汇率更新时间：${formatDateTime(pricing.fx_synced_at)}`
                  : '实时参考汇率'
              }
            >
              1 USD = ¥{fxRate.toFixed(2)}
            </span>
          </div>

          <div className="awbSegmented" role="group" aria-label="核算口径">
            <button
              type="button"
              className={accountingMode === 'equivalent_api' ? 'is-active' : ''}
              aria-pressed={accountingMode === 'equivalent_api'}
              onClick={() => handleToggleMode('equivalent_api')}
              title="所有平台均按公开 API 费率折算等效算力价值"
            >
              全量等效 API
            </button>
            <button
              type="button"
              className={accountingMode === 'actual_billing' ? 'is-active' : ''}
              aria-pressed={accountingMode === 'actual_billing'}
              onClick={() => handleToggleMode('actual_billing')}
              title="订阅平台按月费摊销，按量平台按 API 实耗计入"
            >
              实际账单口径
            </button>
          </div>

          <button
            type="button"
            className="awbBtnPrimary"
            disabled={syncing}
            onClick={() => void onSyncPricing()}
          >
            <svg
              className={syncing ? 'awbSpin' : ''}
              viewBox="0 0 16 16"
              width="14"
              height="14"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7" />
              <path d="M13.5 2.5v2.8h-2.8" />
            </svg>
            <span>{syncing ? '同步官网定价中…' : '立即同步官网定价'}</span>
          </button>

          <button
            type="button"
            className={`awbBtnSecondary${settingsOpen ? ' is-active' : ''}`}
            aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen(v => !v)}
          >
            {settingsOpen ? '收起预算设置' : '预算设置'}
          </button>
        </div>
      </section>

      {/* Action feedback / errors */}
      {actionError && (
        <div className="awbCallout is-err" role="alert">
          <span>{actionError}</span>
          <button type="button" className="awbBtnSecondary awbBtnSm" onClick={onClearActionFeedback}>
            关闭
          </button>
        </div>
      )}
      {actionMessage && (
        <div className="awbCallout is-ok" role="status">
          <span>{actionMessage}</span>
          <button type="button" className="awbBtnSecondary awbBtnSm" onClick={onClearActionFeedback}>
            关闭
          </button>
        </div>
      )}

      {/* Structured Sync Result Banner */}
      {syncResult && !dismissedSync && (
        <section
          className={`awbSyncResultBanner ${
            syncResult.status === 'error'
              ? 'is-err'
              : syncResult.status === 'partial'
                ? 'is-warn'
                : 'is-ok'
          }`}
          role="status"
          aria-label="官网定价同步结果"
        >
          <div className="awbSyncResultHead">
            <div className="awbSyncResultTitle">
              <span
                className={`awbTag ${
                  syncResult.status === 'error'
                    ? 'is-err'
                    : syncResult.status === 'partial'
                      ? 'is-warn'
                      : 'is-ok'
                }`}
              >
                {syncResult.status === 'error'
                  ? '同步异常'
                  : syncResult.status === 'partial'
                    ? '部分源完成'
                    : '官网定价已同步'}
              </span>
              <strong className="tnum">
                新增 {fmt(syncResult.added?.length || 0)} · 更新 {fmt(syncResult.updated?.length || 0)} · 未变更{' '}
                {fmt(syncResult.unchanged_count || 0)} · 锁定跳过 {fmt(syncResult.locked_skipped?.length || 0)} · 未匹配{' '}
                {fmt(syncResult.unmatched?.length || 0)}
              </strong>
              <span className="awbMutedText tnum">
                共 {fmt(syncResult.total_priced_models)} 个已定价模型 · FX 1 USD = ¥
                {(syncResult.fx_usd_to_cny || fxRate).toFixed(2)}
              </span>
            </div>
            <button
              type="button"
              className="awbIconBtn"
              onClick={() => setDismissedSync(true)}
              aria-label="关闭同步结果"
            >
              ×
            </button>
          </div>
          <div className="awbSyncResultMeta tnum">
            <span>
              数据源：{syncResult.sources_used?.length ? syncResult.sources_used.join(' · ') : '无可用外部源'}
            </span>
            {syncResult.effective_from && <span>生效日期：{syncResult.effective_from}</span>}
            {syncResult.unmatched?.length > 0 && (
              <span>
                待校准：{syncResult.unmatched.slice(0, 6).join(', ')}
                {syncResult.unmatched.length > 6 ? ` 等 ${syncResult.unmatched.length} 项` : ''}
              </span>
            )}
          </div>
          {Object.keys(syncResult.source_errors || {}).length > 0 && (
            <div className="awbSyncResultErrors mono">
              {Object.entries(syncResult.source_errors).map(([src, err]) => (
                <span key={src}>
                  {src}: {err}
                </span>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Sub-navigation for the 3 FinOps workspaces */}
      <nav className="awbSubTabs" role="tablist" aria-label="成本与预算视图切换">
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'analytics'}
          className={`awbSubTab${subTab === 'analytics' ? ' is-active' : ''}`}
          onClick={() => setSubTab('analytics')}
        >
          <span>成本分析</span>
          <small className="awbSubTabHint">跟随顶部时间段</small>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'budget'}
          className={`awbSubTab${subTab === 'budget' ? ' is-active' : ''}`}
          onClick={() => setSubTab('budget')}
        >
          <span>预算监控 &amp; 订阅回本</span>
          {budget && budget.alerts.length > 0 && (
            <span className="awbSubTabBadge is-warn tnum">{budget.alerts.length}</span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'pricing'}
          className={`awbSubTab${subTab === 'pricing' ? ' is-active' : ''}`}
          onClick={() => setSubTab('pricing')}
        >
          <span>定价目录 &amp; 校准</span>
          {(pricing?.unpriced_db_models?.length || 0) > 0 && (
            <span className="awbSubTabBadge is-info tnum">
              {pricing?.unpriced_db_models.length} 未定价
            </span>
          )}
        </button>
      </nav>

      {/* Active Budget Alerts */}
      {budget && budget.alerts.length > 0 && (
        <section className="awbBudgetAlertStack" aria-label="预算预警">
          {budget.alerts.map((alert, idx) => (
            <div
              key={`${alert.scope}:${alert.level}:${idx}`}
              className={`awbCallout ${alert.level === 'warn' ? 'is-warn' : 'is-err'}`}
              role="alert"
            >
              <div className="awbAlertContent">
                <span className={`awbTag ${alert.level === 'warn' ? 'is-warn' : 'is-err'}`}>
                  {alert.level === 'exceeded'
                    ? '已超限'
                    : alert.level === 'critical'
                      ? '临界告警'
                      : '预算预警'}
                </span>
                <span className="awbPrecisionPill">{alertScopeLabel(alert.scope)}</span>
                <strong>{alert.title}</strong>
                <span>{alert.detail}</span>
              </div>
              <button
                type="button"
                className="awbBtnSecondary awbBtnSm"
                onClick={() => setSettingsOpen(true)}
              >
                调整预算
              </button>
            </div>
          ))}
        </section>
      )}

      {/* Collapsible Budget Settings Editor */}
      {settingsOpen && configDraft && (
        <section className="awbCard awbBudgetSettingsCard" aria-label="预算与计费口径设置">
          <div className="awbCardHead">
            <div>
              <h3>预算阈值与平台计费口径配置</h3>
              <p>所有上限以 USD 基准保存，自动按实时汇率同步折算人民币预览；留空表示不设上限</p>
            </div>
            <button
              type="button"
              className="awbIconBtn"
              onClick={() => setSettingsOpen(false)}
              aria-label="收起预算设置"
            >
              ×
            </button>
          </div>

          <form className="awbBudgetForm" onSubmit={e => void handleSubmitConfig(e)}>
            <div className="awbBudgetFormGrid">
              <label className="awbField">
                <span>日预算上限 (USD)</span>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="不设限"
                  value={configDraft.daily_budget_usd}
                  onChange={e =>
                    setConfigDraft(d => (d ? { ...d, daily_budget_usd: e.target.value } : d))
                  }
                />
                <small className="tnum">
                  {configDraft.daily_budget_usd.trim() !== '' &&
                  Number.isFinite(Number(configDraft.daily_budget_usd))
                    ? `≈ ${fmtMoney(Number(configDraft.daily_budget_usd), 'CNY', fxRate)}`
                    : '未设日预算'}
                </small>
              </label>

              <label className="awbField">
                <span>周预算上限 (USD)</span>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="不设限"
                  value={configDraft.weekly_budget_usd}
                  onChange={e =>
                    setConfigDraft(d => (d ? { ...d, weekly_budget_usd: e.target.value } : d))
                  }
                />
                <small className="tnum">
                  {configDraft.weekly_budget_usd.trim() !== '' &&
                  Number.isFinite(Number(configDraft.weekly_budget_usd))
                    ? `≈ ${fmtMoney(Number(configDraft.weekly_budget_usd), 'CNY', fxRate)}`
                    : '未设周预算'}
                </small>
              </label>

              <label className="awbField">
                <span>月预算上限 (USD)</span>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="不设限"
                  value={configDraft.monthly_budget_usd}
                  onChange={e =>
                    setConfigDraft(d => (d ? { ...d, monthly_budget_usd: e.target.value } : d))
                  }
                />
                <small className="tnum">
                  {configDraft.monthly_budget_usd.trim() !== '' &&
                  Number.isFinite(Number(configDraft.monthly_budget_usd))
                    ? `≈ ${fmtMoney(Number(configDraft.monthly_budget_usd), 'CNY', fxRate)}`
                    : '未设月预算'}
                </small>
              </label>

              <label className="awbField">
                <span>预警阈值 (%)</span>
                <input
                  type="number"
                  step="1"
                  min="1"
                  max="99"
                  value={configDraft.warn_pct}
                  onChange={e =>
                    setConfigDraft(d => (d ? { ...d, warn_pct: e.target.value } : d))
                  }
                />
                <small>默认 70%，达到后触发琥珀提醒</small>
              </label>

              <label className="awbField">
                <span>临界阈值 (%)</span>
                <input
                  type="number"
                  step="1"
                  min="2"
                  max="100"
                  value={configDraft.critical_pct}
                  onChange={e =>
                    setConfigDraft(d => (d ? { ...d, critical_pct: e.target.value } : d))
                  }
                />
                <small>默认 90%，达到后触发红色告警</small>
              </label>
            </div>

            <label className="awbCheckboxRow">
              <input
                type="checkbox"
                checked={configDraft.auto_sync_daily}
                onChange={e =>
                  setConfigDraft(d => (d ? { ...d, auto_sync_daily: e.target.checked } : d))
                }
              />
              <span>每日自动后台同步官网公开定价与 USD/CNY 汇率（断网静默降级，不覆盖手动锁定单价）</span>
            </label>

            <div className="awbSettingsSubHead">
              <strong>分平台计费模式与独立上限</strong>
              <span className="awbMutedText">
                订阅制填写月费后，系统自动计算「订阅回本倍数（本月等效 API 价值 ÷ 月费）」
              </span>
            </div>

            <div className="awbTableWrap">
              <table className="awbTable awbSettingsAgentTable">
                <thead>
                  <tr>
                    <th>平台</th>
                    <th>计费模式</th>
                    <th>订阅月费 (USD)</th>
                    <th>单日上限 (USD)</th>
                    <th>单月上限 (USD)</th>
                  </tr>
                </thead>
                <tbody>
                  {Object.keys(configDraft.agent_settings).map(id => {
                    const meta = getAgentMeta(id)
                    const row = configDraft.agent_settings[id]
                    const feeNum = Number(row.monthly_fee_usd)
                    return (
                      <tr key={id}>
                        <td>
                          <span
                            className="awbAgentChip"
                            style={{ background: meta.soft, color: meta.ink }}
                          >
                            <i style={{ background: meta.color }} />
                            {meta.label}
                          </span>
                        </td>
                        <td>
                          <select
                            className="awbSelectSmall"
                            value={row.billing_mode}
                            onChange={e => {
                              const nextMode = e.target.value as AgentBillingMode
                              setConfigDraft(d =>
                                d
                                  ? {
                                      ...d,
                                      agent_settings: {
                                        ...d.agent_settings,
                                        [id]: { ...d.agent_settings[id], billing_mode: nextMode },
                                      },
                                    }
                                  : d,
                              )
                            }}
                          >
                            <option value="subscription">订阅制（固定月费）</option>
                            <option value="api">按量 API（实耗计费）</option>
                          </select>
                        </td>
                        <td>
                          <div className="awbInlineInputWithHint">
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              disabled={row.billing_mode !== 'subscription'}
                              value={row.monthly_fee_usd}
                              onChange={e =>
                                setConfigDraft(d =>
                                  d
                                    ? {
                                        ...d,
                                        agent_settings: {
                                          ...d.agent_settings,
                                          [id]: {
                                            ...d.agent_settings[id],
                                            monthly_fee_usd: e.target.value,
                                          },
                                        },
                                      }
                                    : d,
                                )
                              }
                            />
                            {row.billing_mode === 'subscription' &&
                              Number.isFinite(feeNum) &&
                              feeNum > 0 && (
                                <small className="tnum">≈ {fmtMoney(feeNum, 'CNY', fxRate)}</small>
                              )}
                          </div>
                        </td>
                        <td>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            placeholder="不限"
                            value={row.daily_cap_usd}
                            onChange={e =>
                              setConfigDraft(d =>
                                d
                                  ? {
                                      ...d,
                                      agent_settings: {
                                        ...d.agent_settings,
                                        [id]: {
                                          ...d.agent_settings[id],
                                          daily_cap_usd: e.target.value,
                                        },
                                      },
                                    }
                                  : d,
                              )
                            }
                          />
                        </td>
                        <td>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            placeholder="不限"
                            value={row.monthly_cap_usd}
                            onChange={e =>
                              setConfigDraft(d =>
                                d
                                  ? {
                                      ...d,
                                      agent_settings: {
                                        ...d.agent_settings,
                                        [id]: {
                                          ...d.agent_settings[id],
                                          monthly_cap_usd: e.target.value,
                                        },
                                      },
                                    }
                                  : d,
                              )
                            }
                          />
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>

            {configFormError && (
              <div className="awbCallout is-err" role="alert">
                {configFormError}
              </div>
            )}

            <div className="awbFormActions">
              <button
                type="button"
                className="awbBtnSecondary"
                onClick={() => {
                  if (budget?.config) setConfigDraft(buildConfigDraft(budget.config))
                  setConfigFormError('')
                }}
              >
                还原
              </button>
              <button type="submit" className="awbBtnPrimary" disabled={savingConfig}>
                {savingConfig ? '保存中…' : '保存设置'}
              </button>
            </div>
          </form>
        </section>
      )}

      {/* Sub-tab 1: Period-Scoped FinOps Cost Analytics */}
      {subTab === 'analytics' && (
        <CostAnalyticsView
          data={costAnalytics}
          loading={costLoading}
          currency={currency}
          accountingMode={accountingMode}
          fxRate={fxRate}
          onJumpToSession={onJumpToSession}
          onOpenPricingCatalog={filterUnpriced => {
            setSubTab('pricing')
            if (filterUnpriced) setOnlyUnpriced(true)
          }}
        />
      )}

      {/* Sub-tab 2: Real-time Budget Guardrails & Subscription ROI */}
      {subTab === 'budget' && (
        <>
          {/* 3-Column Hero Budget Cards */}
          <section className="awbBudgetHeroGrid" aria-label="核心预算与成本指标">
        {/* Card 1: Today Cost & Budget */}
        <article className="awbKpiCard awbKpiPrimary">
          <div className="awbKpiLabel">
            <span>今日成本与预算</span>
            <span className={`awbTag ${todayStatus.cls}`}>{todayStatus.label}</span>
          </div>
          <div className="awbBudgetHeroValRow tnum">
            <div className="awbKpiValue">
              {budget ? fmtMoney(todayUtilized, currency, fxRate, '$0.00') : loading ? '…' : '—'}
            </div>
            {budget && (
              <span className="awbBudgetAltCurrency">
                ≈ {fmtMoney(todayUtilized, altCurrency, fxRate, '$0.00')}
              </span>
            )}
          </div>

          {budget && budget.today.budget_usd != null && budget.today.budget_usd > 0 ? (
            <div className="awbBudgetProgressBlock">
              <div className="awbBudgetProgressHead tnum">
                <span>
                  日预算 {fmtMoney(budget.today.budget_usd, currency, fxRate)} · 已用{' '}
                  <b>{todayRatio != null ? fmtPercent(todayRatio, 0) : '—'}</b>
                </span>
                <span>
                  {budget.today.remaining_usd != null && budget.today.remaining_usd >= 0
                    ? `余 ${fmtMoney(budget.today.remaining_usd, currency, fxRate)}`
                    : `超 ${fmtMoney(Math.abs(budget.today.remaining_usd || 0), currency, fxRate)}`}
                </span>
              </div>
              <div className="awbBudgetBarTrack" aria-hidden="true">
                <div
                  className={`awbBudgetBarFill is-${budget.today.status}`}
                  style={{ width: `${Math.min(100, Math.max(0, (todayRatio || 0) * 100))}%` }}
                />
              </div>
            </div>
          ) : (
            <div className="awbBudgetUnsetRow">
              <span className="awbMutedText">尚未设置日预算上限</span>
              <button type="button" className="awbLinkBtn" onClick={() => setSettingsOpen(true)}>
                立即设置 →
              </button>
            </div>
          )}

          <div className="awbBudgetMetaGrid tnum">
            <div>
              <small>今日预计总耗</small>
              <b>
                {budget?.today.projected_eod_usd != null
                  ? fmtMoney(budget.today.projected_eod_usd, currency, fxRate)
                  : '—'}
              </b>
            </div>
            <div>
              <small>本周累计</small>
              <b>
                {budget
                  ? `${fmtMoney(weekUtilized, currency, fxRate, '$0.00')}${
                      budget.week.budget_usd ? ` / ${fmtMoney(budget.week.budget_usd, currency, fxRate)}` : ''
                    }`
                  : '—'}
              </b>
            </div>
          </div>
        </article>

        {/* Card 2: Month Cost & Budget */}
        <article className="awbKpiCard">
          <div className="awbKpiLabel">
            <span>
              本月成本与预算
              {budget && (
                <small className="tnum" style={{ marginLeft: 6 }}>
                  {budget.month.days_elapsed}/{budget.month.days_in_month} 天
                </small>
              )}
            </span>
            <span className={`awbTag ${monthStatus.cls}`}>{monthStatus.label}</span>
          </div>
          <div className="awbBudgetHeroValRow tnum">
            <div className="awbKpiValue">
              {budget ? fmtMoney(monthUtilized, currency, fxRate, '$0.00') : loading ? '…' : '—'}
            </div>
            {budget && (
              <span className="awbBudgetAltCurrency">
                ≈ {fmtMoney(monthUtilized, altCurrency, fxRate, '$0.00')}
              </span>
            )}
          </div>

          {budget && budget.month.budget_usd != null && budget.month.budget_usd > 0 ? (
            <div className="awbBudgetProgressBlock">
              <div className="awbBudgetProgressHead tnum">
                <span>
                  月预算 {fmtMoney(budget.month.budget_usd, currency, fxRate)} · 已用{' '}
                  <b>{monthRatio != null ? fmtPercent(monthRatio, 0) : '—'}</b>
                </span>
                <span>
                  {budget.month.remaining_usd != null && budget.month.remaining_usd >= 0
                    ? `余 ${fmtMoney(budget.month.remaining_usd, currency, fxRate)}`
                    : `超 ${fmtMoney(Math.abs(budget.month.remaining_usd || 0), currency, fxRate)}`}
                </span>
              </div>
              <div className="awbBudgetBarTrack" aria-hidden="true">
                <div
                  className={`awbBudgetBarFill is-${budget.month.status}`}
                  style={{ width: `${Math.min(100, Math.max(0, (monthRatio || 0) * 100))}%` }}
                />
              </div>
            </div>
          ) : (
            <div className="awbBudgetUnsetRow">
              <span className="awbMutedText">尚未设置月预算上限</span>
              <button type="button" className="awbLinkBtn" onClick={() => setSettingsOpen(true)}>
                立即设置 →
              </button>
            </div>
          )}

          <div className="awbBudgetMetaGrid3 tnum">
            <div>
              <small>本月日均</small>
              <b>{budget ? fmtMoney(budget.month.daily_avg_usd, currency, fxRate, '$0.00') : '—'}</b>
            </div>
            <div>
              <small>月底预计</small>
              <b>
                {budget?.month.projected_eom_usd != null
                  ? fmtMoney(budget.month.projected_eom_usd, currency, fxRate)
                  : '—'}
              </b>
            </div>
            <div>
              <small>预计可用</small>
              <b>
                {budget?.month.days_until_exhausted != null
                  ? `${budget.month.days_until_exhausted.toFixed(1)} 天`
                  : '—'}
              </b>
            </div>
          </div>
        </article>

        {/* Card 3: Month Cache Savings & Subscription Leverage */}
        <article className="awbKpiCard">
          <div className="awbKpiLabel">
            <span>本月缓存节省 &amp; 订阅杠杆</span>
            {totalSubscriptionRoi != null && (
              <span className={`awbTag ${totalSubscriptionRoi >= 1 ? 'is-ok' : 'is-info'} tnum`}>
                总撬动 {totalSubscriptionRoi.toFixed(2)}×
              </span>
            )}
          </div>
          <div className="awbBudgetHeroValRow tnum">
            <div className="awbKpiValue awbBudgetSavingsVal">
              {budget
                ? fmtMoney(budget.month.cache_savings_usd, currency, fxRate, '$0.00')
                : loading
                  ? '…'
                  : '—'}
            </div>
            {budget && (
              <span className="awbBudgetAltCurrency">
                今日省 {fmtMoney(budget.today.cache_savings_usd, currency, fxRate, '$0.00')}
              </span>
            )}
          </div>

          <div className="awbBudgetProgressBlock">
            <div className="awbBudgetProgressHead tnum">
              <span>
                本月定价覆盖率{' '}
                <b>
                  {budget?.month.coverage_ratio != null
                    ? fmtPercent(budget.month.coverage_ratio)
                    : '—'}
                </b>
              </span>
              <span className="awbMutedText">
                {budget ? `${fmtCompact(budget.month.priced_tokens)} 已定价` : ''}
              </span>
            </div>
            <div className="awbGaugeTrack" aria-hidden="true">
              <div
                className="awbGaugeFill"
                style={{
                  width: `${Math.min(100, Math.max(0, (budget?.month.coverage_ratio || 0) * 100))}%`,
                }}
              />
            </div>
          </div>

          <div className="awbBudgetMetaGrid tnum">
            <div>
              <small>订阅月费合计</small>
              <b>
                {budget
                  ? fmtMoney(budget.month.subscription_fees_usd, currency, fxRate, '$0.00')
                  : '—'}
              </b>
            </div>
            <div>
              <small>纯 API 支出</small>
              <b>{budget ? fmtMoney(budget.month.api_only_usd, currency, fxRate, '$0.00') : '—'}</b>
            </div>
          </div>
        </article>
      </section>

      {/* 30-Day Daily Cost Trend SVG Bar Chart */}
      <BudgetDailyChart
        series={budget?.daily_series || []}
        mode={accountingMode}
        currency={currency}
        fxRate={fxRate}
        dailyBudgetUsd={budget?.config.daily_budget_usd ?? null}
      />

      {/* Per-Platform Cost & Subscription ROI Cards */}
      {budget && (
        <section className="awbSection" aria-label="分平台成本与订阅回本分析">
          <div className="awbSectionHead">
            <div>
              <h2>分平台成本 &amp; 订阅回本分析</h2>
              <p>分别核算各平台按量 API 与固定订阅月费表现；设置独立日/月上限后自动监控超限状态</p>
            </div>
            <button type="button" className="awbLinkBtn" onClick={() => setSettingsOpen(true)}>
              配置平台月费与上限 →
            </button>
          </div>
          <div className="awbBudgetAgentGrid">
            {agentOrder.map(id => {
              const row = budget.by_agent?.[id]
              if (!row) return null
              const meta = getAgentMeta(id)
              const isSub = row.billing_mode === 'subscription'
              const todayDisp = accountingMode === 'actual_billing' ? row.today_actual_usd : row.today_api_usd
              const monthDisp = accountingMode === 'actual_billing' ? row.month_actual_usd : row.month_api_usd
              const dailyCapRatio =
                row.daily_cap_usd && row.daily_cap_usd > 0 ? todayDisp / row.daily_cap_usd : null
              const monthlyCapRatio =
                row.monthly_cap_usd && row.monthly_cap_usd > 0 ? monthDisp / row.monthly_cap_usd : null
              return (
                <article
                  key={id}
                  className="awbBudgetAgentCard"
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
                    <div className="awbBudgetAgentTags">
                      <span className={`awbTag ${isSub ? 'is-info' : 'is-neutral'}`}>
                        {isSub
                          ? row.monthly_fee_usd > 0
                            ? `订阅 ${fmtMoney(row.monthly_fee_usd, currency, fxRate)}/月`
                            : '订阅制'
                          : '按量 API'}
                      </span>
                      {row.subscription_roi != null && (
                        <span
                          className={`awbTag ${row.subscription_roi >= 1 ? 'is-ok' : 'is-warn'} tnum`}
                          title={`本月等效 API 价值 ${fmtMoney(row.month_api_usd, currency, fxRate)} ÷ 月费 ${fmtMoney(row.monthly_fee_usd, currency, fxRate)}`}
                        >
                          回本 {row.subscription_roi.toFixed(1)}×
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="awbBudgetAgentMetrics tnum">
                    <div>
                      <small>今日消耗</small>
                      <strong>{fmtMoney(todayDisp, currency, fxRate, '$0.00')}</strong>
                      <span>{fmtCompact(row.today_tokens)} Token</span>
                    </div>
                    <div>
                      <small>本月累计</small>
                      <strong>{fmtMoney(monthDisp, currency, fxRate, '$0.00')}</strong>
                      <span>{fmtCompact(row.month_tokens)} Token</span>
                    </div>
                  </div>

                  {costAnalytics?.agents?.[id] && (
                    <div className="awbBudgetAgentPeriodBox tnum">
                      <div className="awbBudgetAgentPeriodHead">
                        <span>
                          所选区间（{costAnalytics.range.days} 天）等效{' '}
                          <b>{fmtMoney(costAnalytics.agents[id].api_equivalent_usd, currency, fxRate, '$0.00')}</b>
                        </span>
                        {costAnalytics.agents[id].roi_multiple != null && (
                          <span
                            className={`awbTag ${
                              costAnalytics.agents[id].roi_multiple >= 1 ? 'is-ok' : 'is-warn'
                            }`}
                          >
                            区间回本 {costAnalytics.agents[id].roi_multiple.toFixed(1)}×
                          </span>
                        )}
                      </div>
                      {isSub && costAnalytics.agents[id].subscription_prorated_usd > 0 && (
                        <div className="awbMuted">
                          按天折算订阅费 {fmtMoney(costAnalytics.agents[id].subscription_prorated_usd, currency, fxRate)}
                          {costAnalytics.agents[id].net_savings_usd != null && (
                            <>
                              {' · '}
                              {costAnalytics.agents[id].net_savings_usd >= 0
                                ? `订阅净省 ${fmtMoney(costAnalytics.agents[id].net_savings_usd, currency, fxRate)}`
                                : `高于等效 API ${fmtMoney(Math.abs(costAnalytics.agents[id].net_savings_usd), currency, fxRate)}`}
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {isSub && accountingMode === 'actual_billing' && (
                    <div className="awbBudgetAgentSubNote tnum">
                      <span>本月等效 API 价值：{fmtMoney(row.month_api_usd, currency, fxRate, '$0.00')}</span>
                    </div>
                  )}

                  {(dailyCapRatio != null || monthlyCapRatio != null) && (
                    <div className="awbBudgetAgentCaps tnum">
                      {dailyCapRatio != null && row.daily_cap_usd != null && (
                        <div className="awbBudgetCapItem">
                          <div className="awbBudgetCapHead">
                            <span>
                              日上限 {fmtMoney(row.daily_cap_usd, currency, fxRate)}（
                              {fmtPercent(dailyCapRatio, 0)}）
                            </span>
                            <span className={`awbTag ${statusPillInfo(row.daily_status).cls}`}>
                              {statusPillInfo(row.daily_status).label}
                            </span>
                          </div>
                          <div className="awbBudgetBarTrack">
                            <div
                              className={`awbBudgetBarFill is-${row.daily_status}`}
                              style={{ width: `${Math.min(100, Math.max(0, dailyCapRatio * 100))}%` }}
                            />
                          </div>
                        </div>
                      )}
                      {monthlyCapRatio != null && row.monthly_cap_usd != null && (
                        <div className="awbBudgetCapItem">
                          <div className="awbBudgetCapHead">
                            <span>
                              月上限 {fmtMoney(row.monthly_cap_usd, currency, fxRate)}（
                              {fmtPercent(monthlyCapRatio, 0)}）
                            </span>
                            <span className={`awbTag ${statusPillInfo(row.monthly_status).cls}`}>
                              {statusPillInfo(row.monthly_status).label}
                            </span>
                          </div>
                          <div className="awbBudgetBarTrack">
                            <div
                              className={`awbBudgetBarFill is-${row.monthly_status}`}
                              style={{ width: `${Math.min(100, Math.max(0, monthlyCapRatio * 100))}%` }}
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  <div className="awbBudgetAgentFoot tnum">
                    <span>本月缓存节省</span>
                    <b className="awbOkNum">
                      {fmtMoney(row.month_cache_savings_usd, currency, fxRate, '$0.00')}
                    </b>
                  </div>
                </article>
              )
            })}
          </div>
        </section>
      )}

      {/* Today's Model Cost & Live Pricing Breakdown Table (Budget Tab) */}
      <section className="awbCard" aria-label="今日模型成本与实时单价明细">
        <div className="awbCardHead">
          <div>
            <h3>今日模型成本与实时单价明细</h3>
            <p>
              展示今日实际调用的每个模型、实时每百万 Token 单价（新输入 / 缓存读 / 输出）、生效日期与官方来源；未定价模型支持一键校准
            </p>
          </div>
          <div className="awbHeadBadges">
            <span className="awbPillStatic tnum">
              今日 {fmt(budget?.today_models?.length || 0)} 项调用组合
            </span>
          </div>
        </div>

        {!budget || budget.today_models.length === 0 ? (
          <div className="awbEmptyState">
            {loading ? '正在读取今日模型消耗与单价…' : '今日暂无模型调用记录'}
          </div>
        ) : (
          <div className="awbTableWrap">
            <table className="awbTable">
              <thead>
                <tr>
                  <th>平台 / 模型</th>
                  <th className="num">调用 / Token</th>
                  <th className="num">实时单价 ($/1M · 新输入/缓存读/输出)</th>
                  <th>生效与官方来源</th>
                  <th className="num">今日花费 / 占比</th>
                  <th className="num">操作</th>
                </tr>
              </thead>
              <tbody>
                {budget.today_models.map(row => {
                  const meta = getAgentMeta(row.agent)
                  const share =
                    row.estimated_spend_usd != null && todayModelsTotalSpend > 0
                      ? row.estimated_spend_usd / todayModelsTotalSpend
                      : null
                  const url = safeHref(row.rate?.source_url)
                  const hasLongCtx =
                    row.long_context_requests > 0 ||
                    (row.rate?.long_context_threshold != null && row.rate.long_context_threshold > 0)
                  return (
                    <tr key={`${row.agent}:${row.model}`}>
                      <td>
                        <div className="awbBudgetModelCell">
                          <span
                            className="awbAgentChip"
                            style={{ background: meta.soft, color: meta.ink }}
                          >
                            <i style={{ background: meta.color }} />
                            {meta.label}
                          </span>
                          <div className="awbBudgetModelMeta">
                            <span className="mono awbModelNameCell">{row.model}</span>
                            <div className="awbBudgetBadgesInline">
                              {row.rate?.tier && (
                                <span className="awbPrecisionPill">{row.rate.tier}</span>
                              )}
                              {row.rate?.locked && (
                                <span className="awbTag is-info" title="手动锁定单价，自动同步不会覆盖">
                                  已锁定
                                </span>
                              )}
                              {hasLongCtx && (
                                <span
                                  className={`awbTag ${row.long_context_requests > 0 ? 'is-warn' : 'is-neutral'} tnum`}
                                  title={
                                    row.rate?.long_context_threshold
                                      ? `长上下文阶梯阈值 >${fmtCompact(row.rate.long_context_threshold)} Token`
                                      : '触发长上下文阶梯计价'
                                  }
                                >
                                  {row.long_context_requests > 0
                                    ? `长上下文 ${fmt(row.long_context_requests)} 次`
                                    : `>${fmtCompact(row.rate?.long_context_threshold)} 阶梯`}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="num tnum">
                        <div>
                          <strong>{fmtCompact(row.total_tokens)}</strong>
                        </div>
                        <small className="awbMutedText">{fmt(row.requests)} 次调用</small>
                      </td>
                      <td className="num tnum mono">
                        {row.priced && row.rate ? (
                          <div>
                            <div>
                              {fmtPer1M(row.rate.input_per_1m)} / {fmtPer1M(row.rate.cached_input_per_1m)} /{' '}
                              {fmtPer1M(row.rate.output_per_1m)}
                            </div>
                            {row.rate.long_context_threshold != null &&
                              row.rate.long_context_input_per_1m != null && (
                                <small className="awbMutedText">
                                  &gt;{fmtCompact(row.rate.long_context_threshold)}:{' '}
                                  {fmtPer1M(row.rate.long_context_input_per_1m)} /{' '}
                                  {fmtPer1M(row.rate.long_context_output_per_1m)}
                                </small>
                              )}
                          </div>
                        ) : (
                          <span className="awbTag is-warn">未登记单价</span>
                        )}
                      </td>
                      <td className="tnum">
                        {row.rate ? (
                          <div className="awbSourceCell">
                            <span>{row.rate.effective_from || '默认基线'}</span>
                            <small>
                              {url ? (
                                <a
                                  href={url}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="awbSourceLink"
                                >
                                  {row.rate.source || '官方文档'} ↗
                                </a>
                              ) : (
                                <span className="awbMutedText">{row.rate.source || '本地定价表'}</span>
                              )}
                            </small>
                          </div>
                        ) : (
                          <span className="awbMutedText">—</span>
                        )}
                      </td>
                      <td className="num tnum">
                        {row.priced ? (
                          <div>
                            <strong>{fmtMoney(row.estimated_spend_usd, currency, fxRate)}</strong>
                            <div className="awbMutedText">
                              {share != null ? `占比 ${fmtPercent(share)}` : ''}
                              {row.cache_savings_usd != null && row.cache_savings_usd > 0
                                ? ` · 省 ${fmtMoney(row.cache_savings_usd, currency, fxRate)}`
                                : ''}
                            </div>
                          </div>
                        ) : (
                          <span className="awbMutedText">不计入</span>
                        )}
                      </td>
                      <td className="num">
                        {row.priced ? (
                          <button
                            type="button"
                            className="awbLinkBtn"
                            onClick={() => openRateEditor(row.model, row.rate, false)}
                          >
                            编辑/锁定
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="awbBtnSecondary awbBtnSm"
                            onClick={() => openRateEditor(row.model, null, false)}
                          >
                            一键校准单价
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
        </>
      )}

      {/* Sub-tab 3: Full Pricing Catalog & Online Calibration Panel */}
      {subTab === 'pricing' && (
        <>
          <section className="awbCard" aria-label="全量模型定价目录与在线校准">
        <div className="awbCardHead">
          <div>
            <h3>全量模型定价目录 &amp; 在线校准</h3>
            <p className="tnum">
              {pricing
                ? `已登记 ${fmt(pricing.models.length)} 个模型 · 未定价底库模型 ${fmt(pricing.unpriced_db_models.length)} 个 · 汇率更新于 ${formatTimeShort(pricing.fx_synced_at)}`
                : pricingLoading
                  ? '正在加载模型定价目录…'
                  : '点击刷新获取完整定价目录'}
            </p>
          </div>
          <div className="awbHeadBadges">
            <button
              type="button"
              className="awbBtnSecondary awbBtnSm"
              onClick={() => openRateEditor('', null, true)}
            >
              + 新增模型单价
            </button>
            <button
              type="button"
              className="awbBtnGhost awbBtnSm"
              onClick={onRefresh}
            >
              刷新目录
            </button>
          </div>
        </div>

        {/* Manual Rate Calibration Editor Panel */}
        {rateEditor && (
          <div ref={editorSectionRef} className="awbRateEditorPanel" role="region" aria-label="单价在线校准表单">
            <div className="awbRateEditorHead">
              <div>
                <strong>
                  {rateEditor.isNew
                    ? '新增自定义模型单价'
                    : `校准模型单价：${rateEditor.model}`}
                </strong>
                <span className="awbMutedText">
                  单价单位均为 USD / 百万 Token（1M）；保存后立即生效并重算全站费用
                </span>
              </div>
              <button
                type="button"
                className="awbIconBtn"
                onClick={() => setRateEditor(null)}
                aria-label="关闭校准面板"
              >
                ×
              </button>
            </div>

            <form className="awbBudgetForm" onSubmit={e => void handleSubmitRate(e)}>
              <div className="awbRateEditorGrid">
                <label className="awbField awbFieldSpan2">
                  <span>模型名称</span>
                  <input
                    type="text"
                    className="mono"
                    readOnly={!rateEditor.isNew}
                    placeholder="例如：gemini-2.5-pro 或 deepseek-r1"
                    value={rateEditor.model}
                    onChange={e =>
                      setRateEditor(r => (r ? { ...r, model: e.target.value } : r))
                    }
                  />
                </label>

                <label className="awbField">
                  <span>新输入单价 ($/1M)</span>
                  <input
                    type="number"
                    step="0.0001"
                    min="0"
                    required
                    value={rateEditor.input_per_1m}
                    onChange={e =>
                      setRateEditor(r => (r ? { ...r, input_per_1m: e.target.value } : r))
                    }
                  />
                </label>

                <label className="awbField">
                  <span>缓存读单价 ($/1M)</span>
                  <input
                    type="number"
                    step="0.0001"
                    min="0"
                    value={rateEditor.cached_input_per_1m}
                    onChange={e =>
                      setRateEditor(r => (r ? { ...r, cached_input_per_1m: e.target.value } : r))
                    }
                  />
                </label>

                <label className="awbField">
                  <span>缓存写单价 ($/1M)</span>
                  <input
                    type="number"
                    step="0.0001"
                    min="0"
                    value={rateEditor.cache_write_per_1m}
                    onChange={e =>
                      setRateEditor(r => (r ? { ...r, cache_write_per_1m: e.target.value } : r))
                    }
                  />
                </label>

                <label className="awbField">
                  <span>输出单价 ($/1M)</span>
                  <input
                    type="number"
                    step="0.0001"
                    min="0"
                    required
                    value={rateEditor.output_per_1m}
                    onChange={e =>
                      setRateEditor(r => (r ? { ...r, output_per_1m: e.target.value } : r))
                    }
                  />
                </label>

                <label className="awbField">
                  <span>模型分级 (tier)</span>
                  <input
                    type="text"
                    placeholder="flagship / standard / custom"
                    value={rateEditor.tier}
                    onChange={e =>
                      setRateEditor(r => (r ? { ...r, tier: e.target.value } : r))
                    }
                  />
                </label>

                <label className="awbField">
                  <span>生效日期 (effective_from)</span>
                  <input
                    type="date"
                    value={rateEditor.effective_from}
                    onChange={e =>
                      setRateEditor(r => (r ? { ...r, effective_from: e.target.value } : r))
                    }
                  />
                </label>

                <label className="awbField">
                  <span>长上下文阈值 (Tokens，可选)</span>
                  <input
                    type="number"
                    step="1000"
                    min="0"
                    placeholder="如 200000"
                    value={rateEditor.long_context_threshold}
                    onChange={e =>
                      setRateEditor(r =>
                        r ? { ...r, long_context_threshold: e.target.value } : r,
                      )
                    }
                  />
                </label>

                <label className="awbField">
                  <span>长上下文输入 ($/1M，可选)</span>
                  <input
                    type="number"
                    step="0.0001"
                    min="0"
                    placeholder="留空不启用"
                    value={rateEditor.long_context_input_per_1m}
                    onChange={e =>
                      setRateEditor(r =>
                        r ? { ...r, long_context_input_per_1m: e.target.value } : r,
                      )
                    }
                  />
                </label>

                <label className="awbField">
                  <span>长上下文输出 ($/1M，可选)</span>
                  <input
                    type="number"
                    step="0.0001"
                    min="0"
                    placeholder="留空不启用"
                    value={rateEditor.long_context_output_per_1m}
                    onChange={e =>
                      setRateEditor(r =>
                        r ? { ...r, long_context_output_per_1m: e.target.value } : r,
                      )
                    }
                  />
                </label>
              </div>

              <label className="awbCheckboxRow">
                <input
                  type="checkbox"
                  checked={rateEditor.locked}
                  onChange={e =>
                    setRateEditor(r => (r ? { ...r, locked: e.target.checked } : r))
                  }
                />
                <span>锁定此单价（防止每日自动同步或手动“立即同步官网定价”覆盖）</span>
              </label>

              {rateEditorError && (
                <div className="awbCallout is-err" role="alert">
                  {rateEditorError}
                </div>
              )}

              <div className="awbFormActions">
                {rateEditor.isExistingEntry && !rateEditor.isNew && (
                  <button
                    type="button"
                    className="awbBtnDangerGhost"
                    disabled={savingRate}
                    onClick={() => void handleDeleteRate(rateEditor.model)}
                    style={{ marginRight: 'auto' }}
                  >
                    删除此条目
                  </button>
                )}
                <button
                  type="button"
                  className="awbBtnSecondary"
                  onClick={() => setRateEditor(null)}
                >
                  取消
                </button>
                <button type="submit" className="awbBtnPrimary" disabled={savingRate}>
                  {savingRate ? '保存中…' : rateEditor.locked ? '保存并锁定' : '保存单价'}
                </button>
              </div>
            </form>
          </div>
        )}

        {/* Search & Filter Toolbar */}
        <div className="awbCatalogToolbar">
          <input
            type="search"
            className="awbCatalogSearch"
            placeholder="搜索模型名、分级、来源或规范 ID…"
            value={catalogSearch}
            onChange={e => setCatalogSearch(e.target.value)}
            aria-label="搜索定价目录"
          />
          <div className="awbCatalogFilters">
            <button
              type="button"
              className={`awbPill${onlyUnpriced ? ' is-active' : ''}`}
              aria-pressed={onlyUnpriced}
              onClick={() => setOnlyUnpriced(v => !v)}
            >
              仅看未定价
              {pricing && (
                <em className="tnum">{fmt(pricing.unpriced_db_models.length)}</em>
              )}
            </button>
            <button
              type="button"
              className={`awbPill${onlyInDb ? ' is-active' : ''}`}
              aria-pressed={onlyInDb}
              onClick={() => setOnlyInDb(v => !v)}
            >
              仅看底库活跃
            </button>
            <span className="awbMutedText tnum">
              显示 {fmt(filteredCatalogRows.length)} 项
            </span>
          </div>
        </div>

        {/* Catalog Table */}
        {pricingLoading && !pricing ? (
          <div className="awbEmptyState">正在读取模型定价目录…</div>
        ) : filteredCatalogRows.length === 0 ? (
          <div className="awbEmptyState">没有符合当前筛选条件的模型条目</div>
        ) : (
          <div className="awbTableWrap">
            <table className="awbTable awbTableCompact">
              <thead>
                <tr>
                  <th>模型名称</th>
                  <th>分级 / 状态</th>
                  <th className="num">新输入</th>
                  <th className="num">缓存读</th>
                  <th className="num">缓存写</th>
                  <th className="num">输出</th>
                  <th className="num">长上下文阶梯</th>
                  <th>生效日期</th>
                  <th>来源</th>
                  <th className="num">操作</th>
                </tr>
              </thead>
              <tbody>
                {filteredCatalogRows.map(row => {
                  const e = row.entry
                  const url = safeHref(e?.source_url)
                  return (
                    <tr key={row.model}>
                      <td>
                        <div className="awbCatalogModelCell">
                          <span className="mono awbModelNameCell">{row.model}</span>
                          {row.in_db && (
                            <span className="awbTag is-ok" title="当前底库中存在该模型用量记录">
                              底库活跃
                            </span>
                          )}
                          {e?.locked && (
                            <span className="awbTag is-info" title="手动锁定单价">
                              锁定
                            </span>
                          )}
                        </div>
                      </td>
                      <td>
                        {row.priced ? (
                          <span className="awbPrecisionPill">{e?.tier || 'standard'}</span>
                        ) : (
                          <span className="awbTag is-warn">未定价</span>
                        )}
                      </td>
                      <td className="num tnum mono">{row.priced ? fmtPer1M(e?.input_per_1m) : '—'}</td>
                      <td className="num tnum mono">
                        {row.priced ? fmtPer1M(e?.cached_input_per_1m) : '—'}
                      </td>
                      <td className="num tnum mono">
                        {row.priced ? fmtPer1M(e?.cache_write_per_1m) : '—'}
                      </td>
                      <td className="num tnum mono">{row.priced ? fmtPer1M(e?.output_per_1m) : '—'}</td>
                      <td className="num tnum mono awbMutedCell">
                        {e?.long_context_threshold != null && e.long_context_threshold > 0
                          ? `>${fmtCompact(e.long_context_threshold)}: ${fmtPer1M(e.long_context_input_per_1m)}/${fmtPer1M(e.long_context_output_per_1m)}`
                          : '—'}
                      </td>
                      <td className="tnum awbMutedCell">{e?.effective_from || '—'}</td>
                      <td>
                        {url ? (
                          <a
                            href={url}
                            target="_blank"
                            rel="noreferrer"
                            className="awbSourceLink"
                          >
                            {e?.source || '官方'} ↗
                          </a>
                        ) : (
                          <span className="awbMutedText">{e?.source || (row.priced ? '本地' : '—')}</span>
                        )}
                      </td>
                      <td className="num">
                        <button
                          type="button"
                          className={row.priced ? 'awbLinkBtn' : 'awbBtnSecondary awbBtnSm'}
                          onClick={() => openRateEditor(row.model, e, false)}
                        >
                          {row.priced ? '编辑/锁定' : '校准单价'}
                        </button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        {pricing?.note && <p className="awbFinePrint" style={{ marginTop: 10 }}>{pricing.note}</p>}
      </section>

      {/* Historical Pricing Snapshots Drawer */}
      <details className="awbProvenanceDrawer">
        <summary>
          <div className="awbProvSummaryLeft">
            <strong>历史调价生效快照（按当时定价回溯核算）</strong>
            <span className="tnum">
              共 {fmt(pricing?.history?.length || 0)} 条生效日期快照 · 调价后不篡改历史日期的既往成本
            </span>
          </div>
          <div className="awbProvSummaryRight">
            <span className="awbTag is-info tnum">Schema v{pricing?.schema_version || 2}</span>
          </div>
        </summary>
        <div className="awbProvBody">
          {!pricing?.history?.length ? (
            <p className="awbMutedText">
              暂无历史调价快照。首次同步官网定价或手动修改单价后，系统会自动按生效日期留档快照。
            </p>
          ) : (
            <div className="awbHistoryList">
              {[...pricing.history].reverse().map((snap, idx) => {
                const modelEntries = Object.entries(snap.models || {})
                return (
                  <details
                    key={`${snap.effective_from}:${snap.synced_at || idx}`}
                    className="awbHistoryItem"
                    open={idx === 0}
                  >
                    <summary>
                      <span className="tnum">
                        <strong>生效日 {snap.effective_from}</strong>
                        {snap.source ? ` · 来源：${snap.source}` : ''}
                      </span>
                      <span className="awbMutedText tnum">
                        {fmt(modelEntries.length)} 个模型
                        {snap.synced_at ? ` · 记录于 ${formatDateTime(snap.synced_at)}` : ''}
                      </span>
                    </summary>
                    <div className="awbTableWrap" style={{ marginTop: 8 }}>
                      <table className="awbTable awbTableCompact">
                        <thead>
                          <tr>
                            <th>模型</th>
                            <th className="num">新输入 ($/1M)</th>
                            <th className="num">缓存读 ($/1M)</th>
                            <th className="num">缓存写 ($/1M)</th>
                            <th className="num">输出 ($/1M)</th>
                            <th>来源</th>
                          </tr>
                        </thead>
                        <tbody>
                          {modelEntries.map(([mName, rate]) => (
                            <tr key={mName}>
                              <td className="mono">{mName}</td>
                              <td className="num tnum mono">{fmtPer1M(rate.input_per_1m)}</td>
                              <td className="num tnum mono">{fmtPer1M(rate.cached_input_per_1m)}</td>
                              <td className="num tnum mono">{fmtPer1M(rate.cache_write_per_1m)}</td>
                              <td className="num tnum mono">{fmtPer1M(rate.output_per_1m)}</td>
                              <td className="awbMutedCell">{rate.source || snap.source || '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </details>
                )
              })}
            </div>
          )}
        </div>
      </details>
        </>
      )}
    </div>
  )
}
