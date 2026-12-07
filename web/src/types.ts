export type KnownAgent = 'codex' | 'claude' | 'hermes' | 'antigravity'
export type Agent = KnownAgent | (string & {})

export type DashboardTab = 'overview' | 'models' | 'sessions'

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

export const AGENT_ORDER: readonly string[] = ['hermes', 'codex', 'antigravity', 'claude']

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
}

export interface ModelCost {
  estimated_spend_usd: number | null
  cache_savings_usd: number | null
  priced: boolean
  tier?: string | null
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
  checked_at: string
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
}
