export type KnownAgent = 'codex' | 'claude' | 'hermes' | 'antigravity' | 'nexus'
export type Agent = KnownAgent | (string & {})

export type DashboardTab = 'overview' | 'sessions' | 'nexus' | 'models_cost'
export type ModelsCostSubView = 'models' | 'cost'

export interface AgentMeta {
  id: string
  label: string
  short: string
  color: string
  soft: string
  ink: string
  border: string
  precisionLabel: string
  precisionNote: string
}

export const AGENT_ORDER: readonly string[] = ['hermes', 'codex', 'antigravity', 'nexus', 'claude']

export const AGENT_META: Record<string, AgentMeta> = {
  hermes: {
    id: 'hermes',
    label: 'Hermes',
    short: 'H',
    color: 'var(--agent-hermes)',
    soft: 'var(--agent-hermes-soft)',
    ink: 'var(--agent-hermes-ink)',
    border: 'var(--agent-hermes-border)',
    precisionLabel: '会话模型汇总',
    precisionNote: '按原生会话模型汇总计入；仅完整落入同一时间格时分配至该格，跨格不摊分。',
  },
  codex: {
    id: 'codex',
    label: 'Codex',
    short: 'C',
    color: 'var(--agent-codex)',
    soft: 'var(--agent-codex-soft)',
    ink: 'var(--agent-codex-ink)',
    border: 'var(--agent-codex-border)',
    precisionLabel: '逐请求精确',
    precisionNote: '按逐次 API 请求精确统计；已完成顶层任务时长由原生事件核验。',
  },
  antigravity: {
    id: 'antigravity',
    label: 'Antigravity',
    short: 'A',
    color: 'var(--agent-antigravity)',
    soft: 'var(--agent-antigravity-soft)',
    ink: 'var(--agent-antigravity-ink)',
    border: 'var(--agent-antigravity-border)',
    precisionLabel: '逐请求 / 区间',
    precisionNote: '来自 Antigravity 会话与模型调用记录；支持逐请求及区间归属。',
  },
  nexus: {
    id: 'nexus',
    label: 'Antigravity CLI (Nexus)',
    short: 'N',
    color: 'var(--agent-nexus)',
    soft: 'var(--agent-nexus-soft)',
    ink: 'var(--agent-nexus-ink)',
    border: 'var(--agent-nexus-border)',
    precisionLabel: '逐请求精确',
    precisionNote: '来自 Nexus 调用的 Antigravity CLI 原生记录；Token 与费用按实际调用模型精确统计，会话独立归档于 Nexus 页面。',
  },
  claude: {
    id: 'claude',
    label: 'Claude',
    short: '✳',
    color: 'var(--agent-claude)',
    soft: 'var(--agent-claude-soft)',
    ink: 'var(--agent-claude-ink)',
    border: 'var(--agent-claude-border)',
    precisionLabel: '逐请求精确',
    precisionNote: '按逐次 API 请求精确记录；缺失缓存字段的原始记录不补算。',
  },
}

export function getAgentMeta(agent: string): AgentMeta {
  const key = (agent || '').toLowerCase()
  if (AGENT_META[key]) return AGENT_META[key]
  const label = key ? key.charAt(0).toUpperCase() + key.slice(1) : 'Unknown'
  return {
    id: key || 'unknown',
    label,
    short: label.charAt(0).toUpperCase(),
    color: 'var(--agent-default)',
    soft: 'var(--agent-default-soft)',
    ink: 'var(--agent-default-ink)',
    border: 'var(--agent-default-border)',
    precisionLabel: '原生记录',
    precisionNote: '来自 Workbench 底库归档记录。',
  }
}

export function orderedAgents(keys: Iterable<string>): string[] {
  const set = new Set<string>()
  for (const k of keys) {
    if (k) set.add(k)
  }
  const result: string[] = []
  for (const preferred of AGENT_ORDER) {
    if (set.has(preferred)) {
      result.push(preferred)
      set.delete(preferred)
    }
  }
  for (const extra of Array.from(set).sort()) {
    result.push(extra)
  }
  return result
}

