import { useState } from 'react'
import BackgroundStatus from '../BackgroundStatus'
import { fmt, formatDateTime, friendlyDeviceName, type ThemeMode } from '../api'
import {
  getAgentMeta,
  type Agent,
  type ArchiveStatus,
  type BudgetAlertLevel,
  type DashboardTab,
  type Freshness,
  type ProjectionMeta,
  type UpdateStatus,
} from '../types'

export interface TopBarProps {
  activeTab: DashboardTab
  onTabChange: (tab: DashboardTab) => void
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
  budgetAlertLevel?: BudgetAlertLevel | null
  reconnecting?: boolean
  isSyncing?: boolean
  theme: ThemeMode
  onToggleTheme: () => void
}

const TABS: { id: DashboardTab; label: string }[] = [
  { id: 'overview', label: '总览分析' },
  { id: 'models', label: '模型洞察' },
  { id: 'budget', label: '预算与定价' },
  { id: 'sessions', label: '会话浏览器' },
]

export function TopBar({
  activeTab,
  onTabChange,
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
  budgetAlertLevel = null,
  reconnecting = false,
  isSyncing = false,
  theme,
  onToggleTheme,
}: TopBarProps) {
  const [showTelemetry, setShowTelemetry] = useState(false)
  const [showDesktopDrawer, setShowDesktopDrawer] = useState(false)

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
    ? '正在重连本机服务…'
    : projectionMeta?.build_status === 'building'
      ? '投影更新中'
      : freshness?.status === 'catching_up'
        ? '数据追赶中'
        : freshness?.status === 'transport_stale_or_error'
          ? '同步通道异常'
          : freshness?.status === 'local_source_current' && projectionMeta?.freshness === 'current'
            ? '实时已追平'
            : projectionMeta?.freshness === 'current'
              ? '底库已同步'
              : '连接状态待核验'

  const showGlobalFilters = activeTab !== 'sessions' && activeTab !== 'budget'

  return (
    <header className="awbTopbar">
      <div className="awbTopbarRow">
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
            <small>v{update?.current_version || '0.8.0'}</small>
          </div>
        </div>

        <nav className="awbTabs" role="tablist" aria-label="工作台视图">
          {TABS.map(tab => {
            const count =
              tab.id === 'models' && modelCount != null
                ? modelCount
                : tab.id === 'sessions' && sessionCount != null
                  ? sessionCount
                  : null
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={activeTab === tab.id}
                className={`awbTab${activeTab === tab.id ? ' is-active' : ''}`}
                onClick={() => onTabChange(tab.id)}
              >
                <span>{tab.label}</span>
                {tab.id === 'budget' && budgetAlertLevel && (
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
                {count !== null && <em className="awbTabBadge">{fmt(count)}</em>}
              </button>
            )
          })}
        </nav>

        <div className="awbTopbarRight">
          <div className="awbPopoverWrap">
            <button
              type="button"
              className={`awbTelemetryPill is-${telemetryTone}${reconnecting ? ' is-reconnecting' : ''}`}
              onClick={() => setShowTelemetry(v => !v)}
              aria-expanded={showTelemetry}
              title="查看数据新鲜度与投影状态"
            >
              <span className="awbStatusDot" aria-hidden="true" />
              <span>{telemetryLabel}</span>
            </button>
            {showTelemetry && (
              <div className="awbPopover" role="dialog" aria-label="同步与投影状态">
                <div className="awbPopoverHead">
                  <strong>数据新鲜度与投影</strong>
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
                    <dd>{formatDateTime(freshness?.latest_received_message_at)}</dd>
                  </div>
                  {freshness?.realtime_pending !== undefined && (
                    <div>
                      <dt>传输队列</dt>
                      <dd className="tnum">
                        实时待传 {fmt(freshness.realtime_pending)} · 历史待传{' '}
                        {fmt(freshness.history_pending || 0)} · 待确认{' '}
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
                        {freshness.local_transport_age_seconds != null
                          ? ` · 状态于 ${Math.round(freshness.local_transport_age_seconds)}s 前更新`
                          : ''}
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
                    ? '本机服务暂时无响应，已保留当前页面统计并在后台自动重连，服务恢复后立即续传。'
                    : '“今天”视图在页面可见且有新数据时每分钟自动刷新；历史区间请点击手动刷新。离线或未同步设备数据另计。'}
                </p>
              </div>
            )}
          </div>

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
                width="16"
                height="16"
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
                width="16"
                height="16"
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
            <button
              type="button"
              className={`awbBtnGhost${showDesktopDrawer ? ' is-active' : ''}`}
              onClick={() => setShowDesktopDrawer(v => !v)}
              aria-expanded={showDesktopDrawer}
            >
              本机与同步
            </button>
          )}

          <button
            type="button"
            className="awbBtnPrimary"
            onClick={onRefresh}
            disabled={refreshing}
            title="立即刷新当前统计"
          >
            <svg
              className={refreshing ? 'awbSpin' : ''}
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
            <span>{refreshing ? '刷新中…' : '刷新'}</span>
          </button>

          {desktopMode && (
            <button
              type="button"
              className="awbBtnDangerGhost"
              onClick={onShutdown}
              title="退出后台采集进程"
            >
              退出后台
            </button>
          )}
        </div>
      </div>

      {desktopMode && showDesktopDrawer && (
        <div className="awbDesktopDrawer">
          <BackgroundStatus
            csrf={csrf}
            onRefresh={onTickRefresh}
            onReconnect={onReconnect}
          />
          <div className="awbSyncRow">
            <label className="awbFieldInline">
              <span>NAS 同步目录</span>
              <input
                type="text"
                value={syncRootInput}
                onChange={e => onSyncRootInputChange(e.target.value)}
                placeholder="选择已同步的 Sync_AI 路径"
              />
            </label>
            <button
              type="button"
              className="awbBtnSecondary"
              onClick={onSaveSyncRoot}
              disabled={!syncRootInput.trim()}
            >
              保存目录
            </button>
            <span className="awbMutedText">
              {archiveStatus?.sync_ready ? '同步目录已连接' : '同步目录未连接'} · 仅同步索引与归档，不备份原始文件
            </span>
            {syncMessage && (
              <span className="awbStatusMsg" role="status">
                {syncMessage}
              </span>
            )}
          </div>
        </div>
      )}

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

      {showGlobalFilters && (
        <div className="awbFilterRibbon" role="region" aria-label="全局分析筛选">
          <div className="awbFilterGroup">
            <label className="awbSelectPill" aria-label="来源电脑">
              <span className="awbSelectPrefix">设备</span>
              <select value={deviceId} onChange={e => onDeviceChange(e.target.value)}>
                <option value="">全部电脑（去重汇总）</option>
                {archiveStatus?.devices.map(row => (
                  <option key={row.id} value={row.id}>
                    {friendlyDeviceName(row.name)} · {row.os}
                    {row.local ? '（本机）' : ''}
                  </option>
                ))}
              </select>
            </label>

            <div className="awbAgentPills" role="group" aria-label="平台筛选">
              <button
                type="button"
                className={`awbPill${agent === '' ? ' is-active' : ''}`}
                aria-pressed={agent === ''}
                onClick={() => onAgentChange('')}
              >
                全部平台
              </button>
              {agents.map(id => {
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
                    <span>{meta.label}</span>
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
                清除模型 ×
              </button>
            )}
          </div>

          <div className="awbFilterGroup awbFilterRight">
            {previousRange && (
              <button
                type="button"
                className="awbBreadcrumbBtn"
                onClick={onRestoreRange}
                title={`恢复原范围 ${previousRange[0]} 至 ${previousRange[1]}`}
              >
                ← 返回原范围 ({previousRange[0].slice(5)}–{previousRange[1].slice(5)})
              </button>
            )}
            <div className="awbRangePresets" role="group" aria-label="快捷日期范围">
              {(
                [
                  [1, '今天'],
                  [7, '近 7 天'],
                  [15, '近 15 天'],
                  [30, '近 30 天'],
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
                今年至今
              </button>
              <button
                type="button"
                className={preset === 'all' ? 'is-active' : ''}
                aria-pressed={preset === 'all'}
                onClick={onAllHistory}
              >
                全部历史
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
      )}
      {isSyncing && (
        <div className="awbTopProgress" role="progressbar" aria-label="正在同步统计数据" />
      )}
    </header>
  )
}
