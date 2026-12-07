import {
  avgTokensPerCall,
  fmt,
  fmtCacheRate,
  fmtPercent,
  fmtUsd,
  formatDateTime,
  formatDuration,
  friendlyDeviceName,
  requestCountLabel,
} from './api'
import {
  getAgentMeta,
  orderedAgents,
  precisionLabel,
  type Conversation,
  type DaySession,
  type ModelReportData,
  type ReportModel,
  type SessionRequestsResponse,
  type Usage,
} from './types'

type CsvCell = string | number | null | undefined

function escapeCsvCell(value: CsvCell): string {
  if (value === null || value === undefined) return ''
  const str = String(value)
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

function triggerDownload(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function sanitizeFilename(raw: string): string {
  return raw
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64)
}

export function downloadCsv(
  filename: string,
  headers: string[],
  rows: CsvCell[][],
): void {
  const lines = [
    headers.map(escapeCsvCell).join(','),
    ...rows.map(row => row.map(escapeCsvCell).join(',')),
  ]
  const csvWithBom = `\uFEFF${lines.join('\r\n')}\r\n`
  triggerDownload(
    filename.endsWith('.csv') ? filename : `${filename}.csv`,
    csvWithBom,
    'text/csv;charset=utf-8;',
  )
}

export function downloadMarkdown(filename: string, content: string): void {
  triggerDownload(
    filename.endsWith('.md') ? filename : `${filename}.md`,
    content,
    'text/markdown;charset=utf-8;',
  )
}

export async function copyMarkdown(content: string): Promise<boolean> {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(content)
      return true
    }
  } catch {
    // Fallback below
  }
  try {
    const textarea = document.createElement('textarea')
    textarea.value = content
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.left = '-9999px'
    document.body.appendChild(textarea)
    textarea.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(textarea)
    return ok
  } catch {
    return false
  }
}

function mdCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

export function buildOverviewCsv(
  usage: Usage,
  start: string,
  end: string,
): { headers: string[]; rows: CsvCell[][] } {
  const headers = [
    '类别',
    '维度',
    '总处理 Token',
    '新输入',
    '缓存读取',
    '缓存写入',
    '输出',
    '缓存命中率',
    '已知调用',
    '备注',
  ]
  const rows: CsvCell[][] = []
  const s = usage.summary
  rows.push([
    '全局汇总',
    `${start} — ${end}`,
    s.total_tokens,
    s.fresh_input_tokens,
    s.cached_input_tokens,
    s.cache_creation_tokens,
    s.output_tokens,
    s.cache_hit_rate != null ? `${(s.cache_hit_rate * 100).toFixed(1)}%` : '未知',
    requestCountLabel(s),
    usage.cost?.estimated_spend_usd != null
      ? `参考估算 ${fmtUsd(usage.cost.estimated_spend_usd)} / 缓存节省 ${fmtUsd(usage.cost.cache_savings_usd, '—')}`
      : '',
  ])

  if (usage.kind_breakdown) {
    const kinds: [string, keyof typeof usage.kind_breakdown][] = [
      ['人工交互 (interactive)', 'interactive'],
      ['后台子任务 (internal)', 'internal'],
      ['来源未明 (unknown)', 'unknown'],
    ]
    for (const [label, key] of kinds) {
      const k = usage.kind_breakdown[key]
      if (!k) continue
      const hr = k.input_tokens > 0 ? `${((k.cached_input_tokens / k.input_tokens) * 100).toFixed(1)}%` : '—'
      rows.push([
        '归属拆解',
        label,
        k.total_tokens,
        k.fresh_input_tokens,
        k.cached_input_tokens,
        k.cache_creation_tokens,
        k.output_tokens,
        hr,
        requestCountLabel(k),
        k.session_count != null ? `${k.session_count} 会话` : '',
      ])
    }
  }

  const agents = orderedAgents(Object.keys(usage.sources || {}))
  for (const id of agents) {
    const src = usage.sources[id]
    if (!src) continue
    const hr =
      src.input_tokens > 0
        ? `${((src.cached_input_tokens / src.input_tokens) * 100).toFixed(1)}%`
        : '—'
    const agentCost = usage.cost?.by_agent?.[id]
    rows.push([
      '平台对比',
      getAgentMeta(id).label,
      src.total_tokens,
      src.fresh_input_tokens,
      src.cached_input_tokens,
      src.cache_creation_tokens,
      src.output_tokens,
      hr,
      requestCountLabel(src),
      agentCost?.estimated_spend_usd != null
        ? `${precisionLabel(src.precision)} · 估算 ${fmtUsd(agentCost.estimated_spend_usd)}`
        : precisionLabel(src.precision),
    ])
  }

  for (const t of usage.trend || []) {
    const hr =
      t.input_tokens > 0
        ? `${((t.cached_input_tokens / t.input_tokens) * 100).toFixed(1)}%`
        : '—'
    rows.push([
      '时间趋势',
      t.period,
      t.total_tokens,
      t.fresh_input_tokens,
      t.cached_input_tokens,
      t.cache_creation_tokens,
      t.output_tokens,
      hr,
      requestCountLabel(t),
      '',
    ])
  }

  return { headers, rows }
}

