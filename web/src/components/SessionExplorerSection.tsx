import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  DEFAULT_TZ,
  dayOf,
  fmt,
  fmtCompact,
  fmtPercent,
  formatBytes,
  formatDateTime,
  formatDuration,
  formatDurationCompact,
  formatRelative,
  formatTimeShort,
  friendlyDeviceName,
  get,
  isAbortError,
  post,
  requestCountLabel,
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
  precisionLabel,
  type Agent,
  type ArchiveStatus,
  type Conversation,
  type ConversationItem,
  type ConversationOutline,
  type ConversationTurnMeta,
  type DaySession,
  type SessionBrowser,
  type SessionInspector,
  type SessionJumpTarget,
  type SessionPreparing,
  type SessionRequestsResponse,
  type SubagentChild,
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

function cleanUserPromptBody(raw: string): string {
  if (!raw) return ''
  return raw.replace(/^\s*<USER_REQUEST>\s*/i, '').replace(/\s*<\/USER_REQUEST>\s*$/i, '')
}

type TrajectoryBlock =
  | {
      kind: 'message'
      msg: ConversationItem
      turnMeta?: ConversationTurnMeta
    }
  | {
      kind: 'capsule'
      id: string
      steps: ConversationItem[]
      turnMeta?: ConversationTurnMeta
    }

function buildTrajectoryBlocks(
  items: ConversationItem[],
  turnByMsgId: Map<string, ConversationTurnMeta>,
): TrajectoryBlock[] {
  const blocks: TrajectoryBlock[] = []
  let i = 0
  while (i < items.length) {
    const cur = items[i]
    if (cur.role === 'user') {
      blocks.push({
        kind: 'message',
        msg: cur,
        turnMeta: turnByMsgId.get(cur.id),
      })
      i += 1
      continue
    }
    // Group consecutive non-user messages in the same turn
    const run: ConversationItem[] = []
    while (i < items.length && items[i].role !== 'user') {
      run.push(items[i])
      i += 1
    }
    if (run.length <= 1) {
      blocks.push({ kind: 'message', msg: run[0] })
    } else {
      const intermediate = run.slice(0, -1)
      const finalReply = run[run.length - 1]
      blocks.push({
        kind: 'capsule',
        id: `cap-${intermediate[0].id}`,
        steps: intermediate,
      })
      blocks.push({ kind: 'message', msg: finalReply })
    }
  }
  return blocks
}

export interface SessionExplorerSectionProps {
  csrf: string
  deviceId: string
  archiveStatus: ArchiveStatus | null
  dashboardStart: string
  dashboardEnd: string
  dashboardAgent?: Agent | ''
  dashboardModel?: string
  dashboardAgents: string[]
  tick: number
  jumpTarget: SessionJumpTarget | null
  onJumpConsumed: () => void
  onCountChange?: (count: number | undefined) => void
  nexusMode?: boolean
  embedded?: boolean
}

type InspectorTab = 'conversation' | 'requests' | 'files'
type ReaderMode = 'trajectory' | 'key' | 'full'

