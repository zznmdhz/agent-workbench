import { useEffect, useMemo, useRef, useState } from 'react'
import {
  fmtCompact,
  formatRelative,
  friendlyDeviceName,
  get,
  isAbortError,
} from '../api'
import {
  getAgentMeta,
  type DashboardTab,
  type DaySession,
  type GlobalSearchFileHit,
  type GlobalSearchNexusHit,
  type GlobalSearchResult,
  type GlobalSearchSessionHit,
  type ModelsCostSubView,
  type SessionJumpTarget,
} from '../types'
import { HighlightText } from './MarkdownMessage'

interface CommandPaletteModalProps {
  open: boolean
  deviceId: string
  recentSessions: DaySession[]
  onClose: () => void
  onSelectTab: (tab: DashboardTab, subView?: ModelsCostSubView) => void
  onChooseRange: (days: number) => void
  onAllHistory: () => void
  onFilterModel: (model: string) => void
  onJumpToSession: (target: SessionJumpTarget) => void
}

type FlatCommandItem =
  | {
      kind: 'action'
      key: string
      group: string
      title: string
      subtitle: string
      badge: string
      run: () => void
    }
  | {
      kind: 'session'
      key: string
      group: string
      hit: GlobalSearchSessionHit
    }
  | {
      kind: 'nexus'
      key: string
      group: string
      hit: GlobalSearchNexusHit
    }
  | {
      kind: 'file'
      key: string
      group: string
      hit: GlobalSearchFileHit
    }
  | {
      kind: 'model'
      key: string
      group: string
      model: string
    }

