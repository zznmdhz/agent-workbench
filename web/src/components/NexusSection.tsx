import { useEffect, useMemo, useState } from 'react'
import {
  DEFAULT_TZ,
  fmt,
  fmtCacheRate,
  fmtCompact,
  fmtMoney,
  fmtPercent,
  formatBytes,
  formatDateTime,
  formatDuration,
  formatDurationCompact,
  formatRelative,
  get,
  isAbortError,
  post,
} from '../api'
import { swrCache } from '../cache'
import { HighlightText, MarkdownMessage } from './MarkdownMessage'
import { SessionExplorerSection } from './SessionExplorerSection'
import {
  getAgentMeta,
  type ArchiveStatus,
  type ModelReportData,
  type NexusAwbSessionLink,
  type NexusProjectTaskItem,
  type NexusRetrospectData,
  type NexusTaskRunItem,
  type NexusTimelineItem,
  type NexusTriageAuditItem,
  type Overview,
  type SessionJumpTarget,
  type Usage,
} from '../types'

interface NexusSectionProps {
  csrf: string
  desktopMode: boolean
  deviceId: string
  archiveStatus: ArchiveStatus | null
  dashboardStart: string
  dashboardEnd: string
  dashboardAgents: string[]
  currency: 'USD' | 'CNY'
  fxRate: number
  tick: number
  jumpTarget: SessionJumpTarget | null
  onJumpConsumed: () => void
  onCountChange?: (count: number | undefined) => void
  onAlertStateChange?: (hasAlert: boolean) => void
}

type NexusWorkspaceView = 'timeline' | 'projects' | 'patrols' | 'raw_cli'
type TimelineFilter = 'notable' | 'task_run' | 'brain_action' | 'issues' | 'all'

function statusTone(status: string): 'is-ok' | 'is-err' | 'is-warn' | 'is-info' {
  const s = (status || '').toLowerCase()
  if (s === 'succeeded' || s === 'ok' || s === 'completed' || s === 'done') return 'is-ok'
  if (s === 'failed' || s === 'error' || s === 'budget_exceeded') return 'is-err'
  if (s === 'warn' || s === 'cancelled' || s === 'canceled') return 'is-warn'
  return 'is-info'
}

function statusLabelCn(status: string): string {
  const s = (status || '').toLowerCase()
  switch (s) {
    case 'succeeded':
    case 'completed':
    case 'ok':
      return '执行成功'
    case 'failed':
    case 'error':
      return '执行失败'
    case 'budget_exceeded':
      return '超预算熔断'
    case 'cancelled':
    case 'canceled':
      return '已中止'
    case 'running':
    case 'in_progress':
      return '运行中'
    case 'ready':
      return '待执行'
    case 'review':
    case 'pending_review':
      return '待验收'
    default:
      return status || '未知'
  }
}