export function buildOverviewMarkdown(
  usage: Usage,
  start: string,
  end: string,
  agentFilter: string,
): string {
  const s = usage.summary
  const lines: string[] = [
    `# Agent Workbench 用量分析报告`,
    ``,
    `- **统计区间**：${start} 至 ${end}（Asia/Hong_Kong）`,
    `- **平台筛选**：${agentFilter ? getAgentMeta(agentFilter).label : '全部平台'}`,
    `- **导出时间**：${formatDateTime(new Date().toISOString())}`,
    ``,
    `## 1. 核心指标汇总`,
    ``,
    `| 指标 | 数值 |`,
    `| --- | ---: |`,
    `| 总处理 Token | ${fmt(s.total_tokens)} |`,
    `| 新输入 Token | ${fmt(s.fresh_input_tokens)} |`,
    `| 缓存读取 Token | ${fmt(s.cached_input_tokens)} |`,
    `| 缓存写入 Token | ${fmt(s.cache_creation_tokens)} |`,
    `| 输出 Token | ${fmt(s.output_tokens)} |`,
    `| 缓存命中率 | ${fmtCacheRate(s.cache_hit_rate)} |`,
    `| 已知 API 调用 | ${requestCountLabel(s)} |`,
    `| 单次均耗 Token | ${avgTokensPerCall(s.total_tokens, s.requests, s.request_count_unknown_rows || 0)} |`,
    `| 有记录会话数 | ${fmt(usage.session_count)} |`,
  ]

  if (usage.cost) {
    const c = usage.cost
    lines.push(
      ``,
      `## 2. 等价算力估算与缓存节省（参考估算）`,
      ``,
      `- **估算 API 价值**：${fmtUsd(c.estimated_spend_usd)}`,
      `- **Prompt Cache 节省**：${fmtUsd(c.cache_savings_usd, '—')}`,
      `- **无缓存原价**：${fmtUsd(c.without_cache_usd, '—')}`,
      `- **定价覆盖率**：${c.coverage_ratio != null ? fmtPercent(c.coverage_ratio) : '—'}（已定价 ${fmt(c.priced_tokens)} / 未定价 ${fmt(c.unpriced_tokens)} Token）`,
    )
    if (c.unpriced_models.length > 0) {
      lines.push(`- **未登记单价模型（${c.unpriced_models.length} 个，不计入估算）**：${c.unpriced_models.join(', ')}`)
    }
  }

  if (usage.kind_breakdown) {
    const kb = usage.kind_breakdown
    const kbTotal =
      (kb.interactive?.total_tokens || 0) +
      (kb.internal?.total_tokens || 0) +
      (kb.unknown?.total_tokens || 0)
    lines.push(
      ``,
      `## 3. 人工对话 vs 后台子任务归属拆解`,
      ``,
      `| 归属类别 | 处理 Token | 占比 | 会话数 | 缓存命中率 |`,
      `| --- | ---: | ---: | ---: | ---: |`,
    )
    const entries: [string, keyof typeof kb][] = [
      ['人工交互 (interactive)', 'interactive'],
      ['后台子任务 (internal)', 'internal'],
      ['来源未明 (unknown)', 'unknown'],
    ]
    for (const [label, key] of entries) {
      const row = kb[key]
      if (!row) continue
      const share = kbTotal > 0 ? fmtPercent(row.total_tokens / kbTotal) : '0.0%'
      const hr = row.input_tokens > 0 ? fmtPercent(row.cached_input_tokens / row.input_tokens) : '—'
      lines.push(
        `| ${label} | ${fmt(row.total_tokens)} | ${share} | ${row.session_count != null ? fmt(row.session_count) : '—'} | ${hr} |`,
      )
    }
  }

  const agents = orderedAgents(Object.keys(usage.sources || {}))
  if (agents.length > 0) {
    const platSum = agents.reduce((acc, id) => acc + (usage.sources[id]?.total_tokens || 0), 0)
    lines.push(
      ``,
      `## 4. 平台来源对比`,
      ``,
      `| 平台 | 口径精度 | 处理 Token | 占比 | 已知调用 | 缓存命中率 |`,
      `| --- | --- | ---: | ---: | ---: | ---: |`,
    )
    for (const id of agents) {
      const src = usage.sources[id]
      if (!src) continue
      const share = platSum > 0 ? fmtPercent(src.total_tokens / platSum) : '0.0%'
      const hr = src.input_tokens > 0 ? fmtPercent(src.cached_input_tokens / src.input_tokens) : '—'
      lines.push(
        `| ${getAgentMeta(id).label} | ${precisionLabel(src.precision)} | ${fmt(src.total_tokens)} | ${share} | ${requestCountLabel(src)} | ${hr} |`,
      )
    }
  }

  if (usage.trend?.length) {
    lines.push(
      ``,
      `## 5. 时间趋势（按${usage.trend_granularity === 'day' ? '日' : usage.trend_granularity === 'week' ? '周' : '月'}）`,
      ``,
      `| 周期 | 总处理 Token | 新输入 | 缓存读 | 缓存写 | 输出 | 已知调用 |`,
      `| --- | ---: | ---: | ---: | ---: | ---: | ---: |`,
    )
    for (const t of usage.trend) {
      lines.push(
        `| ${t.period} | ${fmt(t.total_tokens)} | ${fmt(t.fresh_input_tokens)} | ${fmt(t.cached_input_tokens)} | ${fmt(t.cache_creation_tokens)} | ${fmt(t.output_tokens)} | ${requestCountLabel(t)} |`,
      )
    }
  }

  if (usage.anomalies) {
    const an = usage.anomalies
    lines.push(
      ``,
      `## 6. 异常消耗诊断`,
      ``,
      `- **单次超长上下文（≥${fmt(an.summary.high_context_threshold)} 输入 Token）**：${fmt(an.summary.high_context_count)} 次`,
      `- **低缓存命中会话（≥${fmt(an.summary.low_cache_min_input)} 输入且命中 <${fmtPercent(an.summary.low_cache_threshold, 0)}）**：${fmt(an.summary.low_cache_session_count)} 个`,
    )
  }

  lines.push(``, `> 注：所有指标均源自已归档原生事实，缺失字段不补算，未定价模型不归零。`, ``)
  return lines.join('\n')
}

