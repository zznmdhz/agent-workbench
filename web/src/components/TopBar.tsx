import { useEffect, useRef, useState } from 'react'
import BackgroundStatus from '../BackgroundStatus'
import { fmt, formatDateTime, friendlyDeviceName, type ThemeMode } from '../api'
import {
  getAgentMeta,
  type Agent,
  type ArchiveStatus,
  type BudgetAlertLevel,
  type BudgetCurrency,
  type DashboardTab,
  type Freshness,
  type ProjectionMeta,
  type UpdateStatus,
} from '../types'

export interface TopBarProps {
  activeTab: DashboardTab
  onTabChange: (tab: DashboardTab) => void
  onOpenCommandPalette: () => void
  csrf: string
  desktopMode: boolean
  update: UpdateStatus | null
  freshness: Freshness | null
  projectionMeta: ProjectionMeta | null
  archiveStatus: ArchiveStatus | null
  deviceId: string
  onDeviceChange: (deviceId: string) => void
  agents: string[]
  agent: Agent | ''
  onAgentChange: (agent: Agent | '') => void
  model: string
  modelChoices: string[]
  onModelChange: (model: string) => void
  start: string
  end: string
  preset: string
  onChooseRange: (days: number) => void
  onChooseYear: () => void
  onAllHistory: () => void
  onStartChange: (val: string) => void
  onEndChange: (val: string) => void
  previousRange: [string, string] | null
  onRestoreRange: () => void
  refreshing: boolean
  onRefresh: () => void
  onTickRefresh: () => void
  onReconnect: () => void
  onShutdown: () => void
  onRetryUpdate: () => void
  syncRootInput: string
  onSyncRootInputChange: (val: string) => void
  onSaveSyncRoot: () => void
  syncMessage: string
  modelCount?: number
  sessionCount?: number
  nexusCount?: number
  nexusHasAlert?: boolean
  budgetAlertLevel?: BudgetAlertLevel | null
  currency: BudgetCurrency
  onToggleCurrency: () => void
  reconnecting?: boolean
  isSyncing?: boolean
  theme: ThemeMode
  onToggleTheme: () => void
}

const TABS: { id: DashboardTab; label: string; shortcut: string }[] = [
  { id: 'overview', label: '全局总览', shortcut: '1' },
  { id: 'sessions', label: '对话回溯', shortcut: '2' },
  { id: 'nexus', label: 'Nexus 自动化', shortcut: '3' },
  { id: 'models_cost', label: '模型与成本', shortcut: '4' },
]