export function precisionLabel(precision?: string | null): string {
  switch (precision) {
    case 'request':
      return '逐请求精确'
    case 'session_model_aggregate':
      return '会话模型汇总'
    case 'mixed_request_and_counter_interval':
      return '混合区间'
    case 'counter_interval':
      return '计数器区间'
    case 'unallocated':
      return '未分配'
    default:
      return precision || '标准口径'
  }
}

export interface Totals {
  requests: number
  input_tokens: number
  fresh_input_tokens: number
  cached_input_tokens: number
  cache_creation_tokens: number
  output_tokens: number
  total_tokens: number
  cache_hit_rate?: number | null
  request_count_unknown_rows?: number
}

export interface Source extends Totals {
  status: string
  precision: 'request' | 'session_model_aggregate' | 'mixed_request_and_counter_interval' | 'counter_interval' | string
  earliest: string | null
  latest: string | null
  files: number
  deferred: number
  partial_rows?: number
  updated_files?: number
  missing_cache_read?: number
  missing_cache_write?: number
  unknown_call_count_rows?: number
  counter_intervals?: number
  unallocated_rows?: number
}

export interface Trend extends Totals {
  period: string
  by_agent?: Record<string, number>
  by_kind?: {
    interactive: number
    internal: number
    unknown: number
  }
}

export interface ModelCost {
  estimated_spend_usd: number | null
  cache_savings_usd: number | null
  priced: boolean
  tier?: string | null
  effective_from?: string | null
  source?: string | null
  source_url?: string | null
  input_per_1m?: number | null
  cached_input_per_1m?: number | null
  output_per_1m?: number | null
}

export interface ModelRow extends Totals {
  agent: Agent
  model: string
  cost?: ModelCost | null
}

export interface KindBreakdownEntry extends Totals {
  session_count?: number
}

export interface UsageKindBreakdown {
  interactive: KindBreakdownEntry
  internal: KindBreakdownEntry
  unknown: KindBreakdownEntry
}

export interface HighContextAnomaly {
  agent: Agent
  native_id: string
  device_id: string
  title: string
  model: string
  occurred_at: string
  input_tokens: number
  fresh_input_tokens: number
  cached_input_tokens: number
  output_tokens: number
  total_tokens: number
  cache_hit_rate: number | null
}

export interface LowCacheSessionAnomaly {
  agent: Agent
  native_id: string
  device_id: string
  title: string
  session_kind: string
  total_tokens: number
  input_tokens: number
  fresh_input_tokens: number
  cached_input_tokens: number
  cache_hit_rate: number | null
  requests: number
}

export interface UsageAnomalies {
  high_context_requests: HighContextAnomaly[]
  low_cache_sessions: LowCacheSessionAnomaly[]
  summary: {
    high_context_threshold: number
    high_context_count: number
    low_cache_threshold: number
    low_cache_min_input: number
    low_cache_session_count: number
  }
}

export interface AgentCostSummary {
  estimated_spend_usd: number | null
  cache_savings_usd: number | null
  priced_tokens: number
  unpriced_tokens: number
}

export interface UsageCost {
  currency: string
  priced_tokens: number
  unpriced_tokens: number
  coverage_ratio: number | null
  estimated_spend_usd: number | null
  cache_savings_usd: number | null
  without_cache_usd: number | null
  unpriced_models: string[]
  by_agent: Record<string, AgentCostSummary>
  note: string
  fx_usd_to_cny?: number | null
  synced_at?: string | null
  long_context_requests?: number | null
}

export interface OverviewSession extends Totals {
  agent: Agent
  native_id: string
  device_id: string
  title: string
  last_request: string
  session_kind?: 'interactive' | 'internal' | 'unknown' | string
  session_source?: string | null
  created_at?: string | null
}

export type HeatView = 'year' | 'month' | 'week' | 'day' | 'custom'

export interface ProjectionMeta {
  generation: number
  revision: number
  projected_seq: number
  source_latest_seq: number
  build_status: string
  freshness: string
  last_success_at: string
  error?: string
}

export interface UnallocatedUsage {
  device_id: string
  agent: Agent
  native_id: string
  source_id?: string | null
  usage_key?: string | null
  amount?: number | null
  reason?: string | null
  until?: string | null
}