export function buildModelReportCsv(
  models: ReportModel[],
  totalTokens: number,
): { headers: string[]; rows: CsvCell[][] } {
  const headers = [
    '平台',
    '模型',
    '处理总量',
    '占比',
    '已知调用数',
    '单次均耗',
    '新输入',
    '缓存读取',
    '缓存写入',
    '缓存命中率',
    '输出',
    '输出/输入比',
    '估算花费 (USD)',
    '缓存节省 (USD)',
    '定价状态',
  ]
  const rows: CsvCell[][] = models.map(row => {
    const share = totalTokens > 0 ? `${((row.total_tokens / totalTokens) * 100).toFixed(1)}%` : '0.0%'
    const outIn = row.input_tokens > 0 ? `${((row.output_tokens / row.input_tokens) * 100).toFixed(1)}%` : '—'
    const priced = Boolean(row.cost?.priced)
    return [
      getAgentMeta(row.agent).label,
      row.model,
      row.total_tokens,
      share,
      requestCountLabel(row),
      avgTokensPerCall(row.total_tokens, row.requests, row.request_count_unknown_rows || 0),
      row.fresh_input_tokens,
      row.cached_input_tokens,
      row.cache_creation_tokens,
      fmtCacheRate(row.cache_hit_rate),
      row.output_tokens,
      outIn,
      priced && row.cost?.estimated_spend_usd != null ? row.cost.estimated_spend_usd.toFixed(4) : '未定价',
      priced && row.cost?.cache_savings_usd != null ? row.cost.cache_savings_usd.toFixed(4) : '—',
      priced ? row.cost?.tier || '已定价' : '未定价',
    ]
  })
  return { headers, rows }
}

