import { useEffect, useMemo, useRef, useState } from 'react'
import {
  DEFAULT_TZ,
  dayOf,
  fmt,
  fmtCompact,
  fmtPercent,
  formatBytes,
  formatDateTime,
  formatDuration,
  formatRelative,
  formatTimeShort,
  friendlyDeviceName,
  get,
  isAbortError,
  post,
  requestCountLabel,
  shiftDay,
  today,
} from '../api'
import { swrCache } from '../cache'
import {
  buildSessionConversationMarkdown,
  buildSessionRequestsCsv,
  copyMarkdown,
  downloadCsv,
  downloadMarkdown,
  sanitizeFilename,
} from '../export'
import { HighlightText, MarkdownMessage } from './MarkdownMessage'
import {
  getAgentMeta,
  orderedAgents,
  precisionLabel,
  type Agent,
  type ArchiveStatus,
  type Conversation,
  type DaySession,
  type SessionBrowser,
  type SessionInspector,
  type SessionJumpTarget,
  type SessionPreparing,
  type SessionRequestsResponse,
} from '../types'

function formatEvidence(raw: unknown): string {
  if (raw == null) return '结构化引用'
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw)) {
    const parts = raw
      .map(item => {
        if (typeof item === 'string') return item
        if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>
          const tool = typeof obj.tool === 'string' ? obj.tool : ''
          const kind = typeof obj.kind === 'string' ? obj.kind : ''
          const step = typeof obj.step_index === 'number' ? `#${obj.step_index}` : ''
          if (tool && step) return `${tool} (${step})`
          if (tool) return tool
          if (kind) return kind
          return JSON.stringify(obj)
        }
        return String(item)
      })
      .filter(Boolean)
    return parts.length ? parts.join(', ') : '结构化引用'
  }
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>
    if (typeof obj.tool === 'string') return obj.tool
    if (typeof obj.kind === 'string') return obj.kind
    return JSON.stringify(obj)
  }
  return String(raw)
}

interface SessionExplorerSectionProps {
  csrf: string
  deviceId: string
  archiveStatus: ArchiveStatus | null
  dashboardStart: string
  dashboardEnd: string
  dashboardAgents: string[]
  tick: number
  jumpTarget: SessionJumpTarget | null
  onJumpConsumed: () => void
  onCountChange?: (count: number | undefined) => void
}

type InspectorTab = 'conversation' | 'requests' | 'files'