export interface Usage {
  status: string
  summary: Totals
  sources: Record<string, Source>
  models: ModelRow[]
  sessions: OverviewSession[]
  session_count: number
  session_counts?: {
    interactive: number
    internal: number
    unknown: number
    total: number
  }
  trend: Trend[]
  trend_granularity: 'day' | 'week' | 'month'
  heatmap: Trend[]
  heatmap_view: HeatView
  heatmap_granularity: 'day' | 'hour' | 'month'
  unattributed_tokens: number
  unallocated_usage?: UnallocatedUsage[]
  kind_breakdown?: UsageKindBreakdown | null
  anomalies?: UsageAnomalies | null
  cost?: UsageCost | null
  note: string
}

export interface ReportModel extends Totals {
  agent: Agent
  model: string
  cache_hit_rate: number | null
  cost?: ModelCost | null
}

export interface ModelSeriesRow extends Totals {
  period: string
  agent: Agent
  model: string
}

export interface ModelHourRow extends Totals {
  hour: number
  agent: Agent
  model: string
}

export interface ScatterPoint {
  agent: Agent
  model: string
  at: string
  precision?: string
  input_tokens: number
  output_tokens: number
  cached_input_tokens: number
  total_tokens: number
}

export interface ModelReportData {
  grain: 'day' | 'week' | 'month'
  periods: string[]
  models: ReportModel[]
  series: ModelSeriesRow[]
  hours: ModelHourRow[]
  points: ScatterPoint[]
  point_count: number
  note: string
}

export interface Overview {
  usage: Usage
  report: ModelReportData
  projection: ProjectionMeta
}

export interface TimeCell {
  period: string
  agent_ms: number
  wall_ms: number
  verified_ms: number
  runs: number
}

export type TimeTotals = Omit<TimeCell, 'period'>

export interface Freshness {
  status: string
  latest_received_message_at?: string | null
  native_message_at?: string | null
  realtime_pending?: number
  history_pending?: number
  received_waiting_ack?: number
  error_class?: string | null
  local_transport_status?: string | null
  local_transport_age_seconds?: number | null
  scan_backlog?: boolean
  last_ok_at?: string | null
  consecutive_errors?: number | null
  checked_at: string
}

export interface SubagentChild {
  device_id: string
  agent: Agent
  native_id: string
  title: string
  session_kind: string
  session_source: string
  created_at?: string | null
  last_at?: string | null
  session_total_tokens?: number | null
  session_tokens_partial?: boolean
}

export interface DaySession extends TimeTotals {
  agent: Agent
  native_id: string
  device_id: string
  device_name?: string | null
  session_total_tokens?: number | null
  session_tokens_partial?: boolean
  title: string
  session_kind?: 'interactive' | 'internal' | 'unknown' | string
  session_source?: string | null
  parent_session_id?: string | null
  parent_title?: string | null
  subagent_count?: number
  subagent_total_tokens?: number | null
  subagents?: SubagentChild[]
  first_at: string
  last_at: string
  messages: number
  user_turns: number
  text_chars: number
  file_count: number
  storage_bytes: number | null
  storage_kind: 'record' | 'payload'
  can_open_folder: boolean
  preview: string
  match?: { type: string; excerpt: string } | null
}

export interface Activity {
  summary: TimeTotals
  by_agent: Record<string, TimeTotals>
  heatmap: TimeCell[]
  heatmap_granularity: 'day' | 'hour' | 'month'
  focus_day: string
  note: string
  source: {
    updated_files?: number
    read_errors?: number
    hermes_ready: boolean
    unknown_turn_boundaries?: number
  }
}

export interface SessionPreparing {
  state: 'building'
  done: number
  total: number
  error?: string
}

export interface SessionCounts {
  created: {
    interactive: number
    internal: number
    unknown: number
    total: number
  }
  interactive_sources: Record<string, number>
  undated_historical_records: number
  note: string
}

export interface SessionBrowser {
  day: string
  through: string
  query: string
  counts: Record<string, number>
  session_count: number
  sessions: DaySession[]
  projection?: { state: 'ready'; source_checkpoint: number }
}