export function buildModelReportMarkdown(
  report: ModelReportData,
  sortedModels: ReportModel[],
  totalTokens: number,
): string {
  const lines: string[] = [
    `# 模型分析明细报表`,
    ``,
    `- **活跃模型数**：${fmt(sortedModels.length)}`,
    `- **总处理 Token**：${fmt(totalTokens)}`,
    `- **导出时间**：${formatDateTime(new Date().toISOString())}`,
    ``,
    `| 平台 | 模型 | 处理总量 | 占比 | 调用数 | 单次均耗 | 缓存命中率 | 输出 | 估算花费 | 缓存节省 |`,
    `| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`,
  ]
  for (const row of sortedModels) {
    const share = totalTokens > 0 ? fmtPercent(row.total_tokens / totalTokens) : '0.0%'
    const priced = Boolean(row.cost?.priced)
    const spend = priced ? fmtUsd(row.cost?.estimated_spend_usd) : '未定价'
    const savings = priced ? fmtUsd(row.cost?.cache_savings_usd, '—') : '—'
    lines.push(
      `| ${getAgentMeta(row.agent).label} | \`${mdCell(row.model)}\` | ${fmt(row.total_tokens)} | ${share} | ${requestCountLabel(row)} | ${avgTokensPerCall(row.total_tokens, row.requests, row.request_count_unknown_rows || 0)} | ${fmtCacheRate(row.cache_hit_rate)} | ${fmt(row.output_tokens)} | ${spend} | ${savings} |`,
    )
  }
  lines.push(``, `> ${report.note} 未登记单价的模型显示“未定价”，不归零。`, ``)
  return lines.join('\n')
}

export function buildSessionRequestsCsv(
  session: DaySession,
  reqData: SessionRequestsResponse,
): { headers: string[]; rows: CsvCell[][] } {
  const headers = [
    '时间',
    '平台',
    '会话ID',
    '模型',
    '口径精度',
    '调用数',
    '新输入',
    '缓存读取',
    '缓存写入',
    '缓存命中率',
    '输出',
    '总计 Token',
  ]
  const rows: CsvCell[][] = reqData.items.map(item => {
    const hr =
      item.input_tokens > 0
        ? `${((item.cached_input_tokens / item.input_tokens) * 100).toFixed(1)}%`
        : '—'
    const calls =
      item.precision === 'counter_interval' ||
      (session.agent === 'hermes' && item.api_call_count == null)
        ? '未知'
        : requestCountLabel(item)
    return [
      formatDateTime(item.occurred_at),
      getAgentMeta(session.agent).label,
      session.native_id,
      item.model,
      precisionLabel(item.precision),
      calls,
      item.fresh_input_tokens,
      item.cached_input_tokens,
      item.cache_creation_tokens,
      hr,
      item.output_tokens,
      item.total_tokens,
    ]
  })
  return { headers, rows }
}

export function buildSessionConversationMarkdown(
  session: DaySession,
  conversation: Conversation,
): string {
  const lines: string[] = [
    `# ${session.title || session.native_id}`,
    ``,
    `- **平台**：${getAgentMeta(session.agent).label}`,
    `- **设备**：${friendlyDeviceName(session.device_name)}`,
    `- **会话 ID**：\`${session.native_id}\``,
    `- **活动区间**：${formatDateTime(session.first_at)} — ${formatDateTime(session.last_at)}`,
    `- **Agent 用时**：${formatDuration(session.agent_ms)}`,
    `- **整条会话 Token**：${
      session.session_total_tokens == null
        ? '暂无'
        : `${session.session_tokens_partial ? '≥ ' : ''}${fmt(session.session_total_tokens)}`
    }`,
    ``,
    `---`,
    ``,
  ]

  for (const item of conversation.items) {
    const roleLabel = item.role === 'user' ? '用户' : 'Agent'
    lines.push(`### ${roleLabel} · ${formatDateTime(item.occurred_at)}`, ``)
    if (item.body) {
      lines.push(item.body, ``)
    } else {
      lines.push(
        `_${item.omission_reason ? `正文未收录：${item.omission_reason}` : '（无文本正文）'}_`,
        ``,
      )
    }
  }
  return lines.join('\n')
}