export function SessionExplorerSection({
  csrf,
  deviceId,
  archiveStatus,
  dashboardStart,
  dashboardEnd,
  dashboardAgents,
  tick,
  jumpTarget,
  onJumpConsumed,
  onCountChange,
}: SessionExplorerSectionProps) {
  const [sessionStart, setSessionStart] = useState(today)
  const [sessionEnd, setSessionEnd] = useState(today)
  const [sessionAgent, setSessionAgent] = useState<Agent | ''>('')
  const [sessionScope, setSessionScope] = useState<'conversation' | 'internal' | 'all'>(
    'conversation',
  )
  const [sessionSearch, setSessionSearch] = useState('')
  const [sessionQuery, setSessionQuery] = useState('')
  const [sessionSearchIn, setSessionSearchIn] = useState('all')
  const [sessionSort, setSessionSort] = useState('recent')
  const [sessionMinText, setSessionMinText] = useState(0)
  const [sessionMinDuration, setSessionMinDuration] = useState(0)
  const [sessionHasFiles, setSessionHasFiles] = useState(false)
  const [sessionOffset, setSessionOffset] = useState(0)

  const [browser, setBrowser] = useState<SessionBrowser | null>(null)
  const [preparing, setPreparing] = useState<SessionPreparing | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const [selected, setSelected] = useState<DaySession | null>(null)
  const [pendingSelect, setPendingSelect] = useState<SessionJumpTarget | null>(null)

  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('conversation')
  const [convView, setConvView] = useState<'key' | 'full'>('key')
  const [convOffset, setConvOffset] = useState(0)
  const [conversation, setConversation] = useState<Conversation | null>(null)
  const [convError, setConvError] = useState('')
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [copiedConvMd, setCopiedConvMd] = useState(false)

  const [reqScope, setReqScope] = useState<'session' | 'filter'>('session')
  const [reqData, setReqData] = useState<SessionRequestsResponse | null>(null)
  const [reqLoading, setReqLoading] = useState(false)
  const [reqError, setReqError] = useState('')

  const [inspector, setInspector] = useState<SessionInspector | null>(null)
  const [inspectorError, setInspectorError] = useState('')
  const [folderStatus, setFolderStatus] = useState('')

  const filtersRef = useRef('')
  const pageRef = useRef(0)

  const invalidRange = !sessionStart || !sessionEnd || sessionStart > sessionEnd
  const isSyncedWithDashboard =
    sessionStart === dashboardStart && sessionEnd === dashboardEnd

  // Handle jump from Overview Top Sessions or Heatmap
  useEffect(() => {
    if (!jumpTarget) return
    if (jumpTarget.day && /^\d{4}-\d{2}-\d{2}$/.test(jumpTarget.day)) {
      if (jumpTarget.native_id) {
        // Specific session jump: ensure date window covers both dashboard range and session's last_request day
        const startBound =
          jumpTarget.day < dashboardStart ? jumpTarget.day : dashboardStart
        const endBound = jumpTarget.day > dashboardEnd ? jumpTarget.day : dashboardEnd
        setSessionStart(startBound)
        setSessionEnd(endBound)
        setSessionAgent(jumpTarget.agent || '')
        setSessionScope(jumpTarget.session_kind === 'internal' ? 'all' : 'conversation')
        setSessionSearch('')
        setSessionQuery('')
        setPendingSelect(jumpTarget)
      } else {
        // Day-only inspection jump from Heatmap
        setSessionStart(jumpTarget.day)
        setSessionEnd(jumpTarget.day)
        setSessionAgent('')
        setSelected(null)
        setPendingSelect(null)
      }
    }
    onJumpConsumed()
  }, [jumpTarget, dashboardStart, dashboardEnd, onJumpConsumed])

  // Debounce search input
  useEffect(() => {
    const timer = window.setTimeout(() => setSessionQuery(sessionSearch.trim()), 350)
    return () => window.clearTimeout(timer)
  }, [sessionSearch])

  // Fetch session list with SWR cache + 202 building retry
  useEffect(() => {
    const filterKey = JSON.stringify([
      sessionStart,
      sessionEnd,
      sessionAgent,
      sessionScope,
      sessionQuery,
      sessionSearchIn,
      sessionSort,
      sessionMinText,
      sessionMinDuration,
      sessionHasFiles,
      deviceId,
    ])
    const filtersChanged = filtersRef.current !== filterKey
    if (filtersChanged) {
      filtersRef.current = filterKey
      setPreparing(null)
      setError('')
      setSelected(null)
      if (sessionOffset !== 0) {
        setSessionOffset(0)
        return
      }
    }
    if (pageRef.current !== sessionOffset) {
      pageRef.current = sessionOffset
      setPreparing(null)
    }
    if (!csrf || invalidRange) {
      setLoading(false)
      return
    }

    const params = new URLSearchParams({
      day: sessionStart,
      through: sessionEnd,
      tz: DEFAULT_TZ,
      session_scope: sessionScope,
      exclude_antigravity_subagents: 'true',
      search_in: sessionSearchIn,
      sort: sessionSort,
      min_text: String(sessionMinText),
      min_duration: String(sessionMinDuration),
      has_files: String(sessionHasFiles),
      limit: '100',
      offset: String(sessionOffset),
    })
    if (sessionAgent) params.set('agent', sessionAgent)
    if (sessionQuery) params.set('q', sessionQuery)
    if (deviceId) params.set('device_id', deviceId)

    const url = `/v1/mvp/activity/sessions?${params}`
    const cacheVersion = String(tick)
    const cached = swrCache.get<SessionBrowser>(url)
    if (cached) {
      setBrowser(cached.data)
      setError('')
      onCountChange?.(cached.data.session_count)
      if (swrCache.isFresh(cached, cacheVersion, 30_000)) {
        setLoading(false)
        return
      }
    }

    let cancelled = false
    let pending = true
    let controller: AbortController | null = null
    let timer: number | undefined

    setLoading(true)
    setPreparing(null)
    setError('')

    const fetchSessions = () => {
      if (cancelled || document.hidden || controller) return
      controller = new AbortController()
      const activeCtrl = controller
      get<SessionBrowser | { projection: SessionPreparing }>(url, activeCtrl.signal)
        .then(res => {
          if (cancelled || activeCtrl.signal.aborted) return
          if (!('sessions' in res)) {
            setPreparing(res.projection)
            return
          }
          pending = false
          setPreparing(null)
          const lastOffset = Math.max(0, Math.floor((res.session_count - 1) / 100) * 100)
          if (sessionOffset > lastOffset) {
            setSessionOffset(lastOffset)
            return
          }
          swrCache.set(url, res, cacheVersion)
          setBrowser(res)
          setError('')
          onCountChange?.(res.session_count)
        })
        .catch(e => {
          if (cancelled || isAbortError(e, activeCtrl.signal)) return
          pending = false
          setPreparing(null)
          setError(`会话读取失败：${String(e)}`)
        })
        .finally(() => {
          if (cancelled) return
          controller = null
          if (pending) {
            if (!document.hidden) timer = window.setTimeout(fetchSessions, 2000)
          } else {
            setLoading(false)
          }
        })
    }

    const onVisibility = () => {
      window.clearTimeout(timer)
      if (!document.hidden && pending) fetchSessions()
    }
    document.addEventListener('visibilitychange', onVisibility)
    fetchSessions()

    return () => {
      cancelled = true
      controller?.abort()
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [
    csrf,
    sessionStart,
    sessionEnd,
    sessionAgent,
    sessionScope,
    sessionQuery,
    sessionSearchIn,
    sessionSort,
    sessionMinText,
    sessionMinDuration,
    sessionHasFiles,
    deviceId,
    sessionOffset,
    tick,
    invalidRange,
  ])

  // Auto-select jumped session or first session on desktop
  useEffect(() => {
    if (!browser?.sessions.length) return
    if (pendingSelect?.native_id) {
      const hit = browser.sessions.find(
        row =>
          row.agent === pendingSelect.agent &&
          row.native_id === pendingSelect.native_id &&
          (!pendingSelect.device_id || row.device_id === pendingSelect.device_id),
      )
      if (hit) {
        setSelected(hit)
        setInspectorTab('requests')
        setPendingSelect(null)
        return
      }
      setPendingSelect(null)
    }
    if (window.matchMedia('(max-width: 920px)').matches) return
    setSelected(
      current =>
        browser.sessions.find(
          row =>
            row.device_id === current?.device_id &&
            row.agent === current?.agent &&
            row.native_id === current?.native_id,
        ) || browser.sessions[0],
    )
  }, [browser, pendingSelect])

  // Fetch conversation (SWR cached for instant session revisit)
  useEffect(() => {
    if (!selected) return
    const params = new URLSearchParams({
      day: sessionStart,
      through: sessionEnd,
      tz: DEFAULT_TZ,
      view: convView,
      offset: String(convOffset),
      limit: '100',
      device_id: selected.device_id,
    })
    const url = `/v1/mvp/activity/sessions/${selected.agent}/${encodeURIComponent(selected.native_id)}/conversation?${params}`
    const cacheVersion = String(tick)
    const cached = swrCache.get<Conversation>(url)

    setConvError('')
    if (cached) {
      setConversation(cached.data)
      if (swrCache.isFresh(cached, cacheVersion, 60_000)) return
    } else {
      setConversation(null)
    }

    let cancelled = false
    const controller = new AbortController()
    get<Conversation>(url, controller.signal)
      .then(res => {
        if (!cancelled) {
          swrCache.set(url, res, cacheVersion)
          setConversation(res)
          setConvError('')
        }
      })
      .catch(e => {
        if (!cancelled && !isAbortError(e, controller.signal)) {
          setConvError(`对话读取失败：${String(e)}`)
        }
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [selected, convOffset, convView, sessionStart, sessionEnd, tick])

  // Fetch inspector (files & sources, SWR cached)
  useEffect(() => {
    if (!selected) {
      setInspector(null)
      return
    }
    const url = `/v1/mvp/activity/sessions/${selected.agent}/${encodeURIComponent(selected.native_id)}/inspector?device_id=${encodeURIComponent(selected.device_id)}`
    const cacheVersion = String(tick)
    const cached = swrCache.get<SessionInspector>(url)

    setInspectorError('')
    if (cached) {
      setInspector(cached.data)
      if (swrCache.isFresh(cached, cacheVersion, 60_000)) return
    } else {
      setInspector(null)
    }

    let cancelled = false
    const controller = new AbortController()
    get<SessionInspector>(url, controller.signal)
      .then(res => {
        if (!cancelled) {
          swrCache.set(url, res, cacheVersion)
          setInspector(res)
          setInspectorError('')
        }
      })
      .catch(e => {
        if (!cancelled && !isAbortError(e, controller.signal)) {
          setInspectorError(String(e))
        }
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [selected, tick])

  // Lazy-fetch per-request Token breakdown when Requests tab is active (SWR cached)
  useEffect(() => {
    if (!selected || inspectorTab !== 'requests') return

    const firstDay = dayOf(selected.first_at)
    const lastDay = dayOf(selected.last_at)
    const validSessionSpan =
      /^\d{4}-\d{2}-\d{2}$/.test(firstDay) &&
      /^\d{4}-\d{2}-\d{2}$/.test(lastDay) &&
      firstDay <= lastDay
    const qStart = reqScope === 'session' && validSessionSpan ? firstDay : sessionStart
    const qEnd = reqScope === 'session' && validSessionSpan ? lastDay : sessionEnd

    const params = new URLSearchParams({
      day: qStart,
      through: qEnd,
      tz: DEFAULT_TZ,
      limit: '100',
      device_id: selected.device_id,
    })
    const url = `/v1/mvp/usage/sessions/${selected.agent}/${encodeURIComponent(selected.native_id)}/requests?${params}`
    const cacheVersion = String(tick)
    const cached = swrCache.get<SessionRequestsResponse>(url)

    setReqError('')
    if (cached) {
      setReqData(cached.data)
      if (swrCache.isFresh(cached, cacheVersion, 60_000)) {
        setReqLoading(false)
        return
      }
      setReqLoading(false)
    } else {
      setReqData(null)
      setReqLoading(true)
    }

    let cancelled = false
    const controller = new AbortController()
    get<SessionRequestsResponse>(url, controller.signal)
      .then(res => {
        if (!cancelled) {
          swrCache.set(url, res, cacheVersion)
          setReqData(res)
          setReqError('')
        }
      })
      .catch(e => {
        if (!cancelled && !isAbortError(e, controller.signal)) {
          setReqError(`请求明细读取失败：${String(e)}`)
        }
      })
      .finally(() => {
        if (!cancelled) setReqLoading(false)
      })

    return () => {
      cancelled = true
      controller.abort()
    }
  }, [selected, inspectorTab, reqScope, sessionStart, sessionEnd, tick])

  const agentTabs = useMemo(
    () => orderedAgents([...dashboardAgents, ...Object.keys(browser?.counts || {})]),
    [dashboardAgents, browser?.counts],
  )

  const requestSummary = useMemo(() => {
    const items = reqData?.items || []
    let total = 0
    let fresh = 0
    let cacheRead = 0
    let cacheWrite = 0
    let output = 0
    let input = 0
    for (const r of items) {
      total += r.total_tokens || 0
      fresh += r.fresh_input_tokens || 0
      cacheRead += r.cached_input_tokens || 0
      cacheWrite += r.cache_creation_tokens || 0
      output += r.output_tokens || 0
      input += r.input_tokens || 0
    }
    return {
      total,
      fresh,
      cacheRead,
      cacheWrite,
      output,
      hitRate: input > 0 ? cacheRead / input : null,
    }
  }, [reqData])

  function chooseRange(days: number) {
    setSessionStart(shiftDay(today(), 1 - days))
    setSessionEnd(today())
    setSelected(null)
  }

  function syncWithDashboard() {
    setSessionStart(dashboardStart)
    setSessionEnd(dashboardEnd)
    setSelected(null)
  }

  function openSession(row: DaySession) {
    setSelected(row)
    setConvOffset(0)
    setFolderStatus('')
  }

  async function revealFolder(
    agent: Agent,
    nativeId: string,
    sourceDevice: string,
    kind: 'source' | 'workspace' | 'file',
    path?: string,
  ) {
    setFolderStatus('正在打开所在文件夹…')
    try {
      await post(
        `/v1/mvp/activity/sessions/${agent}/${encodeURIComponent(nativeId)}/reveal?device_id=${encodeURIComponent(sourceDevice)}`,
        { kind, ...(path ? { path } : {}) },
        csrf,
      )
      setFolderStatus('已在 Finder 打开所在文件夹')
    } catch (e) {
      setFolderStatus(`无法打开所在文件夹：${String(e)}`)
    }
  }

  async function copyMessage(id: string, text: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedId(id)
      window.setTimeout(() => setCopiedId(cur => (cur === id ? null : cur)), 1600)
    } catch {
      // Clipboard blocked
    }
  }

  const hasAdvancedFilters =
    sessionSearchIn !== 'all' ||
    sessionMinText > 0 ||
    sessionMinDuration > 0 ||
    sessionHasFiles

  const isLocalDevice = selected?.device_id === archiveStatus?.local_device_id

  return (
    <div className="awbStack">
      <section className="awbCard awbSessionShell" aria-label="会话浏览器与深度检查器">
        <div className="awbCardHead">
          <div>
            <h2>会话浏览器与深度检查器</h2>
            <p>
              默认展示顶层对话（含来源未明历史记录）；Antigravity 子代理 / 蜂群内部会话已自动从会话列表隐藏，但其 Token、用时与成本仍全量计入统计。按日期检索该时段内有活动的会话，点击右侧查看对话、逐请求 Token 与文件证据
            </p>
          </div>
          <span className="awbPillStatic tnum">
            {browser ? `共 ${fmt(browser.session_count)} 条会话` : loading ? '读取中…' : '待读取'}
          </span>
        </div>

        {/* Clean Session Toolbar */}
        <div className="awbSessionToolbar">
          <div className="awbToolbarRow">
            <div className="awbRangePresets" role="group" aria-label="会话快捷日期">
              {[1, 7, 30].map(n => {
                const active =
                  sessionStart === shiftDay(today(), 1 - n) && sessionEnd === today()
                return (
                  <button
                    key={n}
                    type="button"
                    className={active ? 'is-active' : ''}
                    aria-pressed={active}
                    onClick={() => chooseRange(n)}
                  >
                    {n === 1 ? '今天' : `近 ${n} 天`}
                  </button>
                )
              })}
            </div>

            <button
              type="button"
              className={`awbBtnSync${isSyncedWithDashboard ? ' is-synced' : ''}`}
              onClick={syncWithDashboard}
              title={`将列表日期同步为看板范围（${dashboardStart} 至 ${dashboardEnd}）`}
            >
              {isSyncedWithDashboard ? '✓ 已同步看板日期' : '同步看板日期'}
            </button>

            <div className="awbDateInputs">
              <input
                type="date"
                aria-label="会话开始日期"
                value={sessionStart}
                onChange={e => {
                  setSessionStart(e.target.value)
                  setSelected(null)
                }}
              />
              <span aria-hidden="true">–</span>
              <input
                type="date"
                aria-label="会话结束日期"
                value={sessionEnd}
                onChange={e => {
                  setSessionEnd(e.target.value)
                  setSelected(null)
                }}
              />
            </div>

            <div className="awbSegmented" role="group" aria-label="会话记录类型">
              {(
                [
                  ['conversation', '顶层对话'],
                  ['internal', '后台子任务'],
                  ['all', '全部'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={sessionScope === key ? 'is-active' : ''}
                  aria-pressed={sessionScope === key}
                  onClick={() => {
                    setSessionScope(key)
                    setSelected(null)
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="awbToolbarRow">
            <div className="awbAgentPills" role="group" aria-label="按平台筛选会话">
              <button
                type="button"
                className={`awbPill${sessionAgent === '' ? ' is-active' : ''}`}
                aria-pressed={sessionAgent === ''}
                onClick={() => {
                  setSessionAgent('')
                  setSelected(null)
                }}
              >
                <span>全部</span>
                {browser && <em className="tnum">{fmt(browser.session_count)}</em>}
              </button>
              {agentTabs.map(id => {
                const meta = getAgentMeta(id)
                const active = sessionAgent === id
                const cnt = browser?.counts?.[id]
                return (
                  <button
                    key={id}
                    type="button"
                    className={`awbPill${active ? ' is-active' : ''}`}
                    aria-pressed={active}
                    onClick={() => {
                      setSessionAgent(active ? '' : id)
                      setSelected(null)
                    }}
                    style={
                      active
                        ? { background: meta.soft, color: meta.ink, borderColor: meta.border }
                        : undefined
                    }
                  >
                    <i className="awbAgentDot" style={{ background: meta.color }} />
                    <span>{meta.label}</span>
                    {cnt !== undefined && <em className="tnum">{fmt(cnt)}</em>}
                  </button>
                )
              })}
            </div>

            <div className="awbSearchBox">
              <input
                type="search"
                value={sessionSearch}
                maxLength={120}
                onChange={e => {
                  setSessionSearch(e.target.value)
                  setSelected(null)
                }}
                placeholder="搜索会话标题、对话正文或文件路径…"
                aria-label="搜索会话"
              />
              <select
                aria-label="搜索范围"
                value={sessionSearchIn}
                onChange={e => setSessionSearchIn(e.target.value)}
              >
                <option value="all">全部字段</option>
                <option value="title">仅标题</option>
                <option value="content">仅正文</option>
                <option value="file">仅文件</option>
              </select>
            </div>
          </div>

          <div className="awbToolbarRow awbToolbarSub">
            <div className="awbQuickSort" role="group" aria-label="快速排序">
              {(
                [
                  ['recent', '最近活动'],
                  ['text_desc', '文字最多'],
                  ['duration_desc', '用时最长'],
                  ['storage_desc', '记录最大'],
                  ['files_desc', '文件最多'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={sessionSort === key ? 'is-active' : ''}
                  aria-pressed={sessionSort === key}
                  onClick={() => setSessionSort(key)}
                >
                  {label}
                </button>
              ))}
            </div>

            <details className="awbAdvDetails">
              <summary>
                高级筛选与排序
                {hasAdvancedFilters && <span className="awbTag is-info">已启用</span>}
              </summary>
              <div className="awbAdvPanel">
                <label>
                  <span>完整排序</span>
                  <select
                    value={sessionSort}
                    onChange={e => setSessionSort(e.target.value)}
                  >
                    <option value="recent">最近活动</option>
                    <option value="oldest">最早活动</option>
                    <option value="text_desc">文字最多</option>
                    <option value="text_asc">文字最少</option>
                    <option value="duration_desc">用时最长</option>
                    <option value="duration_asc">用时最短</option>
                    <option value="storage_desc">记录最大</option>
                    <option value="storage_asc">记录最小</option>
                    <option value="messages_desc">消息最多</option>
                    <option value="messages_asc">消息最少</option>
                    <option value="files_desc">涉及文件最多</option>
                  </select>
                </label>
                <label>
                  <span>最少字数</span>
                  <input
                    type="number"
                    min={0}
                    step={1000}
                    value={sessionMinText}
                    onChange={e => setSessionMinText(Math.max(0, Number(e.target.value) || 0))}
                  />
                </label>
                <label>
                  <span>最少用时(分)</span>
                  <input
                    type="number"
                    min={0}
                    step={10}
                    value={sessionMinDuration}
                    onChange={e =>
                      setSessionMinDuration(Math.max(0, Number(e.target.value) || 0))
                    }
                  />
                </label>
                <label className="awbCheckboxLabel">
                  <input
                    type="checkbox"
                    checked={sessionHasFiles}
                    onChange={e => setSessionHasFiles(e.target.checked)}
                  />
                  <span>仅看含确认文件</span>
                </label>
                <button
                  type="button"
                  className="awbBtnGhost"
                  onClick={() => {
                    setSessionSearch('')
                    setSessionSearchIn('all')
                    setSessionSort('recent')
                    setSessionMinText(0)
                    setSessionMinDuration(0)
                    setSessionHasFiles(false)
                  }}
                >
                  重置筛选
                </button>
              </div>
            </details>
          </div>
        </div>

        {invalidRange && (
          <div className="awbCallout is-err" role="alert">
            会话开始日期不能晚于结束日期。
          </div>
        )}
        {error && (
          <div className="awbCallout is-err" role="alert">
            {error}
          </div>
        )}

        {/* 202 Building Progress Bar */}
        {preparing && (
          <div className="awbProgressBanner" role="status">
            <div className="awbProgressHead tnum">
              <span>
                正在构建会话索引：{fmt(preparing.done)} / {fmt(preparing.total)} 项（页面可见时每 2
                秒自动重试）
              </span>
              <b>
                {preparing.total > 0
                  ? `${Math.min(100, Math.round((preparing.done / preparing.total) * 100))}%`
                  : '…'}
              </b>
            </div>
            <div className="awbGaugeTrack">
              <div
                className="awbGaugeFill"
                style={{
                  width: `${
                    preparing.total > 0
                      ? Math.min(100, (preparing.done / preparing.total) * 100)
                      : 20
                  }%`,
                }}
              />
            </div>
            {preparing.error && <small className="awbMetaWarn">{preparing.error}</small>}
          </div>
        )}

        {/* Pagination Strip */}
        <div className="awbPaginationBar tnum">
          <span className="awbMutedText">
            {sessionStart === sessionEnd ? sessionStart : `${sessionStart} 至 ${sessionEnd}`} ·{' '}
            {sessionAgent ? getAgentMeta(sessionAgent).label : '全部平台'} ·{' '}
            {browser
              ? `第 ${fmt(browser.sessions.length ? sessionOffset + 1 : 0)}–${fmt(
                  Math.min(sessionOffset + browser.sessions.length, browser.session_count),
                )} / 共 ${fmt(browser.session_count)} 条`
              : loading
                ? '读取中…'
                : '暂无结果'}
          </span>
          <div className="awbPagerBtns">
            <button
              type="button"
              className="awbBtnSecondary"
              disabled={loading || invalidRange || sessionOffset === 0}
              onClick={() => setSessionOffset(o => Math.max(0, o - 100))}
            >
              上一页
            </button>
            <button
              type="button"
              className="awbBtnSecondary"
              disabled={
                loading ||
                invalidRange ||
                !browser ||
                sessionOffset + 100 >= browser.session_count
              }
              onClick={() => setSessionOffset(o => o + 100)}
            >
              下一页
            </button>
          </div>
        </div>

        {/* Master-Detail Split View */}
        <div className={`awbMasterDetail${selected ? ' has-selection' : ''}`}>
          {/* Left: Session List */}
          <div className="awbSessionList" aria-label="会话列表">
            {loading && !browser && !preparing && (
              <div className="awbEmptyState">正在读取所选时段的会话列表…</div>
            )}
            {browser?.sessions.map(row => {
              const meta = getAgentMeta(row.agent)
              const isSelected =
                selected?.device_id === row.device_id &&
                selected?.agent === row.agent &&
                selected?.native_id === row.native_id
              const devName = friendlyDeviceName(row.device_name)
              const tok = row.session_total_tokens
              const partial = row.session_tokens_partial
              const tokTooltip =
                tok == null
                  ? '没有可计入的会话用量记录'
                  : partial
                    ? '仅显示可确认的累计用量，部分记录无法计入'
                    : '整条会话已归档累计用量（含输入、缓存与输出），不随列表日期截断'
              return (
                <article
                  key={`${row.device_id}:${row.agent}:${row.native_id}`}
                  className={`awbSessionCard${isSelected ? ' is-selected' : ''}`}
                  onClick={() => openSession(row)}
                >
                  <div className="awbSessionCardTop">
                    <span
                      className="awbAgentChip"
                      style={{ background: meta.soft, color: meta.ink }}
                    >
                      <i style={{ background: meta.color }} />
                      {meta.label}
                    </span>
                    <span className="awbMetaChip" title={row.device_name || undefined}>
                      {devName}
                    </span>
                    {row.session_source && (
                      <span className="awbMetaChip">{row.session_source}</span>
                    )}
                    <span className="awbCardTime tnum" title={formatDateTime(row.last_at)}>
                      {formatRelative(row.last_at)}
                    </span>
                  </div>

                  <h4 className="awbSessionCardTitle" title={row.title}>
                    <HighlightText text={row.title} highlight={sessionQuery} />
                  </h4>

                  <p className="awbSessionCardPreview">
                    <HighlightText
                      text={
                        row.match
                          ? `[${row.match.type}] ${row.match.excerpt}`
                          : row.preview || '点击查看会话对话与逐请求明细'
                      }
                      highlight={sessionQuery}
                    />
                  </p>

                  <div className="awbSessionCardFoot tnum">
                    <span
                      className={`awbTokenPill${tok == null ? ' is-missing' : ''}`}
                      title={tokTooltip}
                    >
                      {tok == null ? 'Token 暂无' : `${partial ? '≥ ' : ''}${fmtCompact(tok)} Tok`}
                    </span>
                    <span>{fmt(row.messages)} 消息</span>
                    <span>{formatDuration(row.agent_ms)}</span>
                    <span
                      title={
                        row.storage_kind === 'payload'
                          ? '消息与工具字段大小（估算，非数据库占用）'
                          : '原始会话记录磁盘大小'
                      }
                    >
                      {row.storage_kind === 'payload' ? '内容约 ' : '记录 '}
                      {row.storage_bytes === null ? '未知' : formatBytes(row.storage_bytes)}
                    </span>
                    {row.file_count > 0 && <span>{fmt(row.file_count)} 文件</span>}
                  </div>
                </article>
              )
            })}

            {browser && !loading && browser.sessions.length === 0 && (
              <div className="awbEmptyState">
                没有匹配的会话。可点击“同步看板日期”、扩大日期范围或清空筛选条件。
              </div>
            )}
          </div>

          {/* Right: 3-Tab Deep Inspector */}
          <div className="awbInspectorPane" aria-label="会话深度检查器">
            {!selected ? (
              <div className="awbInspectorEmpty">
                <strong>选择左侧任意会话</strong>
                <p>查看完整对话记录、逐请求 Token 消耗明细，以及关联文件与原始存储路径。</p>
              </div>
            ) : (
              <>
                <div className="awbInspectorHead">
                  <button
                    type="button"
                    className="awbMobileBack"
                    onClick={() => setSelected(null)}
                  >
                    ← 返回会话列表
                  </button>
                  <div className="awbInspectorTitleBlock">
                    <div className="awbInspectorMetaRow">
                      <span
                        className="awbAgentChip"
                        style={{
                          background: getAgentMeta(selected.agent).soft,
                          color: getAgentMeta(selected.agent).ink,
                        }}
                      >
                        <i style={{ background: getAgentMeta(selected.agent).color }} />
                        {getAgentMeta(selected.agent).label}
                      </span>
                      <span className="awbMetaChip">
                        {friendlyDeviceName(selected.device_name)}
                      </span>
                      <span className="awbMetaChip">
                        {selected.session_kind === 'internal'
                          ? '后台执行'
                          : selected.session_kind === 'interactive'
                            ? '顶层对话'
                            : '来源未明'}
                      </span>
                      <span className="awbMutedText tnum">
                        {formatDateTime(selected.last_at)}
                      </span>
                    </div>
                    <h3>{selected.title}</h3>
                  </div>

                  <div className="awbInspectorStats tnum">
                    <div>
                      <small>整条会话 Token</small>
                      <strong>
                        {selected.session_total_tokens == null
                          ? '暂无'
                          : `${selected.session_tokens_partial ? '≥ ' : ''}${fmtCompact(selected.session_total_tokens)}`}
                      </strong>
                    </div>
                    <div>
                      <small>提问 / 消息</small>
                      <strong>
                        {fmt(selected.user_turns)} / {fmt(selected.messages)}
                      </strong>
                    </div>
                    <div>
                      <small>Agent 用时</small>
                      <strong>{formatDuration(selected.agent_ms)}</strong>
                    </div>
                    <div>
                      <small>确认文件</small>
                      <strong>{inspector ? fmt(inspector.unique_file_count) : '…'}</strong>
                    </div>
                  </div>
                </div>

                {/* 3 Inspector Tabs */}
                <div className="awbInspectorTabs" role="tablist" aria-label="会话检查器标签">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={inspectorTab === 'conversation'}
                    className={inspectorTab === 'conversation' ? 'is-active' : ''}
                    onClick={() => setInspectorTab('conversation')}
                  >
                    对话记录
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={inspectorTab === 'requests'}
                    className={inspectorTab === 'requests' ? 'is-active' : ''}
                    onClick={() => setInspectorTab('requests')}
                  >
                    请求与 Token 明细
                    {reqData ? ` (${fmt(reqData.count)})` : ''}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={inspectorTab === 'files'}
                    className={inspectorTab === 'files' ? 'is-active' : ''}
                    onClick={() => setInspectorTab('files')}
                  >
                    文件与来源位置
                    {inspector ? ` (${fmt(inspector.unique_file_count)})` : ''}
                  </button>
                </div>

                {folderStatus && (
                  <div className="awbStatusStrip" role="status">
                    {folderStatus}
                  </div>
                )}

                {/* Tab 1: Conversation */}
                {inspectorTab === 'conversation' && (
                  <div className="awbInspectorBody">
                    <div className="awbConvToolbar">
                      <div className="awbConvToolbarLeft">
                        <div className="awbSegmented" role="group" aria-label="对话视图">
                          <button
                            type="button"
                            className={convView === 'key' ? 'is-active' : ''}
                            aria-pressed={convView === 'key'}
                            onClick={() => {
                              setConvView('key')
                              setConvOffset(0)
                            }}
                          >
                            关键节点
                          </button>
                          <button
                            type="button"
                            className={convView === 'full' ? 'is-active' : ''}
                            aria-pressed={convView === 'full'}
                            onClick={() => {
                              setConvView('full')
                              setConvOffset(0)
                            }}
                          >
                            完整详情
                          </button>
                        </div>
                        <span className="awbMutedText">
                          关键节点仅保留用户输入与每轮最终回复
                        </span>
                      </div>
                      <div className="awbExportGroup">
                        <button
                          type="button"
                          className="awbBtnSecondary awbBtnSm"
                          disabled={!conversation?.items.length}
                          onClick={() => {
                            if (!selected || !conversation) return
                            const md = buildSessionConversationMarkdown(selected, conversation)
                            void copyMarkdown(md).then(ok => {
                              if (ok) {
                                setCopiedConvMd(true)
                                window.setTimeout(() => setCopiedConvMd(false), 1800)
                              }
                            })
                          }}
                        >
                          {copiedConvMd ? '✓ 已复制 MD' : '复制对话 MD'}
                        </button>
                        <button
                          type="button"
                          className="awbBtnSecondary awbBtnSm"
                          disabled={!conversation?.items.length}
                          onClick={() => {
                            if (!selected || !conversation) return
                            const md = buildSessionConversationMarkdown(selected, conversation)
                            const slug = sanitizeFilename(selected.title || selected.native_id)
                            downloadMarkdown(`awb-session-${slug}.md`, md)
                          }}
                        >
                          导出对话 Markdown
                        </button>
                      </div>
                    </div>

                    {convError && <div className="awbCallout is-err">{convError}</div>}
                    {conversation === null && !convError && (
                      <div className="awbEmptyState">正在读取对话消息…</div>
                    )}
                    {conversation?.count === 0 && (
                      <div className="awbEmptyState">所选日期窗口内没有可读取的文字消息。</div>
                    )}

                    <div className="awbMessageList">
                      {conversation?.items.map(msg => {
                        const isUser = msg.role === 'user'
                        const isOmitted =
                          msg.content_state === 'stats_only' ||
                          msg.content_state === 'missing' ||
                          !!msg.omission_reason
                        return (
                          <article
                            key={msg.id}
                            className={`awbMsgItem ${isUser ? 'is-user' : 'is-assistant'}`}
                          >
                            <div className="awbMsgHead">
                              <div className="awbMsgRole">
                                <strong>{isUser ? '用户' : 'Agent'}</strong>
                                <span className="tnum">{formatDateTime(msg.occurred_at)}</span>
                                {isOmitted && (
                                  <span className="awbTag is-warn">
                                    {msg.content_state === 'stats_only'
                                      ? '仅统计（正文未归档）'
                                      : msg.omission_reason || '正文省略'}
                                  </span>
                                )}
                              </div>
                              {msg.body && (
                                <button
                                  type="button"
                                  className="awbCopyBtn"
                                  onClick={() => void copyMessage(msg.id, msg.body)}
                                >
                                  {copiedId === msg.id ? '✓ 已复制' : '复制'}
                                </button>
                              )}
                            </div>
                            {msg.body ? (
                              <div className="awbMsgBody">
                                <MarkdownMessage content={msg.body} highlight={sessionQuery} />
                              </div>
                            ) : (
                              <div className="awbMsgBody is-empty">
                                {msg.omission_reason
                                  ? `正文未收录：${msg.omission_reason}`
                                  : '（无文本正文）'}
                              </div>
                            )}
                          </article>
                        )
                      })}
                    </div>

                    {conversation && conversation.count > 100 && (
                      <div className="awbPaginationBar tnum">
                        <span>
                          第 {convOffset + 1}–{Math.min(convOffset + 100, conversation.count)} /{' '}
                          {conversation.count} 条
                        </span>
                        <div className="awbPagerBtns">
                          <button
                            type="button"
                            className="awbBtnSecondary"
                            disabled={convOffset === 0}
                            onClick={() => setConvOffset(x => Math.max(0, x - 100))}
                          >
                            上一页
                          </button>
                          <button
                            type="button"
                            className="awbBtnSecondary"
                            disabled={convOffset + 100 >= conversation.count}
                            onClick={() => setConvOffset(x => x + 100)}
                          >
                            下一页
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Tab 2: Per-Request / Per-Aggregate Token Breakdown */}
                {inspectorTab === 'requests' && (
                  <div className="awbInspectorBody">
                    <div className="awbConvToolbar">
                      <div className="awbConvToolbarLeft">
                        <div className="awbSegmented" role="group" aria-label="请求查询时间范围">
                          <button
                            type="button"
                            className={reqScope === 'session' ? 'is-active' : ''}
                            onClick={() => setReqScope('session')}
                          >
                            整条会话周期
                          </button>
                          <button
                            type="button"
                            className={reqScope === 'filter' ? 'is-active' : ''}
                            onClick={() => setReqScope('filter')}
                          >
                            当前列表日期
                          </button>
                        </div>
                        {reqData && (
                          <span className="awbPrecisionPill">
                            口径：{precisionLabel(reqData.precision)}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        className="awbBtnSecondary awbBtnSm"
                        disabled={!reqData?.items.length}
                        onClick={() => {
                          if (!selected || !reqData) return
                          const { headers, rows } = buildSessionRequestsCsv(selected, reqData)
                          const slug = sanitizeFilename(selected.title || selected.native_id)
                          downloadCsv(`awb-requests-${slug}.csv`, headers, rows)
                        }}
                      >
                        导出请求 CSV
                      </button>
                    </div>

                    {reqError && <div className="awbCallout is-err">{reqError}</div>}
                    {reqLoading && (
                      <div className="awbEmptyState">正在加载该会话的请求与 Token 明细…</div>
                    )}

                    {reqData && !reqLoading && (
                      <>
                        {reqData.items.length === 0 ? (
                          <div className="awbEmptyState">
                            所选时间范围内未查询到该会话的归属用量记录（可能跨日期边界或仅存在元数据）。
                          </div>
                        ) : (
                          <>
                            <div className="awbReqSummaryStrip tnum">
                              <div>
                                <small>当前展示总计</small>
                                <strong>{fmtCompact(requestSummary.total)}</strong>
                              </div>
                              <div>
                                <small>新输入</small>
                                <strong>{fmtCompact(requestSummary.fresh)}</strong>
                              </div>
                              <div>
                                <small>缓存读取</small>
                                <strong>
                                  {fmtCompact(requestSummary.cacheRead)}{' '}
                                  <em>
                                    {requestSummary.hitRate === null
                                      ? ''
                                      : `(${fmtPercent(requestSummary.hitRate)})`}
                                  </em>
                                </strong>
                              </div>
                              <div>
                                <small>输出</small>
                                <strong>{fmtCompact(requestSummary.output)}</strong>
                              </div>
                            </div>

                            {reqData.count > reqData.items.length && (
                              <p className="awbFinePrint tnum">
                                共 {fmt(reqData.count)} 条记录，当前展示最近 {fmt(reqData.items.length)} 条。
                              </p>
                            )}

                            <div className="awbTableWrap">
                              <table className="awbTable awbTableCompact awbReqTable">
                                <thead>
                                  <tr>
                                    <th>时间</th>
                                    <th>模型</th>
                                    <th className="num">调用</th>
                                    <th className="num">新输入</th>
                                    <th className="num">缓存读 / 命中</th>
                                    <th className="num">输出</th>
                                    <th className="num">合计</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {reqData.items.map(item => {
                                    const hr =
                                      item.input_tokens > 0
                                        ? item.cached_input_tokens / item.input_tokens
                                        : null
                                    return (
                                      <tr key={item.request_id}>
                                        <td
                                          className="tnum awbMutedCell"
                                          title={`${formatDateTime(item.occurred_at)} · ${precisionLabel(item.precision)}`}
                                        >
                                          {formatTimeShort(item.occurred_at)}
                                        </td>
                                        <td className="mono awbModelCell" title={item.model}>
                                          {item.model}
                                        </td>
                                        <td className="num tnum">
                                          {item.precision === 'counter_interval' ||
                                          (selected.agent === 'hermes' &&
                                            item.api_call_count == null)
                                            ? '未知'
                                            : requestCountLabel(item)}
                                        </td>
                                        <td className="num tnum" title={fmt(item.fresh_input_tokens)}>
                                          {fmtCompact(item.fresh_input_tokens)}
                                        </td>
                                        <td
                                          className="num tnum"
                                          title={`缓存读取 ${fmt(item.cached_input_tokens)}`}
                                        >
                                          {fmtCompact(item.cached_input_tokens)}
                                          {hr !== null && (
                                            <span className="awbMutedText">
                                              {' '}
                                              ({fmtPercent(hr)})
                                            </span>
                                          )}
                                        </td>
                                        <td className="num tnum" title={fmt(item.output_tokens)}>
                                          {fmtCompact(item.output_tokens)}
                                        </td>
                                        <td className="num tnum" title={fmt(item.total_tokens)}>
                                          <strong>{fmtCompact(item.total_tokens)}</strong>
                                        </td>
                                      </tr>
                                    )
                                  })}
                                </tbody>
                              </table>
                            </div>
                          </>
                        )}
                      </>
                    )}
                  </div>
                )}

                {/* Tab 3: Files & Source Paths */}
                {inspectorTab === 'files' && (
                  <div className="awbInspectorBody">
                    {inspectorError && (
                      <div className="awbCallout is-err">
                        文件信息读取失败：{inspectorError}
                      </div>
                    )}
                    {!inspector && !inspectorError && (
                      <div className="awbEmptyState">正在读取来源路径与文件操作记录…</div>
                    )}
                    {inspector && (
                      <div className="awbFileSection">
                        <div className="awbFileSummaryGrid tnum">
                          <div>
                            <small>原始记录磁盘大小</small>
                            <strong>{formatBytes(inspector.record_bytes)}</strong>
                            <span>
                              {selected.agent === 'hermes'
                                ? 'Hermes 使用共享数据库，无法按单条会话分摊磁盘大小'
                                : `${inspector.sources.length} 个原始文件（非运行时 RAM）`}
                            </span>
                          </div>
                          <div>
                            <small>已确认涉及文件</small>
                            <strong>{fmt(inspector.unique_file_count)}</strong>
                            <span>
                              {fmt(inspector.confirmed_event_count)} 次确认操作 ·{' '}
                              {fmt(inspector.possible_file_count)} 条待核实路径
                            </span>
                          </div>
                        </div>

                        {selected.agent === 'hermes' && inspector.payload_bytes !== null && (
                          <p className="awbFinePrint">
                            本会话消息与工具载荷约 {formatBytes(inspector.payload_bytes)}
                            ；并非数据库实际占用量，也不是内存占用。
                          </p>
                        )}

                        <h4 className="awbSubHeading">来源位置</h4>
                        <div className="awbPathList">
                          <div className="awbPathItem">
                            <div>
                              <span className="awbMetaChip">工作目录</span>
                              <code className="mono">
                                {inspector.cwd || '原始记录未提供工作目录'}
                              </code>
                            </div>
                            {inspector.cwd && (
                              <button
                                type="button"
                                className="awbBtnSecondary"
                                disabled={!isLocalDevice}
                                title={
                                  isLocalDevice
                                    ? '在 Finder 打开工作目录'
                                    : '远端设备路径需在原电脑打开'
                                }
                                onClick={() =>
                                  void revealFolder(
                                    selected.agent,
                                    selected.native_id,
                                    selected.device_id,
                                    'workspace',
                                  )
                                }
                              >
                                打开目录
                              </button>
                            )}
                          </div>

                          {inspector.sources.map(src => (
                            <div className="awbPathItem" key={src.path}>
                              <div>
                                <span className="awbMetaChip">
                                  {src.status === 'shared_database'
                                    ? '共享数据库'
                                    : src.status === 'remote'
                                      ? '远端记录'
                                      : '会话原始文件'}
                                </span>
                                <code className="mono">{src.path}</code>
                                <small className="awbMutedText tnum">
                                  {src.bytes === null
                                    ? '无法单独计算大小'
                                    : formatBytes(src.bytes)}
                                </small>
                              </div>
                              <button
                                type="button"
                                className="awbBtnSecondary"
                                disabled={!isLocalDevice}
                                title={
                                  isLocalDevice
                                    ? '在 Finder 打开所在文件夹'
                                    : '远端设备路径需在原电脑打开'
                                }
                                onClick={() =>
                                  void revealFolder(
                                    selected.agent,
                                    selected.native_id,
                                    selected.device_id,
                                    'source',
                                    src.path,
                                  )
                                }
                              >
                                打开目录
                              </button>
                            </div>
                          ))}
                        </div>

                        <h4 className="awbSubHeading">文件操作证据</h4>
                        <p className="awbFinePrint">
                          {inspector.coverage} 当前文件状态为打开详情时的本机实时核查。
                        </p>

                        {inspector.file_events.length === 0 ? (
                          <div className="awbEmptyState">
                            尚未提取到文件操作线索；不能据此判定会话没有产出文件。
                          </div>
                        ) : (
                          <div className="awbFileEventList">
                            {inspector.file_events.map((ev, idx) => (
                              <article
                                key={`${ev.source_file}:${ev.native_path}:${idx}`}
                                className="awbFileEventItem"
                              >
                                <div className="awbFileEventTop">
                                  <span
                                    className={`awbTag ${ev.relation === 'referenced' ? 'is-warn' : 'is-ok'}`}
                                  >
                                    {ev.relation === 'referenced'
                                      ? '待核实路径'
                                      : ev.relation === 'created'
                                        ? '创建'
                                        : ev.relation === 'deleted'
                                          ? '删除'
                                          : ev.relation === 'created/modified'
                                            ? '写入'
                                            : '修改'}
                                  </span>
                                  <span className="awbMutedText tnum">
                                    {formatDateTime(ev.occurred_at)} · {formatEvidence(ev.evidence)}
                                  </span>
                                </div>
                                <code className="mono awbFilePath">{ev.native_path}</code>
                                <div className="awbFileEventFoot">
                                  <small className="awbMutedText tnum">
                                    当前状态：
                                    {ev.current_state === 'present'
                                      ? `存在 · ${formatBytes(ev.current_bytes)}`
                                      : ev.current_state === 'missing'
                                        ? '本机未找到'
                                        : '远端 / 无法核查'}
                                  </small>
                                  <button
                                    type="button"
                                    className="awbBtnGhost"
                                    disabled={!isLocalDevice}
                                    onClick={() =>
                                      void revealFolder(
                                        selected.agent,
                                        selected.native_id,
                                        selected.device_id,
                                        'file',
                                        ev.native_path,
                                      )
                                    }
                                  >
                                    打开所在文件夹
                                  </button>
                                </div>
                              </article>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </section>
    </div>
  )
}