export interface ConversationItem {
  id: string
  role: string
  occurred_at: string
  body: string
  content_state?: 'full' | 'missing' | 'stats_only' | string
  omission_reason?: string | null
  source_id?: string | null
  profile?: string | null
}

export interface Conversation {
  count: number
  items: ConversationItem[]
}

export interface SessionInspectorSource {
  path: string
  bytes: number | null
  status: string
}

export interface SessionInspectorFileEvent {
  occurred_at: string
  native_path: string
  relation: string
  evidence: unknown
  source_file: string
  current_bytes: number | null
  current_state: string
}

export interface SessionInspector {
  agent: Agent
  native_id: string
  device_id?: string
  cwd: string | null
  sources: SessionInspectorSource[]
  record_bytes: number | null
  payload_bytes: number | null
  file_events: SessionInspectorFileEvent[]
  unique_file_count: number
  possible_file_count: number
  confirmed_event_count: number
  coverage: string
}

export interface SessionRequestItem extends Totals {
  request_id: string
  occurred_at: string
  model: string
  first_seen?: number | string | null
  time_basis?: string | null
  api_call_count?: number | null
  precision: string
}

export interface SessionRequestsResponse {
  items: SessionRequestItem[]
  count: number
  precision: string
}

export interface UpdateStatus {
  available: boolean
  current_version: string
  state: 'idle' | 'available' | 'current' | 'downloading' | 'installing' | 'error'
  latest_version: string | null
  progress: number
  error: string | null
}

export interface ArchiveDevice {
  id: string
  name: string
  os: string
  local: boolean
  facts: number
  last_imported: string | null
}

export interface ArchiveStatus {
  local_device_id: string
  sync_root: string | null
  sync_ready: boolean
  devices: ArchiveDevice[]
}

export interface SessionJumpTarget {
  agent: Agent
  native_id: string
  device_id: string
  day?: string
  title?: string
  session_kind?: string
  inspector_tab?: 'conversation' | 'requests' | 'files'
  query_highlight?: string
  nexus_ref_kind?: 'task_run' | 'brain_audit'
  nexus_ref_id?: string
}

export type BudgetCurrency = 'USD' | 'CNY'
export type BudgetAccountingMode = 'equivalent_api' | 'actual_billing'
export type BudgetAlertLevel = 'warn' | 'critical' | 'exceeded'
export type BudgetLimitStatus = 'unset' | 'ok' | 'warn' | 'critical' | 'exceeded'
export type AgentBillingMode = 'api' | 'subscription'

export interface AgentBudgetSetting {
  billing_mode: AgentBillingMode
  monthly_fee_usd: number
  daily_cap_usd: number | null
  monthly_cap_usd: number | null
}

export interface BudgetConfig {
  schema_version: number
  currency_display: BudgetCurrency
  accounting_mode: BudgetAccountingMode
  daily_budget_usd: number | null
  weekly_budget_usd: number | null
  monthly_budget_usd: number | null
  alert_thresholds: {
    warn: number
    critical: number
  }
  auto_sync_daily: boolean
  agent_settings: Record<string, AgentBudgetSetting>
}

export interface BudgetTodaySummary {
  date: string
  equivalent_api_usd: number
  actual_billing_usd: number
  cache_savings_usd: number
  without_cache_usd: number
  priced_tokens: number
  unpriced_tokens: number
  coverage_ratio: number | null
  unpriced_models: string[]
  budget_usd: number | null
  utilized_usd: number
  utilization_ratio: number | null
  remaining_usd: number | null
  status: BudgetLimitStatus
  projected_eod_usd: number | null
}

export interface BudgetWeekSummary {
  start: string
  end: string
  equivalent_api_usd: number
  actual_billing_usd: number
  cache_savings_usd: number
  priced_tokens: number
  unpriced_tokens: number
  budget_usd: number | null
  utilized_usd: number
  utilization_ratio: number | null
  remaining_usd: number | null
  status: BudgetLimitStatus
}