export function NexusSection({
  csrf,
  desktopMode,
  deviceId,
  archiveStatus,
  dashboardStart,
  dashboardEnd,
  dashboardAgents,
  currency,
  fxRate,
  tick,
  jumpTarget,
  onJumpConsumed,
  onCountChange,
  onAlertStateChange,
}: NexusSectionProps) {
  const [view, setView] = useState<NexusWorkspaceView>('timeline')
  const [timelineFilter, setTimelineFilter] = useState<TimelineFilter>('notable')
  const [triggerFilter, setTriggerFilter] = useState<string>('')
  const [search, setSearch] = useState('')

  const [retro, setRetro] = useState<NexusRetrospectData | null>(null)
  const [usage, setUsage] = useState<Usage | null>(null)
  const [report, setReport] = useState<ModelReportData | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [revealMsg, setRevealMsg] = useState('')

  const [selectedTimelineId, setSelectedTimelineId] = useState<string | null>(null)
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null)
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [rawCliJump, setRawCliJump] = useState<SessionJumpTarget | null>(null)

  const invalidRange = !dashboardStart || !dashboardEnd || dashboardStart > dashboardEnd
  const nexusMeta = getAgentMeta('nexus')

  // Fetch Nexus business retrospection (`nexus.sqlite?mode=ro`) + AWB priced usage
  useEffect(() => {
    if (!csrf || invalidRange) return
    const retroParams = new URLSearchParams({
      day: dashboardStart,
      through: dashboardEnd,
      tz: DEFAULT_TZ,
    })
    if (deviceId) retroParams.set('device_id', deviceId)
    const retroUrl = `/v1/mvp/nexus/retrospect?${retroParams}`

    const ovParams = new URLSearchParams({
      day: dashboardStart,
      through: dashboardEnd,
      tz: DEFAULT_TZ,
      agent: 'nexus',
      heatmap_view: 'custom',
    })
    if (deviceId) ovParams.set('device_id', deviceId)
    const ovUrl = `/v1/mvp/overview?${ovParams}`

    const cacheVersion = String(tick)
    const cachedRetro = swrCache.get<NexusRetrospectData>(retroUrl)
    const cachedOv = swrCache.get<Overview>(ovUrl)

    if (cachedRetro) setRetro(cachedRetro.data)
    if (cachedOv) {
      setUsage(cachedOv.data.usage)
      setReport(cachedOv.data.report)
    }
    if (
      cachedRetro &&
      cachedOv &&
      swrCache.isFresh(cachedRetro, cacheVersion, 30_000) &&
      swrCache.isFresh(cachedOv, cacheVersion, 30_000)
    ) {
      setLoading(false)
      return
    }

    let cancelled = false
    const ctrl = new AbortController()
    setLoading(true)
    setError('')

    Promise.all([
      get<NexusRetrospectData>(retroUrl, ctrl.signal).catch(e => {
        if (!isAbortError(e, ctrl.signal)) throw e
        return null
      }),
      get<Overview>(ovUrl, ctrl.signal).catch(() => null),
    ])
      .then(([retroRes, ovRes]) => {
        if (cancelled) return
        if (retroRes) {
          swrCache.set(retroUrl, retroRes, cacheVersion)
          setRetro(retroRes)
          const sum = retroRes.summary
          const badgeTotal = (sum?.task_runs_total || 0) + (sum?.brain_with_actions || 0)
          onCountChange?.(
            retroRes.available ? badgeTotal || sum?.brain_runs_total || 0 : undefined,
          )
          onAlertStateChange?.(
            (sum?.task_runs_failed || 0) > 0 ||
              (sum?.brain_runs_error || 0) > 0 ||
              (sum?.dlq_count || 0) > 0,
          )
        }
        if (ovRes) {
          swrCache.set(ovUrl, ovRes, cacheVersion)
          setUsage(ovRes.usage)
          setReport(ovRes.report)
        }
      })
      .catch(e => {
        if (!cancelled && !isAbortError(e, ctrl.signal)) {
          setError(`Nexus 回溯数据读取失败：${String(e)}`)
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
      ctrl.abort()
    }
  }, [
    csrf,
    dashboardStart,
    dashboardEnd,
    deviceId,
    tick,
    invalidRange,
    onCountChange,
    onAlertStateChange,
  ])

  // Consume external jump targets (from Overview or Cmd+K)
  useEffect(() => {
    if (!jumpTarget) return
    if (jumpTarget.nexus_ref_id) {
      setView('timeline')
      setTimelineFilter('all')
      if (jumpTarget.query_highlight) setSearch(jumpTarget.query_highlight)
      const matched = retro?.timeline.find(
        t => t.ref_id === jumpTarget.nexus_ref_id || t.id === jumpTarget.nexus_ref_id,
      )
      if (matched) {
        setSelectedTimelineId(`${matched.kind}:${matched.id}`)
      } else {
        const matchedTask = retro?.project_groups
          .flatMap(g => g.tasks.map(t => ({ g, t })))
          .find(x => x.t.task_id === jumpTarget.nexus_ref_id)
        if (matchedTask) {
          setView('projects')
          setSelectedProjectId(matchedTask.g.project_id)
          setSelectedTaskId(matchedTask.t.task_id)
        }
      }
      onJumpConsumed()
      return
    }
    if (jumpTarget.native_id) {
      setView('raw_cli')
      setRawCliJump(jumpTarget)
      onJumpConsumed()
      return
    }
    onJumpConsumed()
  }, [jumpTarget, retro, onJumpConsumed])

  const filteredTimeline = useMemo<NexusTimelineItem[]>(() => {
    const list = retro?.timeline || []
    const q = search.trim().toLowerCase()
    return list.filter(item => {
      if (timelineFilter === 'notable' && item.silent) return false
      if (timelineFilter === 'task_run' && item.kind !== 'task_run') return false
      if (
        timelineFilter === 'brain_action' &&
        !(item.kind === 'brain_audit' && ((item.actions_count || 0) > 0 || !item.silent))
      ) {
        return false
      }
      if (
        timelineFilter === 'issues' &&
        !(
          item.kind === 'source_gap' ||
          item.status === 'failed' ||
          item.status === 'error' ||
          item.status === 'budget_exceeded'
        )
      ) {
        return false
      }
      if (triggerFilter && item.trigger_mode !== triggerFilter) return false
      if (q) {
        const hay = `${item.title} ${item.subtitle} ${item.summary} ${item.badge}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [retro?.timeline, timelineFilter, triggerFilter, search])

  // Auto-select first timeline item
  useEffect(() => {
    if (!filteredTimeline.length) {
      setSelectedTimelineId(null)
      return
    }
    setSelectedTimelineId(cur => {
      if (cur && filteredTimeline.some(x => `${x.kind}:${x.id}` === cur)) return cur
      return `${filteredTimeline[0].kind}:${filteredTimeline[0].id}`
    })
  }, [filteredTimeline])

  // Auto-select first project & task in Project view
  useEffect(() => {
    const groups = retro?.project_groups || []
    if (!groups.length) return
    const activeGrp =
      groups.find(g => g.project_id === selectedProjectId) || groups[0]
    if (activeGrp.project_id !== selectedProjectId) {
      setSelectedProjectId(activeGrp.project_id)
    }
    if (
      activeGrp.tasks.length &&
      !activeGrp.tasks.some(t => t.task_id === selectedTaskId)
    ) {
      setSelectedTaskId(activeGrp.tasks[0].task_id)
    }
  }, [retro?.project_groups, selectedProjectId, selectedTaskId])

  const selectedTimelineObj = useMemo(() => {
    if (!selectedTimelineId || !retro) return null
    const hit = filteredTimeline.find(x => `${x.kind}:${x.id}` === selectedTimelineId)
    if (!hit) return null
    if (hit.kind === 'task_run') {
      const run = retro.task_runs.find(r => r.run_id === hit.id) || null
      return { kind: 'task_run' as const, item: hit, run }
    }
    if (hit.kind === 'brain_audit') {
      const audit = retro.triage_audits.find(a => a.id === hit.id) || null
      return { kind: 'brain_audit' as const, item: hit, audit }
    }
    return { kind: 'source_gap' as const, item: hit }
  }, [selectedTimelineId, filteredTimeline, retro])

  const activeProjectGroup = useMemo(
    () =>
      retro?.project_groups.find(g => g.project_id === selectedProjectId) ||
      retro?.project_groups[0] ||
      null,
    [retro?.project_groups, selectedProjectId],
  )

  const activeProjectTask = useMemo<NexusProjectTaskItem | null>(
    () =>
      activeProjectGroup?.tasks.find(t => t.task_id === selectedTaskId) ||
      activeProjectGroup?.tasks[0] ||
      null,
    [activeProjectGroup, selectedTaskId],
  )

  function openAwbTranscript(link: NexusAwbSessionLink) {
    setRawCliJump({
      agent: 'nexus',
      native_id: link.native_id,
      device_id: link.device_id,
      day: link.day || undefined,
      title: link.title,
      inspector_tab: 'conversation',
    })
    setView('raw_cli')
  }

  async function revealDeliverable(path: string) {
    setRevealMsg('正在打开交付物所在目录…')
    try {
      await post('/v1/mvp/nexus/reveal', { kind: 'file', path }, csrf)
      setRevealMsg('已在 Finder 定位交付物目录')
      window.setTimeout(() => setRevealMsg(''), 2500)
    } catch (e) {
      setRevealMsg(`无法打开目录：${String(e)}`)
    }
  }

  const sum = retro?.summary
  const cost = usage?.cost
  const effectiveFx = cost?.fx_usd_to_cny || fxRate || 7.25
  const money = (usd: number | null | undefined, fb = '—') =>
    fmtMoney(usd, currency, effectiveFx, fb)

  const taskTok = sum?.task_tokens || 0
  const brainTok = sum?.brain_tokens || 0
  const combinedNexusTok = taskTok + brainTok || usage?.summary?.total_tokens || 0
  const taskTokShare = combinedNexusTok > 0 ? taskTok / combinedNexusTok : 0
  const totalAutoMs = (sum?.task_duration_ms || 0) + (sum?.brain_duration_ms || 0)
  const avgTaskMs =
    sum && sum.task_runs_total > 0 ? sum.task_duration_ms / sum.task_runs_total : 0
  const avgBrainMs =
    sum && sum.brain_runs_total > 0 ? sum.brain_duration_ms / sum.brain_runs_total : 0
  const models = report?.models?.length ? report.models : usage?.models || []
  const nexusUrl = retro?.nexus_url || 'http://127.0.0.1:8772'

  function renderTaskRunDetail(run: NexusTaskRunItem) {
    return (
      <div className="awbNexusDetailBody">
        <div className="awbNexusDetailHead">
          <div className="awbInspectorMetaRow">
            <span className={`awbTag ${statusTone(run.status)}`}>
              {statusLabelCn(run.status)}
            </span>
            <span className="awbMetaChip">项目：{run.project_title}</span>
            <span className="awbMetaChip">引擎：{run.harness_id}</span>
            {run.retry_count > 0 && (
              <span className="awbTag is-warn tnum">重试 #{run.retry_count}</span>
            )}
            <span className="awbMutedText tnum">{formatDateTime(run.started_at)}</span>
          </div>
          <h3>{run.task_title}</h3>
          {run.parent_task_title && (
            <p className="awbMutedText">所属主任务：{run.parent_task_title}</p>
          )}
        </div>

        <div className="awbInspectorStats tnum">
          <div>
            <small>本次执行耗时</small>
            <strong>{formatDuration(run.duration_ms)}</strong>
          </div>
          <div>
            <small>消耗总 Token</small>
            <strong>{fmtCompact(run.tokens.total_tokens)}</strong>
          </div>
          <div>
            <small>新输入 / 缓存读</small>
            <strong>
              {fmtCompact(run.tokens.fresh_input_tokens)} /{' '}
              {fmtCompact(run.tokens.cached_input_tokens)}
            </strong>
          </div>
          <div>
            <small>产出交付物</small>
            <strong>{fmt(run.deliverables.length)} 份文件</strong>
          </div>
        </div>

        <div className="awbNexusActionRow">
          {run.awb_session && (
            <button
              type="button"
              className="awbBtnPrimary awbBtnSm"
              onClick={() => openAwbTranscript(run.awb_session!)}
            >
              查看完整 Agent 对话与逐请求明细 →
            </button>
          )}
          {desktopMode && run.folder_path && (
            <button
              type="button"
              className="awbBtnSecondary awbBtnSm"
              onClick={() => void revealDeliverable(run.folder_path)}
            >
              Finder 打开任务目录
            </button>
          )}
          <a
            href={nexusUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="awbBtnSecondary awbBtnSm awbLinkAsBtn"
          >
            在枢流 Nexus 打开 ↗
          </a>
        </div>

        {revealMsg && <div className="awbStatusStrip">{revealMsg}</div>}

        {run.error && (
          <div className="awbCallout is-err" role="alert">
            <div>
              <strong>执行异常原因：</strong>
              <p style={{ margin: '4px 0 0' }}>{run.error}</p>
            </div>
          </div>
        )}

        {run.deliverables.length > 0 && (
          <div className="awbNexusBlock">
            <h4>03_任务交付成果 ({run.deliverables.length})</h4>
            <div className="awbDeliverableList">
              {run.deliverables.map((deliv, i) => (
                <div key={`${deliv.path}:${i}`} className="awbDeliverableCard">
                  <div className="awbDeliverableMain">
                    <strong className="mono">{deliv.filename}</strong>
                    <code className="mono awbMutedText">{deliv.path}</code>
                  </div>
                  <div className="awbDeliverableRight tnum">
                    <span className={`awbTag ${deliv.exists ? 'is-ok' : 'is-warn'}`}>
                      {deliv.exists
                        ? deliv.size_bytes != null
                          ? formatBytes(deliv.size_bytes)
                          : '已落盘'
                        : '未找到'}
                    </span>
                    {desktopMode && deliv.exists && deliv.path && (
                      <button
                        type="button"
                        className="awbBtnGhost awbBtnSm"
                        onClick={() => void revealDeliverable(deliv.path)}
                      >
                        定位文件
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {run.output_summary && (
          <div className="awbNexusBlock">
            <h4>任务交付摘要</h4>
            <div className="awbNexusMarkdownBox">
              <MarkdownMessage content={run.output_summary} highlight={search.trim()} />
            </div>
          </div>
        )}
      </div>
    )
  }

  function renderBrainAuditDetail(audit: NexusTriageAuditItem) {
    return (
      <div className="awbNexusDetailBody">
        <div className="awbNexusDetailHead">
          <div className="awbInspectorMetaRow">
            <span className={`awbTag ${statusTone(audit.status)}`}>
              {audit.status === 'ok' ? '研判完成' : '研判异常'}
            </span>
            <span className="awbAgentChip awbNexusChipBrain">
              <i style={{ background: 'var(--agent-nexus)' }} />
              {audit.trigger_label}
            </span>
            <span className="awbMetaChip mono">{audit.brain_model}</span>
            <span className="awbMutedText tnum">{formatDateTime(audit.created_at)}</span>
          </div>
          <h3>
            {audit.actions_count > 0
              ? `主动大脑执行了 ${audit.actions_count} 项建卡/同步决策`
              : audit.status !== 'ok'
                ? '主动大脑唤醒异常'
                : `静默巡检完成（过滤 ${audit.skipped_count} 条无动作消息）`}
          </h3>
        </div>

        <div className="awbInspectorStats tnum">
          <div>
            <small>消费事件区间</small>
            <strong>
              seq {audit.from_seq ?? '—'} → {audit.to_seq ?? '—'}
            </strong>
          </div>
          <div>
            <small>研判耗时</small>
            <strong>{formatDuration(audit.duration_ms)}</strong>
          </div>
          <div>
            <small>消耗总 Token</small>
            <strong>{fmtCompact(audit.tokens.total_tokens)}</strong>
          </div>
          <div>
            <small>执行动作 / 跳过噪音</small>
            <strong>
              {audit.actions_count} / {audit.skipped_count}
            </strong>
          </div>
        </div>

        <div className="awbNexusActionRow">
          {audit.awb_session && (
            <button
              type="button"
              className="awbBtnPrimary awbBtnSm"
              onClick={() => openAwbTranscript(audit.awb_session!)}
            >
              回溯当轮大脑完整 Prompt 与模型回复 →
            </button>
          )}
          <a
            href={nexusUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="awbBtnSecondary awbBtnSm awbLinkAsBtn"
          >
            打开枢流 Nexus 控制塔 ↗
          </a>
        </div>

        {audit.error_text && (
          <div className="awbCallout is-err" role="alert">
            <strong>大脑研判报错：</strong> {audit.error_text}
          </div>
        )}

        {audit.actions_taken.length > 0 && (
          <div className="awbNexusBlock">
            <h4>大脑执行的业务决策 ({audit.actions_taken.length})</h4>
            <div className="awbAuditCardList">
              {audit.actions_taken.map((act, idx) => (
                <article key={idx} className="awbAuditItem is-action">
                  <div className="awbAuditItemTop">
                    <span className="awbTag is-ok">{act.action_label}</span>
                    {act.target_title && <strong>{act.target_title}</strong>}
                    {act.seq != null && (
                      <span className="awbMutedText mono tnum">seq #{act.seq}</span>
                    )}
                  </div>
                  {act.summary && (
                    <p>
                      <HighlightText text={act.summary} highlight={search.trim()} />
                    </p>
                  )}
                </article>
              ))}
            </div>
          </div>
        )}

        {audit.skipped_items.length > 0 && (
          <div className="awbNexusBlock">
            <h4>
              被跳过消息与中文理由 ({audit.skipped_items.length}
              {audit.skipped_count > audit.skipped_items.length
                ? ` / 共 ${audit.skipped_count}`
                : ''}
              )
            </h4>
            <div className="awbAuditCardList">
              {audit.skipped_items.map((sk, idx) => (
                <article key={idx} className="awbAuditItem is-skip">
                  <div className="awbAuditItemTop">
                    <span className="awbMetaChip">静默跳过</span>
                    {sk.target && <code className="mono">{sk.target}</code>}
                    {sk.seq != null && (
                      <span className="awbMutedText mono tnum">seq #{sk.seq}</span>
                    )}
                  </div>
                  <p>
                    <HighlightText text={sk.reason} highlight={search.trim()} />
                  </p>
                </article>
              ))}
            </div>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="awbStack">
      {/* Header + 4 Automation Retrospection KPIs */}
      <section className="awbCard awbNexusHeaderCard" aria-label="Nexus 自动化回溯总览">
        <div className="awbCardHead">
          <div>
            <div className="awbNexusTitleRow">
              <span
                className="awbAgentChip"
                style={{
                  background: nexusMeta.soft,
                  color: nexusMeta.ink,
                  border: `1px solid ${nexusMeta.border}`,
                }}
              >
                <i style={{ background: nexusMeta.color }} />
                枢流 Nexus · 只读自动化桥接
              </span>
              <h2>Nexus 自动化任务与认知巡检回溯</h2>
            </div>
            <p>
              只读联动本机 Nexus 任务库与 Workbench 原生对话归档：完整回溯每次自动化任务的触发起因、多轮执行结果、交付成果文件，以及主动大脑跳过/建卡的每一步中文依据。
            </p>
          </div>

          <div className="awbHeadBadges">
            <span className="awbPillStatic tnum">
              {dashboardStart} — {dashboardEnd}
            </span>
            <a
              href={nexusUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="awbBtnSecondary awbBtnSm awbLinkAsBtn"
            >
              打开枢流 Nexus ↗
            </a>
          </div>
        </div>

        {error && <div className="awbCallout is-err">{error}</div>}

        <div className="awbKpiGrid">
          {/* KPI 1: Automated Task Executions & Deliverables */}
          <article className="awbKpiCard awbKpiPrimary">
            <div className="awbKpiLabel">
              <span>自动化任务执行 &amp; 交付物</span>
              {loading && <em className="awbKpiSub">同步中…</em>}
            </div>
            <div className="awbKpiHeroRow">
              <div className="awbKpiValue tnum">{sum ? fmt(sum.task_runs_total) : '—'}</div>
              <small className="awbMutedText">次任务运行</small>
              {(sum?.task_runs_failed || 0) > 0 ? (
                <span className="awbTag is-err tnum">{sum?.task_runs_failed} 失败</span>
              ) : (sum?.task_runs_total || 0) > 0 ? (
                <span className="awbTag is-ok">100% 成功</span>
              ) : null}
            </div>
            <div className="awbMiniChips tnum">
              <span>成功 {fmt(sum?.task_runs_succeeded || 0)}</span>
              <span>活跃卷宗 {fmt(sum?.active_projects_count || 0)}</span>
              <span>产出交付物 {fmt(sum?.deliverables_count || 0)} 份</span>
            </div>
          </article>

          {/* KPI 2: Proactive Brain Patrols & Triage Funnel */}
          <article className="awbKpiCard">
            <div className="awbKpiLabel">
              <span>主动大脑唤醒 &amp; 分诊漏斗</span>
              {(sum?.dlq_count || 0) > 0 && (
                <span className="awbTag is-err tnum">死信 {sum?.dlq_count}</span>
              )}
            </div>
            <div className="awbKpiHeroRow">
              <div className="awbKpiValue tnum">
                {sum ? fmt(sum.brain_with_actions) : '—'}
              </div>
              <small className="awbMutedText">
                / {sum ? fmt(sum.brain_runs_total) : '—'} 轮产生动作
              </small>
            </div>
            <div className="awbMiniChips tnum">
              <span>执行动作 {fmt(sum?.brain_actions_count || 0)} 项</span>
              <span>过滤噪音 {fmt(sum?.brain_skipped_count || 0)} 条</span>
              {(sum?.brain_runs_error || 0) > 0 && (
                <span className="awbWarnNum">异常 {sum?.brain_runs_error}</span>
              )}
            </div>
          </article>

          {/* KPI 3: Productive Deliverable Spend vs Background Patrol Overhead */}
          <article className="awbKpiCard">
            <div className="awbKpiLabel">
              <span>Nexus 总算力 &amp; 产出开销比</span>
              <em className="awbKpiSub">{currency}</em>
            </div>
            <div className="awbKpiHeroRow">
              <div className="awbKpiValue tnum">
                {fmtCompact(usage?.summary?.total_tokens || combinedNexusTok)}
              </div>
              {cost?.estimated_spend_usd != null && (
                <span className="awbKpiInlineCost tnum">
                  ≈ {money(cost.estimated_spend_usd)}
                </span>
              )}
            </div>
            <div
              className="awbProportionBar"
              title={`任务交付 ${fmtPercent(taskTokShare)} vs 大脑巡检 ${fmtPercent(1 - taskTokShare)}`}
            >
              <span
                style={{
                  width: `${Math.max(4, taskTokShare * 100)}%`,
                  background: 'var(--ok-fg)',
                }}
              />
              <span
                style={{
                  width: `${Math.max(4, (1 - taskTokShare) * 100)}%`,
                  background: 'var(--agent-nexus)',
                }}
              />
            </div>
            <div className="awbKpiFoot tnum">
              <span>任务交付 {fmtCompact(taskTok)}</span>
              <span>
                巡检 {fmtCompact(brainTok)} · 缓存{' '}
                {usage?.summary ? fmtCacheRate(usage.summary.cache_hit_rate) : '—'}
              </span>
            </div>
          </article>

          {/* KPI 4: Automation Time Consumption */}
          <article className="awbKpiCard">
            <div className="awbKpiLabel">
              <span>自动化累计执行耗时</span>
              {(sum?.watches_active || 0) > 0 && (
                <span className="awbTag is-info tnum">
                  盯防中 {sum?.watches_active}
                </span>
              )}
            </div>
            <div className="awbKpiHeroRow">
              <div className="awbKpiValue tnum">{formatDurationCompact(totalAutoMs)}</div>
            </div>
            <div className="awbKpiFoot tnum">
              <span>任务均耗 {formatDurationCompact(avgTaskMs)}</span>
              <span>单轮巡检均耗 {formatDurationCompact(avgBrainMs)}</span>
            </div>
          </article>
        </div>

        {/* 4 Nexus Sub-Workspace Tabs */}
        <div className="awbWorkspaceSwitchBar" role="tablist" aria-label="Nexus 回溯视图切换">
          <div className="awbSegmented awbSegmentedLg">
            <button
              type="button"
              role="tab"
              aria-selected={view === 'timeline'}
              className={view === 'timeline' ? 'is-active' : ''}
              onClick={() => setView('timeline')}
            >
              <span>自动化全景时间轴</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'projects'}
              className={view === 'projects' ? 'is-active' : ''}
              onClick={() => setView('projects')}
            >
              <span>按项目卷宗与任务回溯</span>
              {sum?.active_projects_count != null && (
                <em className="awbTabCount tnum">{sum.active_projects_count}</em>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'patrols'}
              className={view === 'patrols' ? 'is-active' : ''}
              onClick={() => setView('patrols')}
            >
              <span>巡检机制、模型与盯防诊断</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'raw_cli'}
              className={view === 'raw_cli' ? 'is-active' : ''}
              onClick={() => setView('raw_cli')}
            >
              <span>原始 CLI 会话归档</span>
            </button>
          </div>
        </div>
      </section>

      {/* View 1: Unified White-Box Automation Timeline */}
      {view === 'timeline' && (
        <section className="awbCard awbSessionShell">
          <div className="awbSessionToolbar">
            <div className="awbToolbarRow">
              <div className="awbSegmented" role="group" aria-label="自动化事件类型筛选">
                {(
                  [
                    ['notable', '重要动态（隐藏静默空巡）'],
                    ['task_run', '仅任务执行'],
                    ['brain_action', '大脑建卡与定时巡检'],
                    ['issues', '仅失败与缺口'],
                    ['all', '全部记录'],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    className={timelineFilter === k ? 'is-active' : ''}
                    onClick={() => setTimelineFilter(k)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <select
                className="awbSelectSmall"
                aria-label="按大脑唤醒模式筛选"
                value={triggerFilter}
                onChange={e => setTriggerFilter(e.target.value)}
              >
                <option value="">全部唤醒模式</option>
                <option value="event_sentinel">事件静默哨兵</option>
                <option value="post_conversation">对话后即时核查</option>
                <option value="watch_alarm">Muse 盯防闹钟</option>
                <option value="patrol">早/晚/周定时巡检</option>
              </select>

              <div className="awbSearchBox">
                <input
                  type="search"
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  placeholder="搜索任务名、项目卷宗、分诊动作或跳过理由…"
                  aria-label="搜索 Nexus 自动化动态"
                />
              </div>

              <span className="awbPillStatic tnum">{fmt(filteredTimeline.length)} 条动态</span>
            </div>
          </div>

          <div className="awbMasterDetail awbWorkbenchSplit has-selection">
            <div className="awbSessionList" aria-label="自动化事件流">
              {filteredTimeline.length === 0 ? (
                <div className="awbEmptyState">
                  当前筛选条件下暂无记录。若想查看无动作的常规静默哨兵扫描，可切换至「全部记录」。
                </div>
              ) : (
                filteredTimeline.map(item => {
                  const key = `${item.kind}:${item.id}`
                  const isSel = selectedTimelineId === key
                  return (
                    <article
                      key={key}
                      className={`awbSessionCard${isSel ? ' is-selected' : ''}`}
                      onClick={() => setSelectedTimelineId(key)}
                    >
                      <div className="awbSessionCardTop">
                        <span className={`awbTag ${statusTone(item.status)}`}>
                          {item.badge}
                        </span>
                        <span className="awbCardTime tnum">
                          {formatRelative(item.occurred_at)}
                        </span>
                      </div>
                      <h4 className="awbSessionCardTitle">
                        <HighlightText text={item.title} highlight={search.trim()} />
                      </h4>
                      <p className="awbSessionCardPreview">
                        <HighlightText
                          text={item.summary || item.subtitle}
                          highlight={search.trim()}
                        />
                      </p>
                      <div className="awbSessionCardFoot tnum">
                        {item.total_tokens > 0 && (
                          <span className="awbTokenPill">
                            {fmtCompact(item.total_tokens)} Tok
                          </span>
                        )}
                        {item.duration_ms > 0 && (
                          <span>{formatDurationCompact(item.duration_ms)}</span>
                        )}
                        {!!item.deliverables_count && (
                          <span>{item.deliverables_count} 份交付物</span>
                        )}
                        {item.awb_session && <span>含对话轨迹</span>}
                      </div>
                    </article>
                  )
                })
              )}
            </div>

            <div className="awbInspectorPane" aria-label="自动化事件白盒检查器">
              {!selectedTimelineObj ? (
                <div className="awbInspectorEmpty">
                  <strong>点击左侧任意自动化动态</strong>
                  <p>查看触发因果、分诊建卡/跳过理由、交付成果文件与关联 Agent 对话轨迹。</p>
                </div>
              ) : selectedTimelineObj.kind === 'task_run' && selectedTimelineObj.run ? (
                renderTaskRunDetail(selectedTimelineObj.run)
              ) : selectedTimelineObj.kind === 'brain_audit' && selectedTimelineObj.audit ? (
                renderBrainAuditDetail(selectedTimelineObj.audit)
              ) : (
                <div className="awbNexusDetailBody">
                  <div className="awbNexusDetailHead">
                    <span className="awbTag is-warn">{selectedTimelineObj.item.badge}</span>
                    <h3>{selectedTimelineObj.item.title}</h3>
                    <p className="awbMutedText">{selectedTimelineObj.item.subtitle}</p>
                  </div>
                  <div className="awbCallout is-warn">
                    {selectedTimelineObj.item.summary || '数据源在该区间曾处于离线或缺口状态。'}
                  </div>
                </div>
              )}
            </div>
          </div>
        </section>
      )}

      {/* View 2: By Project Dossier & Multi-Run Task Lifecycle */}
      {view === 'projects' && (
        <section className="awbCard awbSessionShell">
          {(retro?.project_groups.length || 0) === 0 ? (
            <div className="awbEmptyState">所选日期区间内暂无活跃的 Nexus 项目任务运行记录</div>
          ) : (
            <div className="awbMasterDetail awbWorkbenchSplit has-selection">
              <div className="awbSessionList" aria-label="项目卷宗与任务树">
                {retro?.project_groups.map(grp => {
                  const isOpen = grp.project_id === activeProjectGroup?.project_id
                  return (
                    <div key={grp.project_id} className="awbProjectTreeCard">
                      <button
                        type="button"
                        className={`awbProjectGroupHead${isOpen ? ' is-active' : ''}`}
                        onClick={() => {
                          setSelectedProjectId(grp.project_id)
                          if (grp.tasks[0]) setSelectedTaskId(grp.tasks[0].task_id)
                        }}
                      >
                        <div className="awbProjectGroupTop">
                          <strong>{grp.project_title}</strong>
                          {grp.failed_runs > 0 && (
                            <span className="awbTag is-err tnum">{grp.failed_runs} 失败</span>
                          )}
                        </div>
                        <div className="awbProjectGroupMeta tnum">
                          <span>{grp.tasks.length} 项任务</span>
                          <span>{grp.total_runs} 次执行</span>
                          <span>{grp.deliverables_count} 份成果</span>
                          {grp.total_tokens > 0 && (
                            <span>{fmtCompact(grp.total_tokens)} Tok</span>
                          )}
                        </div>
                      </button>

                      {isOpen && (
                        <div className="awbProjectTaskList">
                          {grp.tasks.map(t => {
                            const isTaskSel = t.task_id === activeProjectTask?.task_id
                            return (
                              <button
                                key={t.task_id}
                                type="button"
                                className={`awbSubagentChildRow${isTaskSel ? ' is-selected' : ''}`}
                                onClick={() => setSelectedTaskId(t.task_id)}
                              >
                                <span className={`awbStatusDotMini ${statusTone(t.status)}`} />
                                <span className="awbSubagentChildTitle" title={t.title}>
                                  {t.title}
                                </span>
                                <em className="awbMetaChip tnum">{t.runs.length} 次</em>
                              </button>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>

              <div className="awbInspectorPane">
                {!activeProjectTask ? (
                  <div className="awbInspectorEmpty">
                    <strong>选择左侧项目卷宗下的任务</strong>
                  </div>
                ) : activeProjectTask.runs.length > 0 ? (
                  <div className="awbInspectorBody">
                    {activeProjectTask.runs.length > 1 && (
                      <div className="awbRunHistoryStrip">
                        <strong>该任务在区间内共经历 {activeProjectTask.runs.length} 次执行演进：</strong>
                        <div className="awbMiniChips tnum">
                          {activeProjectTask.runs.map((r, idx) => (
                            <span key={r.run_id} className={`awbTag ${statusTone(r.status)}`}>
                              Run #{activeProjectTask.runs.length - idx} · {statusLabelCn(r.status)}（
                              {formatDurationCompact(r.duration_ms)}）
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                    {renderTaskRunDetail(activeProjectTask.runs[0])}
                  </div>
                ) : (
                  <div className="awbNexusDetailBody">
                    <div className="awbNexusDetailHead">
                      <span className={`awbTag ${statusTone(activeProjectTask.status)}`}>
                        {statusLabelCn(activeProjectTask.status)}
                      </span>
                      <h3>{activeProjectTask.title}</h3>
                      <p className="awbMutedText">{activeProjectTask.summary}</p>
                    </div>
                    {activeProjectTask.result_summary && (
                      <div className="awbNexusBlock">
                        <h4>任务结果摘要</h4>
                        <div className="awbNexusMarkdownBox">
                          <MarkdownMessage content={activeProjectTask.result_summary} />
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {/* View 3: Wakeup Mode Diagnostics, Actual Model Spend & Watches/Gaps */}
      {view === 'patrols' && (
        <div className="awbGrid2Asym">
          <section className="awbCard">
            <div className="awbCardHead">
              <div>
                <h3>四大唤醒机制效率拆解</h3>
                <p>对比各唤醒模式的触发频次、有效动作转化率、算力消耗与耗时</p>
              </div>
            </div>
            <div className="awbTableWrap">
              <table className="awbTable awbTableCompact">
                <thead>
                  <tr>
                    <th>唤醒模式</th>
                    <th className="num">唤醒次数</th>
                    <th className="num">产生动作轮次</th>
                    <th className="num">异常</th>
                    <th className="num">累计耗时</th>
                    <th className="num">消耗 Token</th>
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(sum?.by_trigger_mode || {}).map(([mode, info]) => (
                    <tr
                      key={mode}
                      className="awbClickableRow"
                      onClick={() => {
                        setTriggerFilter(mode)
                        setTimelineFilter('all')
                        setView('timeline')
                      }}
                    >
                      <td>
                        <strong>{info.label}</strong>
                      </td>
                      <td className="num tnum">{fmt(info.count)}</td>
                      <td className="num tnum">
                        {fmt(info.with_actions)}{' '}
                        <span className="awbMutedText">
                          ({info.count > 0 ? fmtPercent(info.with_actions / info.count, 0) : '0%'})
                        </span>
                      </td>
                      <td className="num tnum">
                        {info.errors > 0 ? (
                          <span className="awbTag is-err">{info.errors}</span>
                        ) : (
                          '0'
                        )}
                      </td>
                      <td className="num tnum">{formatDurationCompact(info.duration_ms)}</td>
                      <td className="num tnum">
                        <strong>{fmtCompact(info.tokens)}</strong>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {(retro?.watches.length || 0) > 0 && (
              <div className="awbNexusBlock" style={{ marginTop: '16px' }}>
                <h4>Muse 事项盯防闹钟 ({retro?.watches.length})</h4>
                <div className="awbAuditCardList">
                  {retro?.watches.slice(0, 8).map(w => (
                    <div key={w.id} className="awbAuditItem">
                      <div className="awbAuditItemTop">
                        <span
                          className={`awbTag ${
                            w.status === 'triggered'
                              ? 'is-ok'
                              : w.status === 'active'
                                ? 'is-info'
                                : 'is-warn'
                          }`}
                        >
                          {w.status === 'triggered'
                            ? '已触发唤醒'
                            : w.status === 'active'
                              ? '盯防中'
                              : w.status}
                        </span>
                        <strong>{w.task_title || w.project_title || w.watch_type}</strong>
                        <span className="awbMutedText tnum">
                          {formatRelative(w.updated_at)}
                        </span>
                      </div>
                      {w.hint && <p>{w.hint}</p>}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>

          <section className="awbCard">
            <div className="awbCardHead">
              <div>
                <h3>Nexus 实际调用模型与费用明细</h3>
                <p>按原生 CLI 逐请求精确统计的模型消耗与等效花费</p>
              </div>
            </div>
            {models.length === 0 ? (
              <div className="awbEmptyState">所选区间暂无模型调用明细</div>
            ) : (
              <div className="awbTableWrap">
                <table className="awbTable awbTableCompact">
                  <thead>
                    <tr>
                      <th>模型</th>
                      <th className="num">调用</th>
                      <th className="num">缓存读</th>
                      <th className="num">总 Token</th>
                      <th className="num">费用 ({currency})</th>
                    </tr>
                  </thead>
                  <tbody>
                    {models.map(m => (
                      <tr key={`${m.agent}:${m.model}`}>
                        <td className="mono">{m.model}</td>
                        <td className="num tnum">{fmt(m.requests)}</td>
                        <td className="num tnum">{fmtCompact(m.cached_input_tokens)}</td>
                        <td className="num tnum">
                          <strong>{fmtCompact(m.total_tokens)}</strong>
                        </td>
                        <td className="num tnum">
                          {m.cost ? money(m.cost.estimated_spend_usd) : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      {/* View 4: Complete Raw CLI Sessions Archive */}
      <div hidden={view !== 'raw_cli'}>
        <SessionExplorerSection
          csrf={csrf}
          deviceId={deviceId}
          archiveStatus={archiveStatus}
          dashboardStart={dashboardStart}
          dashboardEnd={dashboardEnd}
          dashboardAgents={dashboardAgents}
          tick={tick}
          jumpTarget={rawCliJump}
          onJumpConsumed={() => setRawCliJump(null)}
          nexusMode
          embedded
        />
      </div>
    </div>
  )
}