export function CommandPaletteModal({
  open,
  deviceId,
  recentSessions,
  onClose,
  onSelectTab,
  onChooseRange,
  onAllHistory,
  onFilterModel,
  onJumpToSession,
}: CommandPaletteModalProps) {
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(false)
  const [results, setResults] = useState<GlobalSearchResult | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    setActiveIndex(0)
    const t = window.setTimeout(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    }, 15)
    return () => window.clearTimeout(t)
  }, [open])

  useEffect(() => {
    if (!open) return
    const trimmed = query.trim()
    if (!trimmed) {
      setResults(null)
      setLoading(false)
      return
    }
    let cancelled = false
    const ctrl = new AbortController()
    setLoading(true)
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ q: trimmed, limit: '20' })
      if (deviceId) params.set('device_id', deviceId)
      get<GlobalSearchResult>(`/v1/mvp/search?${params}`, ctrl.signal)
        .then(res => {
          if (!cancelled) {
            setResults(res)
            setActiveIndex(0)
          }
        })
        .catch(err => {
          if (!cancelled && !isAbortError(err, ctrl.signal)) {
            setResults({ query: trimmed, sessions: [], nexus: [], files: [], models: [] })
          }
        })
        .finally(() => {
          if (!cancelled) setLoading(false)
        })
    }, 150)

    return () => {
      cancelled = true
      ctrl.abort()
      window.clearTimeout(timer)
    }
  }, [open, query, deviceId])

  const flatItems = useMemo<FlatCommandItem[]>(() => {
    const trimmed = query.trim()
    if (!trimmed) {
      const quickActions: FlatCommandItem[] = [
        {
          kind: 'action',
          key: 'act-overview',
          group: '快速导航与时间切换',
          title: '打开「全局总览」驾驶舱',
          subtitle: 'Token · 时间消耗 · 对话脉搏 · Nexus 自动化同屏总览',
          badge: 'G 1',
          run: () => onSelectTab('overview'),
        },
        {
          kind: 'action',
          key: 'act-sessions',
          group: '快速导航与时间切换',
          title: '打开「对话回溯」工作台',
          subtitle: '浏览全平台对话、展开父子代理树与逐轮执行轨迹',
          badge: 'G 2',
          run: () => onSelectTab('sessions'),
        },
        {
          kind: 'action',
          key: 'act-nexus',
          group: '快速导航与时间切换',
          title: '打开「Nexus 自动化」回溯中心',
          subtitle: '回溯项目卷宗任务运行、交付物清单与主动大脑巡检审计',
          badge: 'G 3',
          run: () => onSelectTab('nexus'),
        },
        {
          kind: 'action',
          key: 'act-models-cost',
          group: '快速导航与时间切换',
          title: '打开「模型与成本」分析',
          subtitle: '跨模型效率节律、成本归因与预算/订阅回本监控',
          badge: 'G 4',
          run: () => onSelectTab('models_cost', 'models'),
        },
        {
          kind: 'action',
          key: 'act-today',
          group: '快速导航与时间切换',
          title: '切换时间范围：今天',
          subtitle: '聚焦今日最新对话、耗时与自动化运行',
          badge: '1D',
          run: () => onChooseRange(1),
        },
        {
          kind: 'action',
          key: 'act-all',
          group: '快速导航与时间切换',
          title: '切换时间范围：全部历史',
          subtitle: '拉通全历史归档数据与跨月回溯',
          badge: 'ALL',
          run: () => onAllHistory(),
        },
      ]

      const recent: FlatCommandItem[] = recentSessions.slice(0, 8).map(s => ({
        kind: 'session',
        key: `rec-${s.device_id}:${s.agent}:${s.native_id}`,
        group: '最近活跃对话（直接回溯）',
        hit: {
          device_id: s.device_id,
          device_name: s.device_name,
          agent: s.agent,
          native_id: s.native_id,
          title: s.title,
          session_kind: s.session_kind || 'interactive',
          session_source: s.session_source,
          last_at: s.last_at,
          day: s.last_at?.slice(0, 10) || undefined,
          match_type: '最近活跃',
          excerpt: s.preview || '',
          session_total_tokens: s.session_total_tokens,
          session_tokens_partial: s.session_tokens_partial,
        },
      }))
      return [...recent, ...quickActions]
    }

    if (!results) return []
    const items: FlatCommandItem[] = []
    for (const s of results.sessions) {
      items.push({
        kind: 'session',
        key: `s-${s.device_id}:${s.agent}:${s.native_id}`,
        group: `全历史对话命中 (${results.sessions.length})`,
        hit: s,
      })
    }
    for (const nx of results.nexus) {
      items.push({
        kind: 'nexus',
        key: `nx-${nx.kind}:${nx.id}`,
        group: `Nexus 自动化任务与巡检 (${results.nexus.length})`,
        hit: nx,
      })
    }
    for (const f of results.files) {
      items.push({
        kind: 'file',
        key: `f-${f.device_id}:${f.native_id}:${f.path}`,
        group: `涉及文件定位 (${results.files.length})`,
        hit: f,
      })
    }
    for (const m of results.models) {
      items.push({
        kind: 'model',
        key: `m-${m}`,
        group: `活跃模型筛选 (${results.models.length})`,
        model: m,
      })
    }
    return items
  }, [
    query,
    results,
    recentSessions,
    onSelectTab,
    onChooseRange,
    onAllHistory,
  ])

  useEffect(() => {
    if (activeIndex >= flatItems.length) {
      setActiveIndex(Math.max(0, flatItems.length - 1))
    }
  }, [flatItems.length, activeIndex])

  useEffect(() => {
    if (!open || !listRef.current) return
    const activeEl = listRef.current.querySelector<HTMLElement>('[data-cmd-active="true"]')
    activeEl?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, open])

  function executeItem(item: FlatCommandItem) {
    const q = query.trim()
    if (item.kind === 'action') {
      item.run()
      onClose()
      return
    }
    if (item.kind === 'session') {
      onJumpToSession({
        agent: item.hit.agent,
        native_id: item.hit.native_id,
        device_id: item.hit.device_id,
        day: item.hit.day || undefined,
        title: item.hit.title,
        session_kind: item.hit.session_kind,
        inspector_tab: 'conversation',
        query_highlight: q || undefined,
      })
      onClose()
      return
    }
    if (item.kind === 'nexus') {
      onJumpToSession({
        agent: 'nexus',
        native_id: item.hit.awb_session?.native_id || '',
        device_id: item.hit.awb_session?.device_id || '',
        day: item.hit.day || undefined,
        title: item.hit.title,
        nexus_ref_kind: item.hit.kind === 'nexus_task' ? 'task_run' : 'brain_audit',
        nexus_ref_id: item.hit.id,
        query_highlight: q || undefined,
      })
      onClose()
      return
    }
    if (item.kind === 'file') {
      onJumpToSession({
        agent: item.hit.agent,
        native_id: item.hit.native_id,
        device_id: item.hit.device_id,
        day: item.hit.day || undefined,
        title: item.hit.session_title,
        inspector_tab: 'files',
      })
      onClose()
      return
    }
    if (item.kind === 'model') {
      onFilterModel(item.model)
      onClose()
    }
  }

  if (!open) return null

  let lastGroup = ''

  return (
    <div
      className="awbCmdBackdrop"
      role="dialog"
      aria-modal="true"
      aria-label="全局瞬时召回与命令面板"
      onMouseDown={e => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className="awbCmdModal"
        onKeyDown={e => {
          if (e.key === 'Escape') {
            e.preventDefault()
            onClose()
            return
          }
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            setActiveIndex(i => (flatItems.length ? (i + 1) % flatItems.length : 0))
            return
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault()
            setActiveIndex(i =>
              flatItems.length ? (i - 1 + flatItems.length) % flatItems.length : 0,
            )
            return
          }
          if (e.key === 'Enter' && flatItems[activeIndex]) {
            e.preventDefault()
            executeItem(flatItems[activeIndex])
          }
        }}
      >
        <div className="awbCmdSearchRow">
          <svg
            viewBox="0 0 20 20"
            width="17"
            height="17"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="awbCmdSearchIcon"
            aria-hidden="true"
          >
            <circle cx="9" cy="9" r="6" />
            <path d="m13.5 13.5 4 4" />
          </svg>
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="跨全历史瞬时搜索：对话标题、正文词句、Nexus 任务、文件路径或模型…"
            aria-label="全局全历史搜索"
          />
          {loading && <span className="awbCmdSpinner">检索中…</span>}
          <kbd className="awbKbd" onClick={onClose} title="按 Esc 关闭">
            ESC
          </kbd>
        </div>

        <div className="awbCmdList" ref={listRef} role="listbox">
          {flatItems.length === 0 && !loading ? (
            <div className="awbCmdEmpty">
              <strong>未找到与「{query.trim()}」匹配的记录</strong>
              <p>已扫描全历史归档对话、FTS5 消息索引、Nexus 自动化任务库与涉及文件路径。</p>
            </div>
          ) : (
            flatItems.map((item, idx) => {
              const showGroup = item.group !== lastGroup
              lastGroup = item.group
              const isActive = idx === activeIndex
              const hl = query.trim()

              return (
                <div key={item.key}>
                  {showGroup && <div className="awbCmdGroupTitle">{item.group}</div>}
                  <button
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    data-cmd-active={isActive ? 'true' : undefined}
                    className={`awbCmdItem${isActive ? ' is-active' : ''}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => executeItem(item)}
                  >
                    {item.kind === 'action' && (
                      <>
                        <div className="awbCmdItemMain">
                          <div className="awbCmdItemTitle">{item.title}</div>
                          <div className="awbCmdItemSub">{item.subtitle}</div>
                        </div>
                        <kbd className="awbKbd">{item.badge}</kbd>
                      </>
                    )}

                    {item.kind === 'session' && (() => {
                      const meta = getAgentMeta(item.hit.agent)
                      return (
                        <>
                          <div className="awbCmdItemMain">
                            <div className="awbCmdItemTop">
                              <span
                                className="awbAgentChip"
                                style={{ background: meta.soft, color: meta.ink }}
                              >
                                <i style={{ background: meta.color }} />
                                {meta.label}
                              </span>
                              <span className="awbMetaChip">{item.hit.match_type}</span>
                              {item.hit.device_name && (
                                <span className="awbMetaChip">
                                  {friendlyDeviceName(item.hit.device_name)}
                                </span>
                              )}
                              <span className="awbMutedText tnum">
                                {formatRelative(item.hit.last_at)}
                              </span>
                            </div>
                            <div className="awbCmdItemTitle">
                              <HighlightText text={item.hit.title} highlight={hl} />
                            </div>
                            {item.hit.excerpt && item.hit.excerpt !== item.hit.title && (
                              <div className="awbCmdItemSub">
                                <HighlightText text={item.hit.excerpt} highlight={hl} />
                              </div>
                            )}
                          </div>
                          <div className="awbCmdItemRight tnum">
                            {item.hit.session_total_tokens != null && (
                              <span className="awbTokenPill">
                                {fmtCompact(item.hit.session_total_tokens)} Tok
                              </span>
                            )}
                          </div>
                        </>
                      )
                    })()}

                    {item.kind === 'nexus' && (
                      <>
                        <div className="awbCmdItemMain">
                          <div className="awbCmdItemTop">
                            <span
                              className={`awbAgentChip ${
                                item.hit.kind === 'nexus_task'
                                  ? 'awbNexusChipTask'
                                  : 'awbNexusChipBrain'
                              }`}
                            >
                              <i
                                style={{
                                  background:
                                    item.hit.kind === 'nexus_task'
                                      ? 'var(--ok-fg)'
                                      : 'var(--agent-nexus)',
                                }}
                              />
                              {item.hit.kind === 'nexus_task' ? 'Nexus 任务' : '大脑巡检'}
                            </span>
                            <span className="awbMutedText">{item.hit.subtitle}</span>
                            {item.hit.occurred_at && (
                              <span className="awbMutedText tnum">
                                · {formatRelative(item.hit.occurred_at)}
                              </span>
                            )}
                          </div>
                          <div className="awbCmdItemTitle">
                            <HighlightText text={item.hit.title} highlight={hl} />
                          </div>
                          {item.hit.excerpt && (
                            <div className="awbCmdItemSub">
                              <HighlightText text={item.hit.excerpt} highlight={hl} />
                            </div>
                          )}
                        </div>
                        <span className="awbRowAction">回溯 →</span>
                      </>
                    )}

                    {item.kind === 'file' && (() => {
                      const meta = getAgentMeta(item.hit.agent)
                      return (
                        <>
                          <div className="awbCmdItemMain">
                            <div className="awbCmdItemTop">
                              <span
                                className="awbAgentChip"
                                style={{ background: meta.soft, color: meta.ink }}
                              >
                                <i style={{ background: meta.color }} />
                                {meta.label}
                              </span>
                              <span className="awbMetaChip">{item.hit.session_title}</span>
                            </div>
                            <div className="awbCmdItemTitle mono">
                              <HighlightText text={item.hit.filename} highlight={hl} />
                            </div>
                            <div className="awbCmdItemSub mono">
                              <HighlightText text={item.hit.path} highlight={hl} />
                            </div>
                          </div>
                          <span className="awbRowAction">定位文件 →</span>
                        </>
                      )
                    })()}

                    {item.kind === 'model' && (
                      <>
                        <div className="awbCmdItemMain">
                          <div className="awbCmdItemTitle mono">
                            <HighlightText text={item.model} highlight={hl} />
                          </div>
                          <div className="awbCmdItemSub">按该模型聚焦过滤全站统计与对话</div>
                        </div>
                        <span className="awbRowAction">筛选模型 →</span>
                      </>
                    )}
                  </button>
                </div>
              )
            })
          )}
        </div>

        <div className="awbCmdFooter">
          <span>
            <kbd className="awbKbd">↑</kbd> <kbd className="awbKbd">↓</kbd> 选择
          </span>
          <span>
            <kbd className="awbKbd">↵</kbd> 直达回溯
          </span>
          <span>
            <kbd className="awbKbd">⌘K</kbd> 随时唤起 · FTS5 全历史索引驱动
          </span>
        </div>
      </div>
    </div>
  )
}