export interface BudgetMonthSummary {
  start: string
  end: string
  days_elapsed: number
  days_in_month: number
  equivalent_api_usd: number
  actual_billing_usd: number
  subscription_fees_usd: number
  api_only_usd: number
  cache_savings_usd: number
  priced_tokens: number
  unpriced_tokens: number
  coverage_ratio: number | null
  budget_usd: number | null
  utilized_usd: number
  utilization_ratio: number | null
  remaining_usd: number | null
  status: BudgetLimitStatus
  daily_avg_usd: number
  projected_eom_usd: number | null
  days_until_exhausted: number | null
}

export interface BudgetAgentSummary {
  billing_mode: AgentBillingMode
  monthly_fee_usd: number
  daily_cap_usd: number | null
  monthly_cap_usd: number | null
  today_api_usd: number
  month_api_usd: number
  today_actual_usd: number
  month_actual_usd: number
  month_cache_savings_usd: number
  today_tokens: number
  month_tokens: number
  subscription_roi: number | null
  daily_status: BudgetLimitStatus
  monthly_status: BudgetLimitStatus
}

export interface PricingRate {
  input_per_1m: number
  cached_input_per_1m: number
  cache_write_per_1m: number
  output_per_1m: number
  long_context_threshold?: number | null
  long_context_input_per_1m?: number | null
  long_context_output_per_1m?: number | null
  effective_from?: string | null
  source?: string | null
  source_url?: string | null
  canonical_id?: string | null
  tier?: string | null
  locked?: boolean
}

export interface BudgetTodayModelRow {
  agent: Agent
  model: string
  requests: number
  total_tokens: number
  fresh_input_tokens: number
  cached_input_tokens: number
  cache_creation_tokens: number
  output_tokens: number
  priced: boolean
  estimated_spend_usd: number | null
  cache_savings_usd: number | null
  long_context_requests: number
  rate: PricingRate | null
}

export interface BudgetDailySeriesItem {
  date: string
  equivalent_api_usd: number
  actual_billing_usd: number
  cache_savings_usd: number
  total_tokens: number
  top_model: string | null
  top_agent: string | null
}

export interface BudgetAlert {
  level: BudgetAlertLevel
  scope: string
  title: string
  detail: string
}

export interface BudgetStatus {
  day: string
  tz: string
  fx_usd_to_cny: number
  pricing_synced_at: string | null
  config: BudgetConfig
  today: BudgetTodaySummary
  week: BudgetWeekSummary
  month: BudgetMonthSummary
  by_agent: Record<string, BudgetAgentSummary>
  today_models: BudgetTodayModelRow[]
  daily_series: BudgetDailySeriesItem[]
  alerts: BudgetAlert[]
}

export interface PricingModelEntry extends PricingRate {
  model: string
  synced_at?: string | null
  matched_via?: string | null
  in_db?: boolean
}

export interface PricingHistorySnapshot {
  effective_from: string
  synced_at?: string | null
  source?: string | null
  models: Record<string, PricingRate>
}

export interface PricingCatalog {
  schema_version: number
  currency: string
  fx_usd_to_cny: number
  fx_synced_at?: string | null
  synced_at: string | null
  sources: string[]
  note: string
  models: PricingModelEntry[]
  prefixes: Record<string, unknown>[]
  unpriced_db_models: string[]
  history: PricingHistorySnapshot[]
}

export interface PricingSyncUpdatedItem {
  model?: string
  old?: Partial<PricingRate>
  new?: Partial<PricingRate>
  source?: string | null
  [key: string]: unknown
}

export interface PricingSyncResult {
  status: 'ok' | 'partial' | 'error' | string
  synced_at: string | null
  effective_from: string | null
  sources_used: string[]
  source_errors: Record<string, string>
  fx_usd_to_cny: number
  fx_synced_at?: string | null
  added: string[]
  updated: PricingSyncUpdatedItem[]
  unchanged_count: number
  locked_skipped: string[]
  unmatched: string[]
  total_priced_models: number
}

export interface ManualRatePayload {
  input_per_1m: number
  cached_input_per_1m: number
  cache_write_per_1m: number
  output_per_1m: number
  long_context_threshold?: number | null
  long_context_input_per_1m?: number | null
  long_context_output_per_1m?: number | null
  tier?: string
  locked: boolean
  effective_from?: string
}

export interface CostComponentBreakdown {
  fresh_input: number
  cached_input: number
  cache_write: number
  output: number
  long_context_premium: number
}