export function TopBar({
  activeTab,
  onTabChange,
  onOpenCommandPalette,
  csrf,
  desktopMode,
  update,
  freshness,
  projectionMeta,
  archiveStatus,
  deviceId,
  onDeviceChange,
  agents,
  agent,
  onAgentChange,
  model,
  modelChoices,
  onModelChange,
  start,
  end,
  preset,
  onChooseRange,
  onChooseYear,
  onAllHistory,
  onStartChange,
  onEndChange,
  previousRange,
  onRestoreRange,
  refreshing,
  onRefresh,
  onTickRefresh,
  onReconnect,
  onShutdown,
  onRetryUpdate,
  syncRootInput,
  onSyncRootInputChange,
  onSaveSyncRoot,
  syncMessage,
  modelCount,
  sessionCount,
  nexusCount,
  nexusHasAlert = false,
  budgetAlertLevel = null,
  currency,
  onToggleCurrency,
  reconnecting = false,
  isSyncing = false,
  theme,
  onToggleTheme,
}: TopBarProps) {
  const [showTelemetry, setShowTelemetry] = useState(false)
  const [showSystemMenu, setShowSystemMenu] = useState(false)
  const headerRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!showTelemetry && !showSystemMenu) return
    const onDocClick = (e: MouseEvent) => {
      if (headerRef.current && !headerRef.current.contains(e.target as Node)) {
        setShowTelemetry(false)
        setShowSystemMenu(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [showTelemetry, showSystemMenu])

  const telemetryTone: 'ok' | 'warn' | 'err' = reconnecting
    ? 'warn'
    : projectionMeta?.build_status === 'failed' || freshness?.status === 'transport_stale_or_error'
      ? 'err'
      : projectionMeta?.build_status === 'building' ||
          projectionMeta?.freshness !== 'current' ||
          freshness?.status === 'catching_up' ||
          !freshness
        ? 'warn'
        : 'ok'

  const telemetryLabel = reconnecting
    ? '重连中…'
    : projectionMeta?.build_status === 'building'
      ? '投影更新中'
      : freshness?.status === 'catching_up'
        ? '数据追赶中'
        : freshness?.status === 'transport_stale_or_error'
          ? '同步异常'
          : freshness?.status === 'local_source_current' && projectionMeta?.freshness === 'current'
            ? '实时已追平'
            : projectionMeta?.freshness === 'current'
              ? '底库已同步'
              : '连接核验中'

  const isNexusTab = activeTab === 'nexus'

  return (
    <header className="awbTopbar" ref={headerRef}>
      <div className="awbTopbarRow">
        <div className="awbTopbarLeft">
          <div className="awbBrand">
            <span className="awbBrandMark" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none">
                <rect x="2" y="2" width="20" height="20" rx="6" fill="currentColor" />
                <path
                  d="M12 6.5v11M6.5 12h11M8.2 8.2l7.6 7.6M15.8 8.2l-7.6 7.6"
                  stroke="#fff"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                />
              </svg>
            </span>
            <div className="awbBrandText">
              <strong>Agent Workbench</strong>
              <small>v{update?.current_version || '0.9.0'}</small>
            </div>
          </div>

          <nav className="awbTabs" role="tablist" aria-label="工作台主工作区">
            {TABS.map(tab => {
              const count =
                tab.id === 'models_cost' && modelCount != null
                  ? modelCount
                  : tab.id === 'sessions' && sessionCount != null
                    ? sessionCount
                    : tab.id === 'nexus' && nexusCount != null
                      ? nexusCount
                      : null
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === tab.id}
                  className={`awbTab${activeTab === tab.id ? ' is-active' : ''}`}
                  onClick={() => onTabChange(tab.id)}
                  title={`切换至${tab.label}（快捷键 Alt+${tab.shortcut}）`}
                >
                  <span>{tab.label}</span>
                  {tab.id === 'models_cost' && budgetAlertLevel && (
                    <span
                      className={`awbTabAlertDot is-${budgetAlertLevel}`}
                      title={
                        budgetAlertLevel === 'exceeded'
                          ? '预算已超限'
                          : budgetAlertLevel === 'critical'
                            ? '预算接近上限'
                            : '预算达到预警阈值'
                      }
                      aria-label="预算提醒"
                    />
                  )}
                  {tab.id === 'nexus' && nexusHasAlert && (
                    <span
                      className="awbTabAlertDot is-critical"
                      title="所选区间内存在失败的 Nexus 自动化任务或告警"
                      aria-label="Nexus 自动化提醒"
                    />
                  )}
                  {count !== null && <em className="awbTabBadge">{fmt(count)}</em>}
                </button>
              )
            })}
          </nav>
        </div>

        <div className="awbTopbarRight">
          <button
            type="button"
            className="awbCmdTrigger"
            onClick={onOpenCommandPalette}
            title="跨全历史搜索对话、Nexus 任务、文件与模型 (⌘K)"
          >
            <svg
              viewBox="0 0 18 18"
              width="14"
              height="14"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="8" cy="8" r="5.2" />
              <path d="m12 12 3.6 3.6" />
            </svg>
            <span className="awbCmdTriggerText">全历史搜索…</span>
            <kbd className="awbKbd">⌘K</kbd>
          </button>

          <div className="awbPopoverWrap">
            <button
              type="button"
              className={`awbTelemetryPill is-${telemetryTone}${reconnecting ? ' is-reconnecting' : ''}`}
              onClick={() => {
                setShowTelemetry(v => !v)
                setShowSystemMenu(false)
              }}
              aria-expanded={showTelemetry}
              title="查看数据新鲜度与投影水位"
            >
              <span className="awbStatusDot" aria-hidden="true" />
              <span>{telemetryLabel}</span>
            </button>
            {showTelemetry && (
              <div className="awbPopover" role="dialog" aria-label="同步与投影状态">
                <div className="awbPopoverHead">
                  <strong>数据新鲜度与同步水位</strong>
                  <button
                    type="button"
                    className="awbIconBtn"
                    onClick={() => setShowTelemetry(false)}
                    aria-label="关闭"
                  >
                    ×
                  </button>
                </div>
                <dl className="awbMetaDl">
                  <div>
                    <dt>服务模式</dt>
                    <dd>{desktopMode ? '本机桌面模式' : '中心汇总服务（HTTP 推送）'}</dd>
                  </div>
                  <div>
                    <dt>最近收录消息</dt>
                    <dd className="tnum">{formatDateTime(freshness?.latest_received_message_at)}</dd>
                  </div>
                  {freshness?.realtime_pending !== undefined && (
                    <div>
                      <dt>传输队列</dt>
                      <dd className="tnum">
                        实时 {fmt(freshness.realtime_pending)} · 历史{' '}
                        {fmt(freshness.history_pending || 0)} · 待 ACK{' '}
                        {fmt(freshness.received_waiting_ack || 0)}
                      </dd>
                    </div>
                  )}
                  {(freshness?.error_class || freshness?.status === 'transport_stale_or_error') && (
                    <div>
                      <dt>通道诊断</dt>
                      <dd className="tnum">
                        {freshness.error_class
                          ? `异常（${freshness.error_class}${
                              freshness.consecutive_errors && freshness.consecutive_errors > 1
                                ? ` · 连续 ${freshness.consecutive_errors} 次`
                                : ''
                            }）`
                          : '采集心跳超时'}
                      </dd>
                    </div>
                  )}
                  {projectionMeta && (
                    <>
                      <div>
                        <dt>投影版本</dt>
                        <dd className="tnum">
                          v{projectionMeta.generation}.{projectionMeta.revision}（
                          {projectionMeta.freshness === 'current' ? '已追平' : '追赶中'}）
                        </dd>
                      </div>
                      <div>
                        <dt>投影更新</dt>
                        <dd className="tnum">{formatDateTime(projectionMeta.last_success_at)}</dd>
                      </div>
                    </>
                  )}
                </dl>
                <p className="awbPopoverNote">
                  {reconnecting
                    ? '本机服务暂时无响应，已保留当前统计并在后台自动重连。'
                    : '“今天”视图有新数据时每分钟自动静默刷新；所有统计均遵循“缺字段不补 0”诚实口径。'}
                </p>
              </div>
            )}
          </div>

          <button
            type="button"
            className="awbCurrencyToggle tnum"
            onClick={onToggleCurrency}
            title="切换全站费用显示币种 (USD / CNY)"
          >
            {currency === 'CNY' ? '¥ CNY' : '$ USD'}
          </button>

          <button
            type="button"
            className="awbThemeToggle"
            onClick={onToggleTheme}
            aria-label={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}
            title={theme === 'dark' ? '当前深色模式 · 点击切换浅色' : '当前浅色模式 · 点击切换深色'}
          >
            {theme === 'dark' ? (
              <svg
                viewBox="0 0 20 20"
                width="15"
                height="15"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="10" cy="10" r="4" />
                <path d="M10 2.2v1.6M10 16.2v1.6M4.5 4.5l1.1 1.1M14.4 14.4l1.1 1.1M2.2 10h1.6M16.2 10h1.6M4.5 15.5l1.1-1.1M14.4 5.6l1.1-1.1" />
              </svg>
            ) : (
              <svg
                viewBox="0 0 20 20"
                width="15"
                height="15"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M16.4 12.1A6.5 6.5 0 0 1 7.9 3.6a6.5 6.5 0 1 0 8.5 8.5Z" />
              </svg>
            )}
          </button>

          {desktopMode && (
            <div className="awbPopoverWrap">
              <button
                type="button"
                className={`awbThemeToggle${showSystemMenu ? ' is-active' : ''}`}
                onClick={() => {
                  setShowSystemMenu(v => !v)
                  setShowTelemetry(false)
                }}
                aria-expanded={showSystemMenu}
                aria-label="本机同步与系统管理"
                title="本机同步与后台进程管理"
              >
                <svg
                  viewBox="0 0 20 20"
                  width="15"
                  height="15"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="10" cy="10" r="2.6" />
                  <path d="M10 2.5v2M10 15.5v2M3.5 6.2l1.7 1M14.8 12.8l1.7 1M3.5 13.8l1.7-1M14.8 7.2l1.7-1" />
                </svg>
              </button>
              {showSystemMenu && (
                <div className="awbPopover awbSystemPopover" role="dialog" aria-label="本机同步与后台管理">
                  <div className="awbPopoverHead">
                    <strong>本机采集与归档同步</strong>
                    <button
                      type="button"
                      className="awbIconBtn"
                      onClick={() => setShowSystemMenu(false)}
                      aria-label="关闭"
                    >
                      ×
                    </button>
                  </div>
                  <BackgroundStatus
                    csrf={csrf}
                    onRefresh={onTickRefresh}
                    onReconnect={onReconnect}
                  />
                  <div className="awbSystemSyncForm">
                    <label className="awbField">
                      <span>NAS 同步目录</span>
                      <input
                        type="text"
                        value={syncRootInput}
                        onChange={e => onSyncRootInputChange(e.target.value)}
                        placeholder="选择已同步的 Sync_AI 路径"
                      />
                    </label>
                    <div className="awbSystemSyncActions">
                      <button
                        type="button"
                        className="awbBtnSecondary awbBtnSm"
                        onClick={onSaveSyncRoot}
                        disabled={!syncRootInput.trim()}
                      >
                        保存同步目录
                      </button>
                      <span className="awbMutedText">
                        {archiveStatus?.sync_ready ? '已连接' : '未连接'}
                      </span>
                    </div>
                    {syncMessage && (
                      <div className="awbStatusMsg" role="status">
                        {syncMessage}
                      </div>
                    )}
                  </div>
                  <div className="awbSystemDangerZone">
                    <span className="awbMutedText">停止采集进程（通常由统一启动器控制）</span>
                    <button
                      type="button"
                      className="awbBtnDangerGhost awbBtnSm"
                      onClick={() => {
                        setShowSystemMenu(false)
                        onShutdown()
                      }}
                    >
                      退出后台
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            className="awbBtnPrimary awbBtnRefresh"
            onClick={onRefresh}
            disabled={refreshing}
            title="立即刷新当前区间全部统计"
          >
            <svg
              className={refreshing ? 'awbSpin' : ''}
              viewBox="0 0 16 16"
              width="13"
              height="13"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7" />
              <path d="M13.5 2.5v2.8h-2.8" />
            </svg>
            <span>{refreshing ? '刷新中' : '刷新'}</span>
          </button>
        </div>
      </div>

      {update?.available && update.state === 'downloading' && (
        <div className="awbBanner is-info" role="status">
          检测到新版本 v{update.latest_version}，正在下载并校验安装包：{update.progress}%
        </div>
      )}
      {update?.available && update.state === 'installing' && (
        <div className="awbBanner is-info" role="status">
          安装包已校验，正在自动关闭旧版、安装并重启工作台，请稍候…
        </div>
      )}
      {update?.available && update.state === 'error' && (
        <div className="awbBanner is-err" role="alert">
          <span>自动更新失败：{update.error}。当前版本仍可正常使用。</span>
          {update.latest_version && (
            <button type="button" className="awbBtnSecondary" onClick={onRetryUpdate}>
              重试更新
            </button>
          )}
        </div>
      )}

      {/* Always-On Unified Context Ribbon across ALL 4 Workspaces */}
      <div className="awbFilterRibbon" role="region" aria-label="全站统一上下文筛选">
        <div className="awbFilterGroup">
          <label className="awbSelectPill" aria-label="来源电脑">
            <span className="awbSelectPrefix">设备</span>
            <select value={deviceId} onChange={e => onDeviceChange(e.target.value)}>
              <option value="">全部电脑</option>
              {archiveStatus?.devices.map(row => (
                <option key={row.id} value={row.id}>
                  {friendlyDeviceName(row.name)}
                  {row.local ? '（本机）' : ''}
                </option>
              ))}
            </select>
          </label>

          {isNexusTab ? (
            <span className="awbContextLockPill" title="Nexus 自动化工作区固定聚焦枢流 Nexus 全引擎任务与大脑巡检">
              <i style={{ background: 'var(--agent-nexus)' }} aria-hidden="true" />
              聚焦域：枢流 Nexus 自动化（共享全站时间轴）
            </span>
          ) : (
            <>
              <div className="awbAgentPills" role="group" aria-label="平台筛选">
                <button
                  type="button"
                  className={`awbPill${agent === '' ? ' is-active' : ''}`}
                  aria-pressed={agent === ''}
                  onClick={() => onAgentChange('')}
                >
                  全部平台
                </button>
                {agents
                  .filter(id => !(activeTab === 'sessions' && id === 'nexus'))
                  .map(id => {
                    const meta = getAgentMeta(id)
                    const active = agent === id
                    return (
                      <button
                        key={id}
                        type="button"
                        className={`awbPill${active ? ' is-active' : ''}`}
                        aria-pressed={active}
                        onClick={() => onAgentChange(active ? '' : id)}
                        style={
                          active
                            ? {
                                background: meta.soft,
                                color: meta.ink,
                                borderColor: meta.border,
                              }
                            : undefined
                        }
                      >
                        <i
                          className="awbAgentDot"
                          style={{ background: meta.color }}
                          aria-hidden="true"
                        />
                        <span>{meta.label === 'Antigravity CLI (Nexus)' ? 'Nexus CLI' : meta.label}</span>
                      </button>
                    )
                  })}
              </div>

              <label className="awbSelectPill" aria-label="模型筛选">
                <span className="awbSelectPrefix">模型</span>
                <select value={model} onChange={e => onModelChange(e.target.value)}>
                  <option value="">全部模型</option>
                  {modelChoices.map(m => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </label>
              {model && (
                <button
                  type="button"
                  className="awbClearChip"
                  onClick={() => onModelChange('')}
                  title="清除模型筛选"
                >
                  {model.length > 18 ? `${model.slice(0, 16)}…` : model} ×
                </button>
              )}
            </>
          )}
        </div>

        <div className="awbFilterGroup awbFilterRight">
          {previousRange && (
            <button
              type="button"
              className="awbBreadcrumbBtn"
              onClick={onRestoreRange}
              title={`恢复原时间范围 ${previousRange[0]} 至 ${previousRange[1]}`}
            >
              ← 返回 {previousRange[0].slice(5)}–{previousRange[1].slice(5)}
            </button>
          )}
          <div className="awbRangePresets" role="group" aria-label="统一日期范围预设">
            {(
              [
                [1, '今天'],
                [7, '7天'],
                [15, '15天'],
                [30, '30天'],
              ] as const
            ).map(([days, label]) => (
              <button
                key={days}
                type="button"
                className={preset === String(days) ? 'is-active' : ''}
                aria-pressed={preset === String(days)}
                onClick={() => onChooseRange(days)}
              >
                {label}
              </button>
            ))}
            <button
              type="button"
              className={preset === 'year' ? 'is-active' : ''}
              aria-pressed={preset === 'year'}
              onClick={onChooseYear}
            >
              今年
            </button>
            <button
              type="button"
              className={preset === 'all' ? 'is-active' : ''}
              aria-pressed={preset === 'all'}
              onClick={onAllHistory}
            >
              全历史
            </button>
          </div>
          <div className="awbDateInputs">
            <input
              type="date"
              aria-label="开始日期"
              value={start}
              onChange={e => onStartChange(e.target.value)}
            />
            <span aria-hidden="true">–</span>
            <input
              type="date"
              aria-label="结束日期"
              value={end}
              onChange={e => onEndChange(e.target.value)}
            />
          </div>
        </div>
      </div>

      {isSyncing && (
        <div className="awbTopProgress" role="progressbar" aria-label="正在同步统计数据" />
      )}
    </header>
  )
}
