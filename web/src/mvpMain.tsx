import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './styles/tokens.css'
import './styles/dashboard.css'
import { statusIcon } from './BackgroundStatus'
import {
  DEFAULT_TZ,
  applyTheme,
  dayOf,
  del,
  get,
  initialDashboardRange,
  initialTheme,
  isAbortError,
  periodBounds,
  post,
  put,
  saveDashboardRange,
  shiftDay,
  today,
  yearStart,
  type ThemeMode,
} from './api'
import { swrCache } from './cache'

applyTheme(initialTheme())
import { BudgetPricingSection } from './components/BudgetPricingSection'
import { ModelIntelligenceSection } from './components/ModelIntelligenceSection'
import { OverviewSection } from './components/OverviewSection'
import { SessionExplorerSection } from './components/SessionExplorerSection'
import { TopBar } from './components/TopBar'
import {
  orderedAgents,
  type Activity,
  type Agent,
  type ArchiveStatus,
  type BudgetAlertLevel,
  type BudgetConfig,
  type BudgetStatus,
  type CostAnalytics,
  type DashboardTab,
  type Freshness,
  type HeatView,
  type ManualRatePayload,
  type ModelReportData,
  type Overview,
  type PricingCatalog,
  type PricingSyncResult,
  type ProjectionMeta,
  type ReportModel,
  type SessionCounts,
  type SessionJumpTarget,
  type UpdateStatus,
  type Usage,
} from './types'

function detectPreset(start: string, end: string): string {
  const t = today()
  if (end === t) {
    if (start === t) return '1'
    if (start === shiftDay(t, -6)) return '7'
    if (start === shiftDay(t, -14)) return '15'
    if (start === shiftDay(t, -29)) return '30'
    if (start === yearStart()) return 'year'
  }
  return 'custom'
}