export interface CostStructureItem {
  key: keyof CostComponentBreakdown
  label: string
  usd: number
  share_pct: number
}

export interface CostAnalyticsKindRow {
  spend_usd: number
  savings_usd: number
  share_pct: number
  tokens: number
  requests: number
  sessions: number
  blended_per_1m_usd: number | null
  cache_hit_rate: number | null
  top_model: string | null
}

export interface CostAnalyticsAgentRow {
  agent: string
  billing_mode: AgentBillingMode
  monthly_fee_usd: number
  subscription_prorated_usd: number
  api_equivalent_usd: number
  actual_cost_usd: number
  cache_savings_usd: number
  without_cache_usd: number
  total_tokens: number
  priced_tokens: number
  unpriced_tokens: number
  requests: number
  blended_per_1m_usd: number | null
  long_context_requests: number
  long_context_premium_usd: number
  roi_multiple: number | null
  net_savings_usd: number | null
  recommendation: 'subscription_worth' | 'api_cheaper' | 'api_mode' | 'no_fee_configured'
  prev_api_equivalent_usd: number
  delta_pct: number | null
}

export interface CostAnalyticsSeriesPoint {
  period: string
  api_usd: number
  actual_usd: number
  without_cache_usd: number
  cache_savings_usd: number
  total_tokens: number
  requests: number
  by_component: CostComponentBreakdown
  by_agent: Record<string, number>
  by_model: Record<string, number>
}

export interface CostAnalyticsModelRow {
  agent: string
  model: string
  requests: number
  total_tokens: number
  input_tokens: number
  fresh_input_tokens: number
  cached_input_tokens: number
  cache_creation_tokens: number
  output_tokens: number
  priced: boolean
  spend_usd: number | null
  share_pct: number
  without_cache_usd: number | null
  savings_usd: number | null
  blended_per_1m_usd: number | null
  cost_per_request_usd: number | null
  cache_hit_rate: number | null
  long_context_requests: number
  long_context_premium_usd: number
  components: CostComponentBreakdown
  rate: PricingRate | null
}

export interface CostAnalyticsSessionRow {
  agent: string
  native_id: string
  device_id: string
  title: string
  session_kind: string
  primary_model: string
  requests: number
  total_tokens: number
  input_tokens: number
  cached_input_tokens: number
  cache_hit_rate: number | null
  spend_usd: number
  share_pct: number
  savings_usd: number
  long_context_requests: number
  long_context_premium_usd: number
  last_request: string
}

export interface CostAnalyticsInsight {
  id: string
  severity: 'warn' | 'info'
  title: string
  impact_usd: number | null
  summary: string
}

export interface CostAnalytics {
  range: {
    start: string
    end: string
    days: number
    prev_start: string
    prev_end: string
    granularity: 'day' | 'week' | 'month'
    tz: string
    agent: string | null
    model: string | null
    device_id: string | null
  }
  accounting_mode: BudgetAccountingMode
  currency_display: BudgetCurrency
  fx: {
    usd_to_cny: number
    updated_at: string | null
    source: string | null
  }
  summary: {
    api_spend_usd: number
    actual_spend_usd: number
    display_spend_usd: number
    subscription_prorated_usd: number
    api_only_spend_usd: number
    daily_avg_api_usd: number
    daily_avg_actual_usd: number
    daily_avg_display_usd: number
    without_cache_usd: number
    cache_savings_usd: number
    cache_savings_rate: number | null
    cache_hit_rate: number | null
    blended_per_1m_usd: number | null
    cost_per_request_usd: number | null
    cost_per_session_usd: number | null
    total_tokens: number
    priced_tokens: number
    unpriced_tokens: number
    coverage_rate: number | null
    unpriced_models: string[]
    requests: number
    sessions: number
    long_context_requests: number
    long_context_premium_usd: number
    top10_session_share_pct: number
  }
  comparison: {
    prev_api_spend_usd: number
    prev_actual_spend_usd: number
    prev_display_spend_usd: number
    prev_cache_savings_usd: number
    prev_total_tokens: number
    prev_priced_tokens: number
    prev_requests: number
    prev_sessions: number
    prev_blended_per_1m_usd: number | null
    prev_cache_hit_rate: number | null
    api_delta_usd: number
    api_delta_pct: number | null
    actual_delta_usd: number
    actual_delta_pct: number | null
    display_delta_usd: number
    display_delta_pct: number | null
    savings_delta_pct: number | null
    tokens_delta_pct: number | null
    blended_delta_pct: number | null
    cache_hit_rate_pp: number | null
    volume_effect_usd: number
    rate_mix_effect_usd: number
  }
  cost_structure: {
    total_usd: number
    items: CostStructureItem[]
  }
  kind_breakdown: Record<'interactive' | 'internal' | 'unknown', CostAnalyticsKindRow>
  agents: Record<string, CostAnalyticsAgentRow>
  top_model_names: string[]
  series: CostAnalyticsSeriesPoint[]
  models: CostAnalyticsModelRow[]
  top_sessions: CostAnalyticsSessionRow[]
  insights: CostAnalyticsInsight[]
}