export function SessionExplorerSection({
  csrf,
  deviceId,
  archiveStatus,
  dashboardStart,
  dashboardEnd,
  dashboardAgent = '',
  dashboardModel = '',
  tick,
  jumpTarget,
  onJumpConsumed,
  onCountChange,
  nexusMode = false,
  embedded = false,
}: SessionExplorerSectionProps) {
  const sessionStart = dashboardStart
  const sessionEnd = dashboardEnd
  const effectiveAgent: Agent | '' = nexusMode ? 'nexus' : dashboardAgent

  const [sessionScope, setSessionScope] = useState<'conversation' | 'internal' | 'all'>(
    nexusMode ? 'all' : 'conversation',
  )
  const [nexusSourceFilter, setNexusSourceFilter] = useState<'' | 'nexus_task' | 'nexus_brain'>('')
  const [sessionSearch, setSessionSearch] = useState('')
  const [sessionQuery, setSessionQuery] = useState('')
  const [highlightOverride, setHighlightOverride] = useState('')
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
  const [pinnedSession, setPinnedSession] = useState<DaySession | null>(null)
  const [expandedParents, setExpandedParents] = useState<Record<string, boolean>>({})
  const [focusReader, setFocusReader] = useState(false)
  const [showOutline, setShowOutline] = useState(true)
  const [expandedCapsules, setExpandedCapsules] = useState<Record<string, boolean>>({})
  const [scrollToMsgId, setScrollToMsgId] = useState<string | null>(null)

  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('conversation')
  const [readerMode, setReaderMode] = useState<ReaderMode>('trajectory')
  const [convOffset, setConvOffset] = useState(0)
  const [conversation, setConversation] = useState<Conversation | null>(null)
  const [outline, setOutline] = useState<ConversationOutline | null>(null)
  const [convError, setConvError] = useState('')
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [copiedConvMd, setCopiedConvMd] = useState(false)
  const [hitCursor, setHitCursor] = useState(0)

  const [reqScope, setReqScope] = useState<'session' | 'filter'>('session')
  const [reqData, setReqData] = useState<SessionRequestsResponse | null>(null)
  const [reqLoading, setReqLoading] = useState(false)
  const [reqError, setReqError] = useState('')

  const [inspector, setInspector] = useState<SessionInspector | null>(null)
  const [inspectorError, setInspectorError] = useState('')
  const [folderStatus, setFolderStatus] = useState('')

  const filtersRef = useRef('')
  const pageRef = useRef(0)
  const msgContainerRef = useRef<HTMLDivElement | null>(null)

  const invalidRange = !sessionStart || !sessionEnd || sessionStart > sessionEnd
  const backendConvView: 'key' | 'full' = readerMode === 'key' ? 'key' : 'full'
  const activeHighlight = highlightOverride || sessionQuery

  // Direct single-session resolver (guarantees 0 blindspots across all history & subagents!)
  const selectByIdentity = useCallback(
    (
      targetAgent: Agent,
      targetNativeId: string,
      targetDeviceId?: string,
      desiredTab: InspectorTab = 'conversation',
      highlight?: string,
    ) => {
      setInspectorTab(desiredTab)
      setConvOffset(0)
      setExpandedCapsules({})
      setFolderStatus('')
      if (highlight !== undefined) setHighlightOverride(highlight)

      const existing = browser?.sessions.find(
        row =>
          row.agent === targetAgent &&
          row.native_id === targetNativeId &&
          (!targetDeviceId || row.device_id === targetDeviceId),
      )
      if (existing) {
        setSelected(existing)
        return
      }

      const params = targetDeviceId
        ? `?device_id=${encodeURIComponent(targetDeviceId)}`
        : ''
      get<DaySession>(
        `/v1/mvp/activity/sessions/${targetAgent}/${encodeURIComponent(targetNativeId)}/summary${params}`,
      )
        .then(summaryRow => {
          setPinnedSession(summaryRow)
          setSelected(summaryRow)
        })
        .catch(e => {
          if (!isAbortError(e)) {
            setError(`无法定位目标会话：${String(e)}`)
          }
        })
    },
    [browser?.sessions],
  )

  // Handle jump from Overview, Heatmap, or Cmd+K
  useEffect(() => {
    if (!jumpTarget) return
    if (jumpTarget.native_id && jumpTarget.agent) {
      selectByIdentity(
        jumpTarget.agent,
        jumpTarget.native_id,
        jumpTarget.device_id || undefined,
        jumpTarget.inspector_tab || 'conversation',
        jumpTarget.query_highlight || '',
      )
    }
    onJumpConsumed()
  }, [jumpTarget, selectByIdentity, onJumpConsumed])

  // Debounce search input
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSessionQuery(sessionSearch.trim())
      if (sessionSearch.trim()) setHighlightOverride('')
    }, 300)
    return () => window.clearTimeout(timer)
  }, [sessionSearch])

  // Fetch session list with SWR cache + 202 building retry
  useEffect(() => {
    const effectiveScope = nexusMode ? 'all' : sessionScope
    // Only hide Antigravity subagents in top-level conversation mode (they fold under parents there!);
    // in 'internal' or 'all' mode, expose them directly so zero sessions are unreachable!
    const excludeAgSubagents = nexusMode ? true : effectiveScope === 'conversation'
    const effectiveModel = nexusMode ? '' : dashboardModel

    const filterKey = JSON.stringify([
      nexusMode,
      sessionStart,
      sessionEnd,
      effectiveAgent,
      effectiveModel,
      effectiveScope,
      excludeAgSubagents,
      nexusSourceFilter,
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
      session_scope: effectiveScope,
      exclude_antigravity_subagents: String(excludeAgSubagents),
      exclude_nexus: nexusMode ? 'false' : 'true',
      search_in: sessionSearchIn,
      sort: sessionSort,
      min_text: String(sessionMinText),
      min_duration: String(sessionMinDuration),
      has_files: String(sessionHasFiles),
      limit: '100',
      offset: String(sessionOffset),
    })
    if (effectiveAgent) params.set('agent', effectiveAgent)
    if (effectiveModel) params.set('model', effectiveModel)
    if (nexusMode && nexusSourceFilter) params.set('session_source', nexusSourceFilter)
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
    nexusMode,
    sessionStart,
    sessionEnd,
    effectiveAgent,
    dashboardModel,
    sessionScope,
    nexusSourceFilter,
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
    onCountChange,
  ])

  const displayedSessions = useMemo(() => {
    const base = browser?.sessions || []
    if (!pinnedSession) return base
    const exists = base.some(
      r =>
        r.device_id === pinnedSession.device_id &&
        r.agent === pinnedSession.agent &&
        r.native_id === pinnedSession.native_id,
    )
    return exists ? base : [pinnedSession, ...base]
  }, [browser?.sessions, pinnedSession])

  // Auto-select first session on desktop when nothing is selected
  useEffect(() => {
    if (!displayedSessions.length) return
    if (window.matchMedia('(max-width: 920px)').matches) return
    setSelected(current => {
      if (current) {
        const hit = displayedSessions.find(
          r =>
            r.device_id === current.device_id &&
            r.agent === current.agent &&
            r.native_id === current.native_id,
        )
        if (hit) return hit
        return current
      }
      return displayedSessions[0]
    })
  }, [displayedSessions])

  // Fetch full-lifecycle conversation (unclipped by dashboard range so Turn #1 is never lost!)
  useEffect(() => {
    if (!selected) return
    const params = new URLSearchParams({
      tz: DEFAULT_TZ,
      view: backendConvView,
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
  }, [selected, convOffset, backendConvView, tick])

  // Fetch Conversation Turn Outline & Parent/Subagent links
  useEffect(() => {
    if (!selected) {
      setOutline(null)
      return
    }
    const params = new URLSearchParams({
      tz: DEFAULT_TZ,
      view: backendConvView,
      device_id: selected.device_id,
    })
    const url = `/v1/mvp/activity/sessions/${selected.agent}/${encodeURIComponent(selected.native_id)}/outline?${params}`
    const cacheVersion = String(tick)
    const cached = swrCache.get<ConversationOutline>(url)
    if (cached) {
      setOutline(cached.data)
      if (swrCache.isFresh(cached, cacheVersion, 60_000)) return
    } else {
      setOutline(null)
    }

    let cancelled = false
    const ctrl = new AbortController()
    get<ConversationOutline>(url, ctrl.signal)
      .then(res => {
        if (!cancelled) {
          swrCache.set(url, res, cacheVersion)
          setOutline(res)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
      ctrl.abort()
    }
  }, [selected, backendConvView, tick])

  // Scroll to target message after Turn Outline jump
  useEffect(() => {
    if (!scrollToMsgId || !conversation || !msgContainerRef.current) return
    const targetEl = msgContainerRef.current.querySelector<HTMLElement>(
      `[data-msg-id="${CSS.escape(scrollToMsgId)}"]`,
    )
    if (targetEl) {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' })
      setScrollToMsgId(null)
    }
  }, [scrollToMsgId, conversation])

  // Auto-scroll to first search highlight when activeHighlight changes
  useEffect(() => {
    if (!activeHighlight || !conversation || !msgContainerRef.current) return
    const marks = msgContainerRef.current.querySelectorAll<HTMLElement>('mark.awbSearchMark')
    setHitCursor(0)
    if (marks.length > 0) {
      marks[0].scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }, [activeHighlight, conversation])

  // Fetch inspector (files & sources)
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

  // Lazy-fetch per-request Token breakdown when Requests tab is active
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

  const turnByMsgId = useMemo(() => {
    const map = new Map<string, ConversationTurnMeta>()
    for (const t of outline?.turns || []) {
      if (t.message_id) map.set(t.message_id, t)
    }
    return map
  }, [outline])

  const trajectoryBlocks = useMemo<TrajectoryBlock[]>(() => {
    const items = conversation?.items || []
    if (readerMode !== 'trajectory') {
      return items.map(msg => ({
        kind: 'message',
        msg,
        turnMeta: turnByMsgId.get(msg.id),
      }))
    }
    return buildTrajectoryBlocks(items, turnByMsgId)
  }, [conversation?.items, readerMode, turnByMsgId])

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

  function openSession(row: DaySession) {
    setSelected(row)
    setConvOffset(0)
    setExpandedCapsules({})
    setFolderStatus('')
  }

  function openSubagentChild(child: SubagentChild) {
    selectByIdentity(child.agent, child.native_id, child.device_id, 'conversation')
  }

  function jumpToTurn(turn: ConversationTurnMeta) {
    const targetPageOffset = Math.floor(turn.view_index / 100) * 100
    if (targetPageOffset !== convOffset) {
      setConvOffset(targetPageOffset)
    }
    setScrollToMsgId(turn.message_id)
  }

  function stepSearchHit(delta: number) {
    if (!msgContainerRef.current) return
    const marks = msgContainerRef.current.querySelectorAll<HTMLElement>('mark.awbSearchMark')
    if (!marks.length) return
    const next = (hitCursor + delta + marks.length) % marks.length
    setHitCursor(next)
    marks[next].scrollIntoView({ behavior: 'smooth', block: 'center' })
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
  const activeSubagents = outline?.subagents?.length
    ? outline.subagents
    : selected?.subagents || []

  return (
    <div className="awbStack">
      <section
        className={`awbCard awbSessionShell${embedded ? ' is-embedded' : ''}`}
        aria-label={nexusMode ? 'Nexus 原始 CLI 会话归档' : '对话回溯工作台'}
      >
        {/* Compact Single-Card Workbench Toolbar (Inherits Global Date & Platform!) */}
        <div className="awbSessionToolbar">
          <div className="awbToolbarRow">
            {nexusMode ? (
              <div className="awbAgentPills" role="group" aria-label="按 Nexus CLI 来源筛选">
                {(
                  [
                    ['', '全部 CLI 记录'],
                    ['nexus_task', '任务执行 CLI'],
                    ['nexus_brain', '后台大脑 CLI'],
                  ] as const
                ).map(([srcKey, srcLabel]) => {
                  const active = nexusSourceFilter === srcKey
                  return (
                    <button
                      key={srcKey || 'all'}
                      type="button"
                      className={`awbPill${active ? ' is-active' : ''}`}
                      aria-pressed={active}
                      onClick={() => {
                        setNexusSourceFilter(srcKey)
                        setSelected(null)
                      }}
                    >
                      <span>{srcLabel}</span>
                    </button>
                  )
                })}
              </div>
            ) : (
              <div className="awbSegmented" role="group" aria-label="会话层级筛选">
                {(
                  [
                    ['conversation', '顶层对话（含折叠子代理）'],
                    ['internal', '后台与子代理'],
                    ['all', '全部平铺'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className={sessionScope === key ? 'is-active' : ''}
                    aria-pressed={sessionScope === key}
                    onClick={() => {
                      setSessionScope(key)
                      setPinnedSession(null)
                      setSelected(null)
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}

            <div className="awbSearchBox">
              <input
                type="search"
                value={sessionSearch}
                maxLength={120}
                onChange={e => {
                  setSessionSearch(e.target.value)
                  setPinnedSession(null)
                }}
                placeholder="筛选标题、正文或文件路径（全历史 ⌘K）…"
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

            <span className="awbPillStatic tnum">
              {browser
                ? `共 ${fmt(browser.session_count)} 条`
                : loading
                  ? '读取中…'
                  : '待读取'}
            </span>
          </div>

          <div className="awbToolbarRow awbToolbarSub">
            <div className="awbQuickSort" role="group" aria-label="快速排序">
              {(
                [
                  ['recent', '最近活动'],
                  ['tokens_desc', 'Token 最多'],
                  ['duration_desc', '用时最长'],
                  ['text_desc', '文字最多'],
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

            <div className="awbToolbarSubRight">
              <details className="awbAdvDetails">
                <summary>
                  高级筛选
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
                      <option value="tokens_desc">Token 最多</option>
                      <option value="tokens_asc">Token 最少</option>
                      <option value="duration_desc">用时最长</option>
                      <option value="duration_asc">用时最短</option>
                      <option value="text_desc">文字最多</option>
                      <option value="messages_desc">消息最多</option>
                      <option value="files_desc">涉及文件最多</option>
                      <option value="storage_desc">记录体积最大</option>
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
                      setHighlightOverride('')
                      setSessionSearchIn('all')
                      setSessionSort('recent')
                      setSessionMinText(0)
                      setSessionMinDuration(0)
                      setSessionHasFiles(false)
                    }}
                  >
                    重置
                  </button>
                </div>
              </details>

              {browser && browser.session_count > 100 && (
                <div className="awbPagerBtns tnum">
                  <span className="awbMutedText">
                    {sessionOffset + 1}–{Math.min(sessionOffset + 100, browser.session_count)}
                  </span>
                  <button
                    type="button"
                    className="awbBtnSecondary awbBtnSm"
                    disabled={loading || sessionOffset === 0}
                    onClick={() => setSessionOffset(o => Math.max(0, o - 100))}
                  >
                    上一页
                  </button>
                  <button
                    type="button"
                    className="awbBtnSecondary awbBtnSm"
                    disabled={loading || sessionOffset + 100 >= browser.session_count}
                    onClick={() => setSessionOffset(o => o + 100)}
                  >
                    下一页
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {invalidRange && (
          <div className="awbCallout is-err" role="alert">
            开始日期不能晚于结束日期。
          </div>
        )}
        {error && (
          <div className="awbCallout is-err" role="alert">
            {error}
          </div>
        )}

        {preparing && (
          <div className="awbProgressBanner" role="status">
            <div className="awbProgressHead tnum">
              <span>
                正在构建会话索引：{fmt(preparing.done)} / {fmt(preparing.total)} 项（每 2 秒自动续读）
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
          </div>
        )}

        {/* Viewport-Locked Master-Detail Split View */}
        <div
          className={`awbMasterDetail awbWorkbenchSplit${
            selected ? ' has-selection' : ''
          }${focusReader ? ' is-focus-reader' : ''}`}
        >
          {/* Left: Session List with Parent ↳ Subagent Folding Tree */}
          {!focusReader && (
            <div className="awbSessionList" aria-label="会话列表">
              {loading && !browser && !preparing && (
                <div className="awbEmptyState">正在读取所选时段的对话列表…</div>
              )}

              {displayedSessions.map(row => {
                const meta = getAgentMeta(row.agent)
                const rowKey = `${row.device_id}:${row.agent}:${row.native_id}`
                const isSelected =
                  selected?.device_id === row.device_id &&
                  selected?.agent === row.agent &&
                  selected?.native_id === row.native_id
                const isPinned =
                  pinnedSession?.device_id === row.device_id &&
                  pinnedSession?.agent === row.agent &&
                  pinnedSession?.native_id === row.native_id &&
                  !browser?.sessions.some(
                    b =>
                      b.device_id === row.device_id &&
                      b.agent === row.agent &&
                      b.native_id === row.native_id,
                  )
                const devName = friendlyDeviceName(row.device_name)
                const tok = row.session_total_tokens
                const partial = row.session_tokens_partial
                const subCount = row.subagent_count || 0
                const subOpen = !!expandedParents[rowKey]

                return (
                  <div key={rowKey} className="awbSessionTreeGroup">
                    <article
                      className={`awbSessionCard${isSelected ? ' is-selected' : ''}`}
                      onClick={() => openSession(row)}
                    >
                      <div className="awbSessionCardTop">
                        {isPinned && <span className="awbTag is-info">跨期定位</span>}
                        {nexusMode ? (
                          <span
                            className={`awbAgentChip ${
                              row.session_source === 'nexus_task'
                                ? 'awbNexusChipTask'
                                : 'awbNexusChipBrain'
                            }`}
                          >
                            <i
                              style={{
                                background:
                                  row.session_source === 'nexus_task'
                                    ? 'var(--ok-fg)'
                                    : 'var(--agent-nexus)',
                              }}
                            />
                            {row.session_source === 'nexus_task'
                              ? '任务执行'
                              : row.session_source === 'nexus_brain'
                                ? '后台大脑'
                                : 'Nexus CLI'}
                          </span>
                        ) : (
                          <span
                            className="awbAgentChip"
                            style={{ background: meta.soft, color: meta.ink }}
                          >
                            <i style={{ background: meta.color }} />
                            {meta.label}
                          </span>
                        )}
                        <span className="awbMetaChip">{devName}</span>
                        {row.parent_session_id && (
                          <span className="awbMetaChip">子代理</span>
                        )}
                        <span className="awbCardTime tnum" title={formatDateTime(row.last_at)}>
                          {formatRelative(row.last_at)}
                        </span>
                      </div>

                      <h4 className="awbSessionCardTitle" title={row.title}>
                        <HighlightText text={row.title} highlight={activeHighlight} />
                      </h4>

                      <p className="awbSessionCardPreview">
                        <HighlightText
                          text={
                            row.match
                              ? `[${row.match.type}] ${row.match.excerpt}`
                              : row.preview || '点击查看完整对话与逐轮执行轨迹'
                          }
                          highlight={activeHighlight}
                        />
                      </p>

                      <div className="awbSessionCardFoot tnum">
                        <span className={`awbTokenPill${tok == null ? ' is-missing' : ''}`}>
                          {tok == null
                            ? 'Token 暂无'
                            : `${partial ? '≥ ' : ''}${fmtCompact(tok)} Tok`}
                        </span>
                        {row.messages > 0 && <span>{fmt(row.messages)} 消息</span>}
                        {row.agent_ms > 0 && <span>{formatDurationCompact(row.agent_ms)}</span>}
                        {row.file_count > 0 && <span>{fmt(row.file_count)} 文件</span>}

                        {subCount > 0 && (
                          <button
                            type="button"
                            className={`awbSubagentTreeBtn${subOpen ? ' is-open' : ''}`}
                            onClick={e => {
                              e.stopPropagation()
                              setExpandedParents(prev => ({
                                ...prev,
                                [rowKey]: !prev[rowKey],
                              }))
                            }}
                            title="展开或收起该对话派生的子代理会话"
                          >
                            <span>
                              {subOpen ? '▾' : '▸'} {subCount} 子代理
                              {row.subagent_total_tokens != null
                                ? ` · ${fmtCompact(row.subagent_total_tokens)}`
                                : ''}
                            </span>
                          </button>
                        )}
                      </div>
                    </article>

                    {subCount > 0 && subOpen && row.subagents && (
                      <div className="awbSubagentChildrenList" role="group" aria-label="派生子代理列表">
                        {row.subagents.map(child => {
                          const childSelected =
                            selected?.device_id === child.device_id &&
                            selected?.agent === child.agent &&
                            selected?.native_id === child.native_id
                          return (
                            <button
                              key={`${child.device_id}:${child.agent}:${child.native_id}`}
                              type="button"
                              className={`awbSubagentChildRow${childSelected ? ' is-selected' : ''}`}
                              onClick={() => openSubagentChild(child)}
                            >
                              <span className="awbSubagentBranch" aria-hidden="true">
                                ↳
                              </span>
                              <span className="awbSubagentChildTitle" title={child.title}>
                                {child.title}
                              </span>
                              {child.session_total_tokens != null && (
                                <em className="awbTokenPill tnum">
                                  {fmtCompact(child.session_total_tokens)}
                                </em>
                              )}
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })}

              {browser && !loading && displayedSessions.length === 0 && (
                <div className="awbEmptyState">
                  所选区间内没有匹配的会话。可点击顶部日期条切至「全历史」或按 <kbd className="awbKbd">⌘K</kbd> 跨全历史检索。
                </div>
              )}
            </div>
          )}

          {/* Right: Agent-Native Trajectory Reader & Deep Inspector */}
          <div className="awbInspectorPane" aria-label="对话轨迹深度阅读器">
            {!selected ? (
              <div className="awbInspectorEmpty">
                <strong>选择左侧任意对话开始回溯</strong>
                <p>查看结构化对话记录、折叠工具轨迹、提问目录锚点、逐请求 Token 明细与关联文件。</p>
              </div>
            ) : (
              <>
                <div className="awbInspectorHead">
                  <div className="awbInspectorTopActions">
                    <button
                      type="button"
                      className="awbMobileBack"
                      onClick={() => setSelected(null)}
                    >
                      ← 返回会话列表
                    </button>

                    {outline?.parent_session && (
                      <button
                        type="button"
                        className="awbParentJumpBar"
                        onClick={() =>
                          selectByIdentity(
                            outline.parent_session!.agent,
                            outline.parent_session!.native_id,
                            outline.parent_session!.device_id,
                            'conversation',
                          )
                        }
                      >
                        <span>↑ 当前为子代理执行 · 返回父对话：</span>
                        <strong>{outline.parent_session.title}</strong>
                      </button>
                    )}

                    <div className="awbInspectorRightBtns">
                      <button
                        type="button"
                        className={`awbBtnGhost awbBtnSm${focusReader ? ' is-active' : ''}`}
                        onClick={() => setFocusReader(v => !v)}
                        title="隐藏左侧列表，开启全宽沉浸阅读"
                      >
                        {focusReader ? '退出宽屏' : '⤢ 沉浸宽屏'}
                      </button>
                    </div>
                  </div>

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
                          ? '后台 / 子代理'
                          : selected.session_kind === 'interactive'
                            ? '顶层对话'
                            : '历史记录'}
                      </span>
                      <span className="awbMutedText tnum">
                        {formatDateTime(selected.first_at)} — {formatTimeShort(selected.last_at)}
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
                      <small>提问轮次 / 消息</small>
                      <strong>
                        {fmt(outline?.turn_count ?? selected.user_turns)} /{' '}
                        {fmt(outline?.total_messages_full ?? selected.messages)}
                      </strong>
                    </div>
                    <div>
                      <small>累计执行用时</small>
                      <strong>{formatDuration(selected.agent_ms)}</strong>
                    </div>
                    <div>
                      <small>确认文件 / 子代理</small>
                      <strong>
                        {inspector ? fmt(inspector.unique_file_count) : fmt(selected.file_count)}
                        {activeSubagents.length > 0 ? ` · ${activeSubagents.length} 子代理` : ''}
                      </strong>
                    </div>
                  </div>

                  {activeSubagents.length > 0 && (
                    <div className="awbInlineSubagentStrip">
                      <span className="awbMutedText">派生子代理：</span>
                      <div className="awbInlineSubagentChips">
                        {activeSubagents.slice(0, 8).map(ch => (
                          <button
                            key={ch.native_id}
                            type="button"
                            className="awbSubagentBadgeBtn"
                            onClick={() => openSubagentChild(ch)}
                            title={`跳转回溯子代理：${ch.title}`}
                          >
                            <span>↳ {ch.title.slice(0, 26)}</span>
                            {ch.session_total_tokens != null && (
                              <b className="tnum">{fmtCompact(ch.session_total_tokens)}</b>
                            )}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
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
                    对话与执行轨迹
                    {outline ? ` (${fmt(outline.turn_count)} 轮)` : ''}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={inspectorTab === 'requests'}
                    className={inspectorTab === 'requests' ? 'is-active' : ''}
                    onClick={() => setInspectorTab('requests')}
                  >
                    逐请求 Token 明细
                    {reqData ? ` (${fmt(reqData.count)})` : ''}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={inspectorTab === 'files'}
                    className={inspectorTab === 'files' ? 'is-active' : ''}
                    onClick={() => setInspectorTab('files')}
                  >
                    涉及文件与路径
                    {inspector ? ` (${fmt(inspector.unique_file_count)})` : ''}
                  </button>
                </div>

                {folderStatus && (
                  <div className="awbStatusStrip" role="status">
                    {folderStatus}
                  </div>
                )}

                {/* Tab 1: Structured Conversation & Trajectory Reader */}
                {inspectorTab === 'conversation' && (
                  <div className="awbInspectorBody awbReaderBody">
                    <div className="awbConvToolbar">
                      <div className="awbConvToolbarLeft">
                        <div className="awbSegmented" role="group" aria-label="对话轨迹模式">
                          <button
                            type="button"
                            className={readerMode === 'trajectory' ? 'is-active' : ''}
                            onClick={() => {
                              setReaderMode('trajectory')
                              setConvOffset(0)
                            }}
                          >
                            轨迹聚合
                          </button>
                          <button
                            type="button"
                            className={readerMode === 'key' ? 'is-active' : ''}
                            onClick={() => {
                              setReaderMode('key')
                              setConvOffset(0)
                            }}
                          >
                            仅关键问答
                          </button>
                          <button
                            type="button"
                            className={readerMode === 'full' ? 'is-active' : ''}
                            onClick={() => {
                              setReaderMode('full')
                              setConvOffset(0)
                            }}
                          >
                            完整平铺
                          </button>
                        </div>

                        {activeHighlight && (
                          <div className="awbHitNavPill tnum">
                            <span>高亮「{activeHighlight}」</span>
                            <button
                              type="button"
                              onClick={() => stepSearchHit(-1)}
                              title="上一处命中"
                            >
                              ↑
                            </button>
                            <button
                              type="button"
                              onClick={() => stepSearchHit(1)}
                              title="下一处命中"
                            >
                              ↓
                            </button>
                            {highlightOverride && (
                              <button
                                type="button"
                                onClick={() => setHighlightOverride('')}
                                title="清除高亮"
                              >
                                ×
                              </button>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="awbExportGroup">
                        {(outline?.turns?.length || 0) > 1 && (
                          <button
                            type="button"
                            className={`awbBtnGhost awbBtnSm${showOutline ? ' is-active' : ''}`}
                            onClick={() => setShowOutline(v => !v)}
                          >
                            {showOutline ? '隐藏提问目录' : `提问目录 (${outline?.turns.length})`}
                          </button>
                        )}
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
                          {copiedConvMd ? '✓ 已复制 MD' : '复制 MD'}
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
                          导出 MD
                        </button>
                      </div>
                    </div>

                    <div
                      className={`awbReaderGrid${
                        showOutline && (outline?.turns?.length || 0) > 1 ? ' has-outline' : ''
                      }`}
                    >
                      <div className="awbMessageScroll" ref={msgContainerRef}>
                        {convError && <div className="awbCallout is-err">{convError}</div>}
                        {conversation === null && !convError && (
                          <div className="awbEmptyState">正在读取对话与执行轨迹…</div>
                        )}
                        {conversation?.count === 0 && (
                          <div className="awbEmptyState">该会话暂无已归档的文本消息正文。</div>
                        )}

                        <div className="awbMessageList">
                          {trajectoryBlocks.map(block => {
                            if (block.kind === 'capsule') {
                              const open = !!expandedCapsules[block.id]
                              return (
                                <div key={block.id} className="awbTrajectoryCapsule">
                                  <button
                                    type="button"
                                    className={`awbCapsuleToggle${open ? ' is-open' : ''}`}
                                    aria-expanded={open}
                                    onClick={() =>
                                      setExpandedCapsules(prev => ({
                                        ...prev,
                                        [block.id]: !prev[block.id],
                                      }))
                                    }
                                  >
                                    <span className="awbCapsuleDot" aria-hidden="true" />
                                    <strong>
                                      {open ? '▾ 收起中间执行轨迹' : '▸ 展开中间执行轨迹'}
                                    </strong>
                                    <span className="awbMutedText tnum">
                                      共 {block.steps.length} 步中间响应 / 工具协作（
                                      {formatTimeShort(block.steps[0].occurred_at)}）
                                    </span>
                                  </button>

                                  {open && (
                                    <div className="awbCapsuleSteps">
                                      {block.steps.map((step, sIdx) => (
                                        <div key={step.id} className="awbCapsuleStepItem">
                                          <div className="awbMsgHead">
                                            <div className="awbMsgRole">
                                              <strong>中间步骤 #{sIdx + 1}</strong>
                                              <span className="tnum">
                                                {formatDateTime(step.occurred_at)}
                                              </span>
                                            </div>
                                            {step.body && (
                                              <button
                                                type="button"
                                                className="awbCopyBtn"
                                                onClick={() => void copyMessage(step.id, step.body)}
                                              >
                                                {copiedId === step.id ? '✓ 已复制' : '复制'}
                                              </button>
                                            )}
                                          </div>
                                          {step.body ? (
                                            <div className="awbMsgBody">
                                              <MarkdownMessage
                                                content={step.body}
                                                highlight={activeHighlight}
                                              />
                                            </div>
                                          ) : (
                                            <div className="awbMsgBody is-empty">
                                              （结构化工具或非文本步骤）
                                            </div>
                                          )}
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              )
                            }

                            const msg = block.msg
                            const tMeta = block.turnMeta
                            const isUser = msg.role === 'user'
                            const displayBody = isUser ? cleanUserPromptBody(msg.body) : msg.body
                            const isOmitted =
                              msg.content_state === 'stats_only' ||
                              msg.content_state === 'missing' ||
                              !!msg.omission_reason

                            return (
                              <article
                                key={msg.id}
                                data-msg-id={msg.id}
                                className={`awbMsgItem ${isUser ? 'is-user' : 'is-assistant'}`}
                              >
                                <div className="awbMsgHead">
                                  <div className="awbMsgRole">
                                    {tMeta && (
                                      <span className="awbTurnBadge tnum">
                                        #{tMeta.turn_number}
                                      </span>
                                    )}
                                    <strong>{isUser ? '用户提问' : 'Agent 回复'}</strong>
                                    <span className="tnum">{formatDateTime(msg.occurred_at)}</span>

                                    {tMeta && (
                                      <span className="awbTurnMetaStrip tnum">
                                        {tMeta.duration_ms > 0 && (
                                          <em>耗时 {formatDurationCompact(tMeta.duration_ms)}</em>
                                        )}
                                        {tMeta.turn_tokens != null && (
                                          <em>{fmtCompact(tMeta.turn_tokens)} Tok</em>
                                        )}
                                        {tMeta.files_count > 0 && (
                                          <em title={tMeta.files_touched.join(', ')}>
                                            涉及 {tMeta.files_count} 文件
                                          </em>
                                        )}
                                        {tMeta.models[0] && (
                                          <em className="mono">{tMeta.models[0]}</em>
                                        )}
                                      </span>
                                    )}

                                    {isOmitted && (
                                      <span className="awbTag is-warn">
                                        {msg.content_state === 'stats_only'
                                          ? '仅统计（正文未归档）'
                                          : msg.omission_reason || '正文省略'}
                                      </span>
                                    )}
                                  </div>
                                  {displayBody && (
                                    <button
                                      type="button"
                                      className="awbCopyBtn"
                                      onClick={() => void copyMessage(msg.id, displayBody)}
                                    >
                                      {copiedId === msg.id ? '✓ 已复制' : '复制'}
                                    </button>
                                  )}
                                </div>
                                {displayBody ? (
                                  <div className="awbMsgBody">
                                    <MarkdownMessage
                                      content={displayBody}
                                      highlight={activeHighlight}
                                    />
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
                          <div className="awbPaginationBar tnum" style={{ marginTop: '12px' }}>
                            <span>
                              第 {convOffset + 1}–{Math.min(convOffset + 100, conversation.count)} /{' '}
                              {conversation.count} 条消息
                            </span>
                            <div className="awbPagerBtns">
                              <button
                                type="button"
                                className="awbBtnSecondary awbBtnSm"
                                disabled={convOffset === 0}
                                onClick={() => setConvOffset(x => Math.max(0, x - 100))}
                              >
                                上一页
                              </button>
                              <button
                                type="button"
                                className="awbBtnSecondary awbBtnSm"
                                disabled={convOffset + 100 >= conversation.count}
                                onClick={() => setConvOffset(x => x + 100)}
                              >
                                下一页
                              </button>
                            </div>
                          </div>
                        )}
                      </div>

                      {/* Right-Edge Turn Outline Minimap */}
                      {showOutline && (outline?.turns?.length || 0) > 1 && (
                        <aside className="awbTurnOutline" aria-label="提问轮次目录大纲">
                          <div className="awbTurnOutlineHead">
                            <strong>提问目录</strong>
                            <span className="tnum">{outline?.turns.length} 轮</span>
                          </div>
                          <div className="awbTurnOutlineList">
                            {outline?.turns.map(turn => (
                              <button
                                key={`${turn.turn_number}:${turn.message_id}`}
                                type="button"
                                className="awbTurnOutlineItem"
                                onClick={() => jumpToTurn(turn)}
                                title={turn.preview}
                              >
                                <div className="awbTurnOutlineTop tnum">
                                  <b>#{turn.turn_number}</b>
                                  <span>{turn.occurred_at.slice(11, 16)}</span>
                                  {turn.turn_tokens != null && (
                                    <em>{fmtCompact(turn.turn_tokens)}</em>
                                  )}
                                </div>
                                <p>{turn.preview}</p>
                              </button>
                            ))}
                          </div>
                        </aside>
                      )}
                    </div>
                  </div>
                )}

                {/* Tab 2: Per-Request Token Breakdown */}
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
                            整条会话生命周期
                          </button>
                          <button
                            type="button"
                            className={reqScope === 'filter' ? 'is-active' : ''}
                            onClick={() => setReqScope('filter')}
                          >
                            仅当前筛选区间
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
                        导出 CSV
                      </button>
                    </div>

                    {reqError && <div className="awbCallout is-err">{reqError}</div>}
                    {reqLoading && (
                      <div className="awbEmptyState">正在加载该会话的逐请求 Token 明细…</div>
                    )}

                    {reqData && !reqLoading && (
                      <>
                        {reqData.items.length === 0 ? (
                          <div className="awbEmptyState">
                            所选时间范围内未查询到该会话的归属用量记录。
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
                                        <td className="tnum awbMutedCell">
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
                                        <td className="num tnum">
                                          {fmtCompact(item.fresh_input_tokens)}
                                        </td>
                                        <td className="num tnum">
                                          {fmtCompact(item.cached_input_tokens)}
                                          {hr !== null && (
                                            <span className="awbMutedText">
                                              {' '}
                                              ({fmtPercent(hr)})
                                            </span>
                                          )}
                                        </td>
                                        <td className="num tnum">
                                          {fmtCompact(item.output_tokens)}
                                        </td>
                                        <td className="num tnum">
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
                                ? 'Hermes 使用共享数据库'
                                : `${inspector.sources.length} 个原始文件`}
                            </span>
                          </div>
                          <div>
                            <small>已确认涉及文件</small>
                            <strong>{fmt(inspector.unique_file_count)}</strong>
                            <span>
                              {fmt(inspector.confirmed_event_count)} 次操作 ·{' '}
                              {fmt(inspector.possible_file_count)} 条引用路径
                            </span>
                          </div>
                        </div>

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
                                className="awbBtnSecondary awbBtnSm"
                                disabled={!isLocalDevice}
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
                                <span className="awbMetaChip">原始记录</span>
                                <code className="mono">{src.path}</code>
                              </div>
                              <button
                                type="button"
                                className="awbBtnSecondary awbBtnSm"
                                disabled={!isLocalDevice}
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
                        {inspector.file_events.length === 0 ? (
                          <div className="awbEmptyState">尚未提取到结构化文件操作记录。</div>
                        ) : (
                          <div className="awbFileEventList">
                            {inspector.file_events.map((ev, idx) => (
                              <article
                                key={`${ev.source_file}:${ev.native_path}:${idx}`}
                                className="awbFileEventItem"
                              >
                                <div className="awbFileEventTop">
                                  <span
                                    className={`awbTag ${
                                      ev.relation === 'referenced' ? 'is-warn' : 'is-ok'
                                    }`}
                                  >
                                    {ev.relation === 'referenced'
                                      ? '引用路径'
                                      : ev.relation === 'created'
                                        ? '创建'
                                        : ev.relation === 'deleted'
                                          ? '删除'
                                          : '写入/修改'}
                                  </span>
                                  <span className="awbMutedText tnum">
                                    {formatDateTime(ev.occurred_at)} ·{' '}
                                    {formatEvidence(ev.evidence)}
                                  </span>
                                </div>
                                <code className="mono awbFilePath">{ev.native_path}</code>
                                <div className="awbFileEventFoot">
                                  <small className="awbMutedText tnum">
                                    {ev.current_state === 'present'
                                      ? `本机存在 · ${formatBytes(ev.current_bytes)}`
                                      : ev.current_state === 'missing'
                                        ? '本机未找到'
                                        : '远端记录'}
                                  </small>
                                  <button
                                    type="button"
                                    className="awbBtnGhost awbBtnSm"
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
                                    Finder 定位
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