function App() {
  const [csrf, setCsrf] = useState('')
  const [desktopMode, setDesktopMode] = useState(false)
  const [stopped, setStopped] = useState(false)
  const [error, setError] = useState('')
  const [activeTab, setActiveTab] = useState<DashboardTab>('overview')
  const [theme, setTheme] = useState<ThemeMode>(() => initialTheme())

  useEffect(() => {
    applyTheme(theme)
  }, [theme])

  // Core global filter state
  const [initialStart, initialEnd] = useMemo(() => initialDashboardRange(), [])
  const [start, setStart] = useState(initialStart)
  const [end, setEnd] = useState(initialEnd)
  const [preset, setPreset] = useState(() => detectPreset(initialStart, initialEnd))
  const [heatView, setHeatView] = useState<HeatView>('custom')
  const [heatMetric, setHeatMetric] = useState<'token' | 'time'>('token')
  const [runtimeExpanded, setRuntimeExpanded] = useState(false)
  const [previousRange, setPreviousRange] = useState<[string, string] | null>(null)
  const [deviceId, setDeviceId] = useState('')
  const [agent, setAgent] = useState<Agent | ''>('')
  const [model, setModel] = useState('')
  const [modelChoices, setModelChoices] = useState<string[]>([])
  const [tick, setTick] = useState(0)

  // Data slices (retained across transitions for zero-flash SWR rendering)
  const [usage, setUsage] = useState<Usage | null>(null)
  const [report, setReport] = useState<ModelReportData | null>(null)
  const [projectionMeta, setProjectionMeta] = useState<ProjectionMeta | null>(null)
  const [loading, setLoading] = useState(false)
  const [refreshing, setRefreshing] = useState(false)

  const [sessionCounts, setSessionCounts] = useState<SessionCounts | null>(null)
  const [activity, setActivity] = useState<Activity | null>(null)
  const [activityLoading, setActivityLoading] = useState(false)
  const [activityError, setActivityError] = useState('')

  const [freshness, setFreshness] = useState<Freshness | null>(null)
  const [reconnecting, setReconnecting] = useState(false)
  const [archiveStatus, setArchiveStatus] = useState<ArchiveStatus | null>(null)
  const [update, setUpdate] = useState<UpdateStatus | null>(null)
  const [syncRootInput, setSyncRootInput] = useState('')
  const [syncMessage, setSyncMessage] = useState('')

  const [sessionBadgeCount, setSessionBadgeCount] = useState<number | undefined>(undefined)
  const [sessionJump, setSessionJump] = useState<SessionJumpTarget | null>(null)

  // Budget & Pricing state
  const [budgetStatus, setBudgetStatus] = useState<BudgetStatus | null>(null)
  const [budgetLoading, setBudgetLoading] = useState(false)
  const [costAnalytics, setCostAnalytics] = useState<CostAnalytics | null>(null)
  const [costLoading, setCostLoading] = useState(false)
  const [pricingCatalog, setPricingCatalog] = useState<PricingCatalog | null>(null)
  const [pricingLoading, setPricingLoading] = useState(false)
  const [pricingSyncing, setPricingSyncing] = useState(false)
  const [savingBudgetConfig, setSavingBudgetConfig] = useState(false)
  const [savingManualRate, setSavingManualRate] = useState(false)
  const [pricingSyncResult, setPricingSyncResult] = useState<PricingSyncResult | null>(null)
  const [budgetActionMsg, setBudgetActionMsg] = useState('')
  const [budgetActionErr, setBudgetActionErr] = useState('')

  const projectionRevRef = useRef('')

  const invalidRange = !start || !end || start > end

  // Dynamically discover agents from backend responses so new agents (e.g. Antigravity)
  // appear seamlessly without risking HTTP 422 before backend activation.
  const activeAgents = useMemo(() => {
    const keys = [
      ...Object.keys(usage?.sources || {}),
      ...Object.keys(activity?.by_agent || {}),
    ]
    return keys.length > 0 ? orderedAgents(keys) : ['hermes', 'codex', 'claude']
  }, [usage?.sources, activity?.by_agent])

  useEffect(() => {
    if (!invalidRange) saveDashboardRange(start, end)
  }, [start, end, invalidRange])

  // Auth handshake
  useEffect(() => {
    get<{ csrf: string; desktop_mode: boolean }>('/auth/me')
      .then(res => {
        setCsrf(res.csrf)
        setDesktopMode(res.desktop_mode)
      })
      .catch(() => setError('无法连接工作台，请重新连接。无需密码。'))
  }, [])

  // Freshness 10s polling with smooth reconnection resilience + today-only 60s auto-refresh
  useEffect(() => {
    if (!csrf) return
    let cancelled = false
    let previous = ''
    let dirty = false
    let consecutiveFailures = 0
    let lastRefresh = Date.now()

    const readFreshness = () => {
      if (document.hidden) return
      const params = deviceId ? `?device_id=${encodeURIComponent(deviceId)}` : ''
      get<Freshness>(`/v1/mvp/freshness${params}`, undefined, { retries: 1 })
        .then(res => {
          if (cancelled) return
          consecutiveFailures = 0
          setReconnecting(false)
          setFreshness(res)
          const stamp = res.latest_received_message_at || ''
          if (previous && stamp !== previous) {
            dirty = true
            swrCache.markAllStale()
          }
          // Never restart expensive multi-day/all-history queries on an automatic timer.
          if (
            dirty &&
            start === today() &&
            end === today() &&
            Date.now() - lastRefresh >= 60000
          ) {
            setTick(v => v + 1)
            lastRefresh = Date.now()
            dirty = false
          }
          previous = stamp
        })
        .catch(() => {
          if (cancelled) return
          consecutiveFailures += 1
          // Single transient hiccup keeps last known freshness quietly;
          // show gentle amber reconnecting badge only after 2 consecutive failures.
          if (consecutiveFailures >= 2) {
            setReconnecting(true)
          }
        })
    }

    readFreshness()
    const timer = window.setInterval(readFreshness, 10000)
    document.addEventListener('visibilitychange', readFreshness)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', readFreshness)
    }
  }, [csrf, deviceId, start, end])

  // Archive status
  useEffect(() => {
    if (!csrf) return
    get<ArchiveStatus>('/v1/archive/status')
      .then(res => {
        setArchiveStatus(res)
        setSyncRootInput(res.sync_root || '')
      })
      .catch(e => {
        if (!isAbortError(e)) setError(`底库读取失败：${String(e)}`)
      })
  }, [csrf, tick])

  // Desktop updater check & polling
  useEffect(() => {
    if (!csrf || !desktopMode) return
    let cancelled = false
    get<UpdateStatus>('/v1/local/update?check=true')
      .then(res => {
        if (!cancelled) setUpdate(res)
      })
      .catch(e => {
        if (!cancelled) {
          setUpdate({
            available: true,
            current_version: '',
            state: 'error',
            latest_version: null,
            progress: 0,
            error: String(e),
          })
        }
      })
    return () => {
      cancelled = true
    }
  }, [csrf, desktopMode])

  useEffect(() => {
    if (update?.state !== 'downloading' && update?.state !== 'installing') return
    const timer = window.setInterval(async () => {
      try {
        const ready = await get<{ app_version: string }>('/health/ready', undefined, { retries: 0 })
        if (update.latest_version && ready.app_version === update.latest_version) {
          window.location.reload()
          return
        }
        setUpdate(await get<UpdateStatus>('/v1/local/update', undefined, { retries: 0 }))
      } catch {
        // Expected while installer restarts server.
      }
    }, 2000)
    return () => window.clearInterval(timer)
  }, [update?.state, update?.latest_version])

  // Overview + Model Report fetch (SWR cached + non-destructive 503 retry)
  useEffect(() => {
    if (!csrf || invalidRange) return
    const params = new URLSearchParams({
      day: start,
      through: end,
      tz: DEFAULT_TZ,
      heatmap_view: heatView,
    })
    if (agent) params.set('agent', agent)
    if (model) params.set('model', model)
    if (deviceId) params.set('device_id', deviceId)

    const url = `/v1/mvp/overview?${params}`
    const cacheVersion = `${tick}:${projectionRevRef.current}`
    const cached = swrCache.get<Overview>(url)

    if (cached) {
      setUsage(cached.data.usage)
      setReport(cached.data.report)
      setProjectionMeta(cached.data.projection)
      setError('')
      if (!model) {
        const unique = Array.from(new Set(cached.data.usage.models.map(m => m.model))).sort()
        setModelChoices(unique)
      }
      if (swrCache.isFresh(cached, cacheVersion, 30_000)) {
        setLoading(false)
        return
      }
    }

    let cancelled = false
    let timer: number | undefined
    let attempts = 0
    const controller = new AbortController()
    setLoading(true)

    const fetchOverview = () => {
      attempts += 1
      get<Overview>(url, controller.signal)
        .then(res => {
          if (cancelled) return
          const nextRev = `${res.projection.generation}.${res.projection.revision}`
          if (projectionRevRef.current && projectionRevRef.current !== nextRev) {
            swrCache.markAllStale()
          }
          projectionRevRef.current = nextRev
          swrCache.set(url, res, `${tick}:${nextRev}`)
          setUsage(res.usage)
          setReport(res.report)
          setProjectionMeta(res.projection)
          setError('')
          setLoading(false)
          if (!model) {
            const unique = Array.from(new Set(res.usage.models.map(m => m.model))).sort()
            setModelChoices(unique)
          }
        })
        .catch(e => {
          if (cancelled || isAbortError(e, controller.signal)) return
          const msg = String(e)
          const retryable =
            msg.includes('projection_initializing') ||
            msg.includes('query_busy') ||
            msg.includes('query_budget_exceeded')
          if (retryable && attempts < 5 && !document.hidden) {
            setError('统计投影正在初始化或更新中，已有结果不会被清空，2 秒后自动重试…')
            timer = window.setTimeout(fetchOverview, 2000)
            return
          }
          setError(`统计读取暂不可用：${msg}`)
          setLoading(false)
        })
    }

    fetchOverview()
    return () => {
      cancelled = true
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [csrf, start, end, agent, model, deviceId, heatView, tick, invalidRange])

  // Session counts (for Overview KPI #4, SWR cached)
  useEffect(() => {
    if (!csrf || invalidRange) return
    const params = new URLSearchParams({ day: start, through: end, tz: DEFAULT_TZ })
    if (agent) params.set('agent', agent)
    if (deviceId) params.set('device_id', deviceId)

    const url = `/v1/mvp/session-counts?${params}`
    const cacheVersion = String(tick)
    const cached = swrCache.get<SessionCounts>(url)
    if (cached) {
      setSessionCounts(cached.data)
      if (swrCache.isFresh(cached, cacheVersion, 30_000)) return
    }

    let cancelled = false
    const controller = new AbortController()
    get<SessionCounts>(url, controller.signal)
      .then(res => {
        if (!cancelled) {
          swrCache.set(url, res, cacheVersion)
          setSessionCounts(res)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [csrf, start, end, agent, deviceId, tick, invalidRange])

  // Lazy-load /v1/mvp/activity ONLY when Overview's Runtime mode or Runtime Detail Strip is open (SWR cached)
  useEffect(() => {
    const needActivity =
      activeTab === 'overview' && (heatMetric === 'time' || runtimeExpanded)
    if (!csrf || invalidRange || !needActivity) return

    const todayStr = today()
    const focus = todayStr >= start && todayStr <= end ? todayStr : start
    const params = new URLSearchParams({
      day: start,
      through: end,
      tz: DEFAULT_TZ,
      heatmap_view: heatView,
      focus_day: focus,
    })
    if (agent) params.set('agent', agent)
    if (deviceId) params.set('device_id', deviceId)

    const url = `/v1/mvp/activity?${params}`
    const cacheVersion = String(tick)
    const cached = swrCache.get<Activity>(url)
    if (cached) {
      setActivity(cached.data)
      setActivityError('')
      if (swrCache.isFresh(cached, cacheVersion, 30_000)) {
        setActivityLoading(false)
        return
      }
    }

    let cancelled = false
    const controller = new AbortController()
    setActivityLoading(true)
    setActivityError('')
    get<Activity>(url, controller.signal)
      .then(res => {
        if (!cancelled) {
          swrCache.set(url, res, cacheVersion)
          setActivity(res)
          setActivityError('')
        }
      })
      .catch(e => {
        if (!cancelled && !isAbortError(e, controller.signal)) {
          setActivityError(`运行时长读取失败：${String(e)}`)
        }
      })
      .finally(() => {
        if (!cancelled) setActivityLoading(false)
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [csrf, start, end, heatView, agent, deviceId, tick, invalidRange, activeTab, heatMetric, runtimeExpanded])

  // Budget status fetch (used by TopBar alert badge, Overview strip, and Budget tab)
  useEffect(() => {
    if (!csrf) return
    const params = new URLSearchParams({
      day: today(),
      tz: DEFAULT_TZ,
    })
    if (deviceId) params.set('device_id', deviceId)

    const url = `/v1/mvp/budget?${params}`
    const cacheVersion = String(tick)
    const cached = swrCache.get<BudgetStatus>(url)
    if (cached) {
      setBudgetStatus(cached.data)
      if (swrCache.isFresh(cached, cacheVersion, 30_000)) {
        setBudgetLoading(false)
        return
      }
    }

    let cancelled = false
    const controller = new AbortController()
    setBudgetLoading(true)
    get<BudgetStatus>(url, controller.signal)
      .then(res => {
        if (!cancelled) {
          swrCache.set(url, res, cacheVersion)
          setBudgetStatus(res)
        }
      })
      .catch(e => {
        if (!cancelled && !isAbortError(e, controller.signal) && activeTab === 'budget') {
          setBudgetActionErr(`预算核算读取失败：${String(e)}`)
        }
      })
      .finally(() => {
        if (!cancelled) setBudgetLoading(false)
      })

    return () => {
      cancelled = true
      controller.abort()
    }
  }, [csrf, deviceId, tick, activeTab])

  // Period-scoped FinOps Cost Analytics fetch (responds to TopBar range/agent/model/device)
  useEffect(() => {
    if (!csrf || activeTab !== 'budget' || invalidRange) return
    const params = new URLSearchParams({
      day: start,
      through: end,
      tz: DEFAULT_TZ,
    })
    if (agent) params.set('agent', agent)
    if (model) params.set('model', model)
    if (deviceId) params.set('device_id', deviceId)

    const url = `/v1/mvp/cost/analytics?${params}`
    const cacheVersion = String(tick)
    const cached = swrCache.get<CostAnalytics>(url)
    if (cached) {
      setCostAnalytics(cached.data)
      if (swrCache.isFresh(cached, cacheVersion, 30_000)) {
        setCostLoading(false)
        return
      }
    }

    let cancelled = false
    const controller = new AbortController()
    setCostLoading(true)
    get<CostAnalytics>(url, controller.signal)
      .then(res => {
        if (!cancelled) {
          swrCache.set(url, res, cacheVersion)
          setCostAnalytics(res)
        }
      })
      .catch(e => {
        if (!cancelled && !isAbortError(e, controller.signal)) {
          setBudgetActionErr(`区间成本分析读取失败：${String(e)}`)
        }
      })
      .finally(() => {
        if (!cancelled) setCostLoading(false)
      })

    return () => {
      cancelled = true
      controller.abort()
    }
  }, [csrf, activeTab, start, end, agent, model, deviceId, tick, invalidRange])

  // Pricing catalog fetch (loaded when Budget & Pricing tab is open)
  useEffect(() => {
    if (!csrf || activeTab !== 'budget') return
    const url = '/v1/mvp/pricing'
    const cacheVersion = String(tick)
    const cached = swrCache.get<PricingCatalog>(url)
    if (cached) {
      setPricingCatalog(cached.data)
      if (swrCache.isFresh(cached, cacheVersion, 30_000)) {
        setPricingLoading(false)
        return
      }
    }

    let cancelled = false
    const controller = new AbortController()
    setPricingLoading(true)
    get<PricingCatalog>(url, controller.signal)
      .then(res => {
        if (!cancelled) {
          swrCache.set(url, res, cacheVersion)
          setPricingCatalog(res)
        }
      })
      .catch(e => {
        if (!cancelled && !isAbortError(e, controller.signal)) {
          setBudgetActionErr(`定价目录读取失败：${String(e)}`)
        }
      })
      .finally(() => {
        if (!cancelled) setPricingLoading(false)
      })

    return () => {
      cancelled = true
      controller.abort()
    }
  }, [csrf, activeTab, tick])

  const budgetAlertLevel = useMemo<BudgetAlertLevel | null>(() => {
    const alerts = budgetStatus?.alerts
    if (!alerts || alerts.length === 0) return null
    if (alerts.some(a => a.level === 'exceeded')) return 'exceeded'
    if (alerts.some(a => a.level === 'critical')) return 'critical'
    if (alerts.some(a => a.level === 'warn')) return 'warn'
    return null
  }, [budgetStatus?.alerts])

  // Handlers
  function chooseRange(days: number) {
    setPreviousRange(null)
    setPreset(String(days))
    setHeatView(days === 1 ? 'day' : 'custom')
    setStart(shiftDay(today(), 1 - days))
    setEnd(today())
  }

  function chooseYear() {
    setPreviousRange(null)
    setPreset('year')
    setHeatView('year')
    setStart(yearStart())
    setEnd(today())
  }

  function allHistory() {
    setPreviousRange(null)
    const earliest = Object.values(usage?.sources || {})
      .map(s => s.earliest)
      .filter((x): x is string => !!x)
      .sort()[0]
    setStart(earliest ? dayOf(earliest) : '2026-01-01')
    setEnd(today())
    setPreset('all')
    setHeatView('custom')
  }

  function selectHeatView(view: Exclude<HeatView, 'custom'>, anchor?: string) {
    const t = today()
    const chosen = anchor || (start > t ? start : start <= t && end >= t ? t : end)
    const [from, to] = periodBounds(view, chosen)
    setStart(from)
    setEnd(to)
    setPreset('heat')
    setHeatView(view)
  }

  function handleHeatMetricChange(metric: 'token' | 'time') {
    setHeatMetric(metric)
    if (metric === 'time') {
      setRuntimeExpanded(true)
    }
  }

  function handleToggleRuntimeExpanded() {
    if (runtimeExpanded || heatMetric === 'time') {
      setRuntimeExpanded(false)
      if (heatMetric === 'time') {
        setHeatMetric('token')
      }
    } else {
      setRuntimeExpanded(true)
    }
  }

  function handleHeatmapDrillDown(day: string, grain: 'day' | 'hour' | 'month') {
    if (!previousRange) {
      setPreviousRange([start, end])
    }
    if (grain === 'month') {
      selectHeatView('month', day)
    } else {
      selectHeatView('day', day)
    }
  }

  function handleRestoreRange() {
    if (!previousRange) return
    const [prevStart, prevEnd] = previousRange
    setStart(prevStart)
    setEnd(prevEnd)
    setPreset(detectPreset(prevStart, prevEnd))
    setHeatView('custom')
    setPreviousRange(null)
  }

  function handleSwitchAgent(val: Agent | '') {
    setAgent(val)
    setModel('')
  }

  function handleSelectModel(row: ReportModel) {
    setAgent(row.agent)
    setModel(row.model)
  }

  const handleJumpToSession = useCallback((target: SessionJumpTarget) => {
    setSessionJump(target)
    setActiveTab('sessions')
  }, [])

  const handleInspectDaySessions = useCallback((day: string) => {
    setSessionJump({ agent: '', native_id: '', device_id: '', day })
    setActiveTab('sessions')
  }, [])

  const handleJumpConsumed = useCallback(() => {
    setSessionJump(null)
  }, [])

  async function refreshNow() {
    setRefreshing(true)
    swrCache.markAllStale()
    try {
      if (desktopMode) await post('/v1/archive/refresh', undefined, csrf)
      setArchiveStatus(await get<ArchiveStatus>('/v1/archive/status'))
      setTick(v => v + 1)
    } catch (e) {
      if (!isAbortError(e)) setError(`更新本机记录失败：${String(e)}`)
    } finally {
      setRefreshing(false)
    }
  }

  async function shutdown() {
    if (!window.confirm('退出后台会停止采集，关闭浏览器则不会。确定退出后台吗？')) return
    try {
      await post('/v1/local/shutdown', undefined, csrf)
      document.title = '○ 后台已退出 · Agent Workbench'
      const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
      if (icon) icon.href = statusIcon('red')
      setStopped(true)
    } catch (e) {
      setError(String(e))
    }
  }

  async function retryUpdate() {
    try {
      setUpdate(await post<UpdateStatus>('/v1/local/update', undefined, csrf))
    } catch (e) {
      setUpdate(prev => (prev ? { ...prev, error: String(e) } : prev))
    }
  }

  async function saveSyncRoot() {
    try {
      const res = await post<ArchiveStatus>(
        '/v1/archive/sync-root',
        { path: syncRootInput },
        csrf,
      )
      setArchiveStatus(res)
      setSyncMessage('同步目录已保存，后台将导入可用归档数据包')
      swrCache.markAllStale()
      setTick(v => v + 1)
    } catch (e) {
      setSyncMessage(`同步目录保存失败：${String(e)}`)
    }
  }

  async function handleSaveBudgetConfig(patch: Partial<BudgetConfig>) {
    setSavingBudgetConfig(true)
    setBudgetActionErr('')
    setBudgetActionMsg('')
    try {
      const updated = await put<BudgetConfig>('/v1/mvp/budget/config', patch, csrf)
      setBudgetStatus(prev => (prev ? { ...prev, config: updated } : prev))
      setBudgetActionMsg('预算配置已保存并立即生效。')
      swrCache.clear()
      setTick(v => v + 1)
    } catch (e) {
      setBudgetActionErr(`保存预算配置失败：${String(e)}`)
    } finally {
      setSavingBudgetConfig(false)
    }
  }

  async function handleSyncPricing() {
    setPricingSyncing(true)
    setBudgetActionErr('')
    setBudgetActionMsg('')
    try {
      const res = await post<PricingSyncResult>(
        `/v1/mvp/pricing/sync?tz=${encodeURIComponent(DEFAULT_TZ)}`,
        undefined,
        csrf,
      )
      setPricingSyncResult(res)
      swrCache.clear()
      setTick(v => v + 1)
    } catch (e) {
      setBudgetActionErr(`同步官网定价失败：${String(e)}`)
    } finally {
      setPricingSyncing(false)
    }
  }

  async function handleSaveManualRate(modelName: string, payload: ManualRatePayload) {
    setSavingManualRate(true)
    setBudgetActionErr('')
    setBudgetActionMsg('')
    try {
      const res = await put<{ catalog?: PricingCatalog }>(
        `/v1/mvp/pricing/models/${encodeURIComponent(modelName)}`,
        payload,
        csrf,
      )
      if (res?.catalog) {
        setPricingCatalog(res.catalog)
      }
      setBudgetActionMsg(`已保存「${modelName}」的单价设置并触发全站费用重算。`)
      swrCache.clear()
      setTick(v => v + 1)
    } catch (e) {
      setBudgetActionErr(`保存模型单价失败：${String(e)}`)
    } finally {
      setSavingManualRate(false)
    }
  }

  async function handleDeleteManualRate(modelName: string) {
    setSavingManualRate(true)
    setBudgetActionErr('')
    setBudgetActionMsg('')
    try {
      const res = await del<{ catalog?: PricingCatalog }>(
        `/v1/mvp/pricing/models/${encodeURIComponent(modelName)}`,
        csrf,
      )
      if (res?.catalog) {
        setPricingCatalog(res.catalog)
      }
      setBudgetActionMsg(`已删除「${modelName}」的自定义单价并触发全站费用重算。`)
      swrCache.clear()
      setTick(v => v + 1)
    } catch (e) {
      setBudgetActionErr(`删除模型单价失败：${String(e)}`)
    } finally {
      setSavingManualRate(false)
    }
  }

  if (stopped) {
    return (
      <main className="awbCentered">
        <div className="awbAuthCard">
          <h1>工作台后台已退出</h1>
          <p>重新启动 Agent Workbench 即可恢复采集与分析。</p>
        </div>
      </main>
    )
  }

  if (!csrf) {
    return (
      <main className="awbCentered">
        <div className="awbAuthCard">
          <div className="awbAuthLogo">✳</div>
          <h1>Agent Workbench</h1>
          <p>{error || '正在连接本地分析服务…'}</p>
          {error && (
            <button
              type="button"
              className="awbBtnPrimary"
              onClick={() => window.location.reload()}
            >
              重新连接
            </button>
          )}
        </div>
      </main>
    )
  }

  const isSyncing = loading || activityLoading || refreshing || budgetLoading || pricingLoading || pricingSyncing

  return (
    <div className="awbApp">
      <TopBar
        activeTab={activeTab}
        onTabChange={setActiveTab}
        csrf={csrf}
        desktopMode={desktopMode}
        update={update}
        freshness={freshness}
        projectionMeta={projectionMeta}
        archiveStatus={archiveStatus}
        deviceId={deviceId}
        onDeviceChange={setDeviceId}
        agents={activeAgents}
        agent={agent}
        onAgentChange={handleSwitchAgent}
        model={model}
        modelChoices={modelChoices}
        onModelChange={setModel}
        start={start}
        end={end}
        preset={preset}
        onChooseRange={chooseRange}
        onChooseYear={chooseYear}
        onAllHistory={allHistory}
        onStartChange={val => {
          setPreviousRange(null)
          setStart(val)
          setPreset('custom')
          setHeatView('custom')
        }}
        onEndChange={val => {
          setPreviousRange(null)
          setEnd(val)
          setPreset('custom')
          setHeatView('custom')
        }}
        previousRange={previousRange}
        onRestoreRange={handleRestoreRange}
        refreshing={refreshing}
        onRefresh={() => void refreshNow()}
        onTickRefresh={() => {
          swrCache.markAllStale()
          setTick(v => v + 1)
        }}
        onReconnect={() => {
          swrCache.markAllStale()
          void get<{ csrf: string }>('/auth/me').then(v => {
            setCsrf(v.csrf)
            setReconnecting(false)
            setTick(t => t + 1)
          })
        }}
        onShutdown={() => void shutdown()}
        onRetryUpdate={() => void retryUpdate()}
        syncRootInput={syncRootInput}
        onSyncRootInputChange={setSyncRootInput}
        onSaveSyncRoot={() => void saveSyncRoot()}
        syncMessage={syncMessage}
        modelCount={report?.models.length}
        sessionCount={sessionBadgeCount}
        budgetAlertLevel={budgetAlertLevel}
        reconnecting={reconnecting}
        isSyncing={isSyncing}
        theme={theme}
        onToggleTheme={() => setTheme(t => (t === 'dark' ? 'light' : 'dark'))}
      />

      <main className="awbMain">
        {invalidRange && activeTab !== 'sessions' && (
          <div className="awbCallout is-err" role="alert">
            开始日期不能晚于结束日期。
          </div>
        )}
        {error && (
          <div className="awbCallout is-err" role="alert">
            <span>{error}</span>
            <button
              type="button"
              className="awbBtnSecondary"
              onClick={() => {
                setError('')
                swrCache.markAllStale()
                setTick(v => v + 1)
              }}
            >
              重试
            </button>
          </div>
        )}

        {activeTab === 'overview' && (
          <OverviewSection
            data={usage}
            activity={activity}
            freshness={freshness}
            sessionCounts={sessionCounts}
            projectionMeta={projectionMeta}
            archiveStatus={archiveStatus}
            start={start}
            end={end}
            agent={agent}
            heatView={heatView}
            heatMetric={heatMetric}
            runtimeExpanded={runtimeExpanded}
            loading={loading}
            activityLoading={activityLoading}
            activityError={activityError}
            onSelectAgent={handleSwitchAgent}
            onHeatMetricChange={handleHeatMetricChange}
            onToggleRuntimeExpanded={handleToggleRuntimeExpanded}
            onSelectHeatView={selectHeatView}
            onDrillDownGlobal={handleHeatmapDrillDown}
            onInspectDaySessions={handleInspectDaySessions}
            onJumpToSession={handleJumpToSession}
            onJumpToTab={setActiveTab}
            budgetStatus={budgetStatus}
            onOpenBudget={() => setActiveTab('budget')}
          />
        )}

        {activeTab === 'models' && (
          <ModelIntelligenceSection
            data={report}
            loading={loading}
            activeModel={model}
            onSelectModel={handleSelectModel}
            onClearModel={() => setModel('')}
          />
        )}

        {activeTab === 'budget' && (
          <BudgetPricingSection
            budget={budgetStatus}
            costAnalytics={costAnalytics}
            pricing={pricingCatalog}
            loading={budgetLoading}
            costLoading={costLoading}
            pricingLoading={pricingLoading}
            syncing={pricingSyncing}
            savingConfig={savingBudgetConfig}
            savingRate={savingManualRate}
            syncResult={pricingSyncResult}
            actionMessage={budgetActionMsg}
            actionError={budgetActionErr}
            onClearActionFeedback={() => {
              setBudgetActionMsg('')
              setBudgetActionErr('')
            }}
            onSaveBudgetConfig={handleSaveBudgetConfig}
            onSyncPricing={handleSyncPricing}
            onSaveManualRate={handleSaveManualRate}
            onDeleteManualRate={handleDeleteManualRate}
            onJumpToSession={handleJumpToSession}
            onRefresh={() => {
              swrCache.clear()
              setTick(v => v + 1)
            }}
          />
        )}

        {/* Keep SessionExplorer mounted for 0ms instant tab switches */}
        <div hidden={activeTab !== 'sessions'}>
          <SessionExplorerSection
            csrf={csrf}
            deviceId={deviceId}
            archiveStatus={archiveStatus}
            dashboardStart={start}
            dashboardEnd={end}
            dashboardAgents={activeAgents}
            tick={tick}
            jumpTarget={sessionJump}
            onJumpConsumed={handleJumpConsumed}
            onCountChange={setSessionBadgeCount}
          />
        </div>

        <footer className="awbFooter">
          <span>
            Agent Workbench · 所有指标均源自已归档原生事实，缺失字段不补算，未知调用不归零。
          </span>
          <span>时区：Asia/Hong_Kong</span>
        </footer>
      </main>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