/* ── UX Redesign: Pulse, Outline, Global Cmd+K Search & Nexus Retrospection ── */
export interface PulseComparison {
  prev_start: string
  prev_end: string
  days: number
  tokens_pct: number | null
  requests_pct: number | null
  spend_pct: number | null
  cache_hit_pp: number | null
  wall_ms_pct: number | null
  agent_ms_pct: number | null
  interactive_sessions_pct: number | null
}

export interface NexusAwbSessionLink {
  device_id: string
  agent: 'nexus' | Agent
  native_id: string
  title?: string
  total_tokens?: number | null
  day?: string | null
}

export interface NexusDeliverableItem {
  filename: string
  path: string
  size_bytes: number | null
  exists: boolean
}

export interface NexusTaskRunItem {
  run_id: string
  task_id: string
  task_title: string
  task_status: string
  task_role: string
  parent_task_id: string | null
  parent_task_title: string | null
  project_id: string
  project_title: string
  harness_id: string
  status: string
  retry_count: number
  duration_ms: number
  tokens: {
    fresh_input_tokens: number
    cached_input_tokens: number
    cache_creation_tokens: number
    output_tokens: number
    total_tokens: number
  }
  output_summary: string
  error: string
  deliverables: NexusDeliverableItem[]
  folder_path: string
  started_ms: number
  started_at: string | null
  finished_at: string | null
  awb_session: NexusAwbSessionLink | null
}

export interface NexusProjectTaskItem {
  task_id: string
  parent_task_id: string | null
  title: string
  status: string
  task_role: string
  stage_label: string
  harness_id: string
  priority: string
  summary: string
  result_summary: string
  folder_path: string
  updated_at: string | null
  last_activity_ms: number
  total_tokens: number
  total_duration_ms: number
  deliverables: NexusDeliverableItem[]
  runs: NexusTaskRunItem[]
}

export interface NexusProjectGroup {
  project_id: string
  project_title: string
  project_summary: string
  project_status: string
  folder_path: string
  total_runs: number
  succeeded_runs: number
  failed_runs: number
  total_tokens: number
  total_duration_ms: number
  deliverables_count: number
  last_activity_ms: number
  last_activity_at?: string | null
  tasks: NexusProjectTaskItem[]
}

export interface NexusTriageAction {
  action: string
  action_label: string
  target_id: string
  target_title: string
  summary: string
  seq?: number | null
}

export interface NexusTriageSkip {
  target: string
  seq?: number | null
  reason: string
}

export interface NexusTriageAuditItem {
  id: string
  trigger_mode: string
  trigger_label: string
  patrol_cadence: string | null
  from_seq: number | null
  to_seq: number | null
  brain_model: string
  duration_ms: number
  status: 'ok' | 'error' | string
  error_text: string
  tokens: {
    fresh_input_tokens: number
    cached_input_tokens: number
    cache_creation_tokens: number
    output_tokens: number
    total_tokens: number
  }
  actions_taken: NexusTriageAction[]
  actions_count: number
  skipped_items: NexusTriageSkip[]
  skipped_count: number
  created_ms: number
  created_at: string | null
  awb_session: NexusAwbSessionLink | null
}

export interface NexusWatchItem {
  id: string
  project_id: string | null
  project_title: string | null
  task_id: string | null
  task_title: string | null
  watch_type: string
  hint: string
  status: string
  triggered_seq: number | null
  updated_ms: number
  updated_at: string | null
}

export interface NexusSourceGapItem {
  id: string
  connector_id: string
  gap_type: string
  reason: string
  start_at: string | null
  end_at: string | null
  created_ms: number
}

export interface NexusTimelineItem {
  kind: 'task_run' | 'brain_audit' | 'source_gap'
  id: string
  ts_ms: number
  occurred_at: string | null
  status: string
  silent?: boolean
  trigger_mode?: string
  badge: string
  title: string
  subtitle: string
  summary: string
  duration_ms: number
  total_tokens: number
  deliverables_count?: number
  actions_count?: number
  skipped_count?: number
  awb_session?: NexusAwbSessionLink | null
  ref_id: string
}

export interface NexusRetrospectSummary {
  task_runs_total: number
  task_runs_succeeded: number
  task_runs_failed: number
  task_runs_cancelled: number
  task_duration_ms: number
  task_tokens: number
  deliverables_count: number
  brain_runs_total: number
  brain_runs_ok: number
  brain_runs_error: number
  brain_with_actions: number
  brain_actions_count: number
  brain_skipped_count: number
  brain_duration_ms: number
  brain_tokens: number
  active_projects_count: number
  watches_active: number
  watches_triggered_in_range: number
  source_gaps_in_range: number
  dlq_count: number
  by_trigger_mode: Record<
    string,
    {
      label: string
      count: number
      with_actions: number
      errors: number
      tokens: number
      duration_ms: number
    }
  >
  by_harness: Record<string, number>
}

export interface NexusRetrospectData {
  available: boolean
  nexus_url: string
  error?: string
  range: { start: string; end: string; tz: string }
  summary: NexusRetrospectSummary
  task_runs: NexusTaskRunItem[]
  project_groups: NexusProjectGroup[]
  triage_audits: NexusTriageAuditItem[]
  watches: NexusWatchItem[]
  source_gaps: NexusSourceGapItem[]
  timeline: NexusTimelineItem[]
}

export interface OverviewPulse {
  comparison: PulseComparison | null
  recent_sessions: DaySession[]
  nexus: {
    available: boolean
    nexus_url: string
    summary: Partial<NexusRetrospectSummary>
    recent_items: NexusTimelineItem[]
  }
}

export interface ConversationTurnMeta {
  turn_number: number
  message_id: string
  view_index: number
  occurred_at: string
  preview: string
  intermediate_steps: number
  assistant_messages: number
  duration_ms: number
  files_touched: string[]
  files_count: number
  turn_tokens: number | null
  api_calls: number
  models: string[]
}

export interface ConversationOutline {
  total_messages_full: number
  total_messages_view: number
  turn_count: number
  turns: ConversationTurnMeta[]
  parent_session: {
    device_id: string
    agent: Agent
    native_id: string
    title: string
    day?: string | null
  } | null
  subagents: SubagentChild[]
}

export interface GlobalSearchSessionHit {
  device_id: string
  device_name?: string | null
  agent: Agent
  native_id: string
  title: string
  session_kind: string
  session_source?: string | null
  last_at: string
  day?: string | null
  match_type: string
  excerpt: string
  session_total_tokens?: number | null
  session_tokens_partial?: boolean
}

export interface GlobalSearchNexusHit {
  kind: 'nexus_task' | 'nexus_audit'
  id: string
  title: string
  subtitle: string
  excerpt: string
  occurred_at: string | null
  day?: string | null
  awb_session?: NexusAwbSessionLink | null
}

export interface GlobalSearchFileHit {
  device_id: string
  agent: Agent
  native_id: string
  session_title: string
  path: string
  filename: string
  relation: string
  occurred_at: string | null
  day?: string | null
}

export interface GlobalSearchResult {
  query: string
  sessions: GlobalSearchSessionHit[]
  nexus: GlobalSearchNexusHit[]
  files: GlobalSearchFileHit[]
  models: string[]
}
