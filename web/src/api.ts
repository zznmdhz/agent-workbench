import type { HeatView, Source, Totals } from './types'

export const RANGE_STORAGE_KEY = 'awb.dashboard.range.v2'
export const THEME_STORAGE_KEY = 'awb.theme.v1'
export const DEFAULT_TZ = 'Asia/Hong_Kong'

export type ThemeMode = 'light' | 'dark'

export function initialTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY)
    if (saved === 'dark' || saved === 'light') return saved
  } catch {
    // Storage unavailable
  }
  return 'light'
}

export function applyTheme(theme: ThemeMode): void {
  if (theme === 'dark') {
    document.documentElement.dataset.theme = 'dark'
  } else {
    delete document.documentElement.dataset.theme
  }
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme)
  } catch {
    // Storage optional
  }
}

const numFormatter = new Intl.NumberFormat('zh-CN')
const compactFormatter = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 1,
})

export function fmt(n: number | null | undefined): string {
  if (n === null || n === undefined || Number.isNaN(n)) return '—'
  return numFormatter.format(Math.round(n))
}

export function fmtCompact(n: number | null | undefined): string {
  if (n === null || n === undefined || Number.isNaN(n)) return '—'
  if (Math.abs(n) < 1000) return numFormatter.format(Math.round(n))
  return compactFormatter.format(n)
}

export function fmtPercent(ratio: number | null | undefined, digits = 1): string {
  if (ratio === null || ratio === undefined || Number.isNaN(ratio)) return '—'
  return `${(ratio * 100).toFixed(digits)}%`
}

export function fmtCacheRate(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || Number.isNaN(ratio)) return '未知'
  return `${(ratio * 100).toFixed(1)}%`
}

const usdFormatter = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
})

export function fmtUsd(
  amount: number | null | undefined,
  fallback = '未定价',
): string {
  if (amount === null || amount === undefined || Number.isNaN(amount)) return fallback
  if (amount === 0) return '$0.00'
  const sign = amount < 0 ? '-' : ''
  const abs = Math.abs(amount)
  if (abs < 0.01) return `${sign}$${abs.toFixed(4)}`
  return `${sign}$${usdFormatter.format(abs)}`
}

export function fmtMoney(
  usd: number | null | undefined,
  currency: 'USD' | 'CNY',
  fxRate: number,
  fallback = '未定价',
): string {
  if (usd === null || usd === undefined || Number.isNaN(usd)) return fallback
  const rate = fxRate > 0 && Number.isFinite(fxRate) ? fxRate : 7.25
  const val = currency === 'CNY' ? usd * rate : usd
  const sym = currency === 'CNY' ? '¥' : '$'
  if (val === 0) return `${sym}0.00`
  const sign = val < 0 ? '-' : ''
  const abs = Math.abs(val)
  if (abs < 0.01) return `${sign}${sym}${abs.toFixed(4)}`
  return `${sign}${sym}${usdFormatter.format(abs)}`
}

export function requestCountLabel(row: Pick<Totals, 'requests' | 'request_count_unknown_rows'>): string {
  if ((row.request_count_unknown_rows || 0) > 0) {
    return row.requests > 0 ? `≥ ${fmt(row.requests)}` : '未知'
  }
  return fmt(row.requests)
}

export function avgTokensPerCall(
  totalTokens: number,
  requests: number,
  unknownRows = 0,
): string {
  if (unknownRows > 0 || requests <= 0) return '—'
  return fmtCompact(totalTokens / requests)
}

export function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return '无法单独计算'
  if (n < 1024) return `${fmt(n)} B`
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`
  return `${(n / 1073741824).toFixed(2)} GB`
}

export function formatDuration(ms: number): string {
  if (!ms || ms <= 0) return '0 分钟'
  const minutes = Math.round(ms / 60000)
  if (minutes >= 60) {
    const h = Math.floor(minutes / 60)
    const m = minutes % 60
    return m > 0 ? `${h} 小时 ${m} 分钟` : `${h} 小时`
  }
  return minutes > 0 ? `${minutes} 分钟` : '<1 分钟'
}

export function formatDurationCompact(ms: number): string {
  if (!ms || ms <= 0) return '0m'
  const minutes = Math.round(ms / 60000)
  if (minutes >= 60) {
    const h = Math.floor(minutes / 60)
    const m = minutes % 60
    return m > 0 ? `${h}h ${m}m` : `${h}h`
  }
  return minutes > 0 ? `${minutes}m` : '<1m'
}

export function today(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: DEFAULT_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date())
}

export function currentHourHK(): number {
  return Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: DEFAULT_TZ,
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(new Date()),
  )
}

export function shiftDay(day: string, delta: number): string {
  const d = new Date(`${day}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + delta)
  return d.toISOString().slice(0, 10)
}

export function yearStart(): string {
  return `${today().slice(0, 4)}-01-01`
}

export function lastDayOfMonth(year: number, month: number): string {
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10)
}

export function periodBounds(view: Exclude<HeatView, 'custom'>, anchor: string): [string, string] {
  if (view === 'day') return [anchor, anchor]
  if (view === 'year') return [`${anchor.slice(0, 4)}-01-01`, `${anchor.slice(0, 4)}-12-31`]
  if (view === 'month') {
    return [
      `${anchor.slice(0, 7)}-01`,
      lastDayOfMonth(Number(anchor.slice(0, 4)), Number(anchor.slice(5, 7))),
    ]
  }
  const weekday = (new Date(`${anchor}T12:00:00Z`).getUTCDay() + 6) % 7
  const monday = shiftDay(anchor, -weekday)
  return [monday, shiftDay(monday, 6)]
}

export function movePeriod(view: Exclude<HeatView, 'custom'>, anchor: string, delta: number): string {
  if (view === 'day') return shiftDay(anchor, delta)
  if (view === 'week') return shiftDay(anchor, delta * 7)
  const d = new Date(`${anchor.slice(0, 7)}-01T12:00:00Z`)
  d.setUTCMonth(d.getUTCMonth() + (view === 'year' ? delta * 12 : delta))
  return d.toISOString().slice(0, 10)
}

export function periodLabel(view: HeatView, start: string, end: string): string {
  if (view === 'year') return `${start.slice(0, 4)} 年`
  if (view === 'month') return `${start.slice(0, 7)} 月`
  if (view === 'day') return `${start} · 24 小时`
  return `${start} — ${end}`
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return '无记录'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('sv-SE', {
    timeZone: DEFAULT_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

export function formatTimeShort(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('sv-SE', {
    timeZone: DEFAULT_TZ,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

export function formatRelative(value: string | null | undefined): string {
  if (!value) return '无记录'
  const ts = Date.parse(value)
  if (Number.isNaN(ts)) return ''
  const diffSec = Math.floor((Date.now() - ts) / 1000)
  if (diffSec < 60) return '刚刚'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr} 小时前`
  const diffDay = Math.floor(diffHr / 24)
  if (diffDay < 30) return `${diffDay} 天前`
  return `${Math.floor(diffDay / 30)} 个月前`
}

export function dayOf(value: string | null | undefined): string {
  if (!value) return '无记录'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '无记录'
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: DEFAULT_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date)
}

export function friendlyDeviceName(name?: string | null): string {
  if (!name) return '未知设备'
  if (name === 'EthandeMac-Mini.local') return 'Mac mini'
  if (name === 'EthandeMacBook-Air-320.local' || name === 'Air') return 'MacBook Air'
  return name
}

export function sourceStatusLabel(row: Source): string {
  if (row.status === 'source_missing') return '底库暂无记录'
  if (row.status === 'read_error') return '读取失败'
  if (row.deferred > 0) return `${fmt(row.deferred)} 项跨边界未计入`
  if (row.status === 'archived') return '已归档'
  return '已同步'
}

export function heatThresholds(values: number[]): number[] {
  const sorted = values.filter(v => v > 0).sort((a, b) => a - b)
  if (!sorted.length) return [0, 0, 0, 0]
  return [0.2, 0.4, 0.6, 0.8].map(
    p => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0,
  )
}

export function heatLevel(value: number, thresholds: number[]): number {
  if (value <= 0) return 0
  const rank = thresholds.findIndex(cutoff => value <= cutoff)
  return rank < 0 ? 5 : rank + 1
}

export function initialDashboardRange(): [string, string] {
  try {
    const saved = JSON.parse(localStorage.getItem(RANGE_STORAGE_KEY) || 'null')
    if (
      Array.isArray(saved) &&
      saved.length === 2 &&
      saved.every(v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) &&
      saved[0] <= saved[1]
    ) {
      return [saved[0], saved[1]]
    }
  } catch {
    // Fallback when storage is unavailable.
  }
  return [shiftDay(today(), -29), today()]
}

export function saveDashboardRange(start: string, end: string): void {
  try {
    localStorage.setItem(RANGE_STORAGE_KEY, JSON.stringify([start, end]))
  } catch {
    // Storage optional.
  }
}

const RETRY_DELAYS_MS = [350, 900] as const
const RETRYABLE_HTTP_STATUS = new Set([502, 503, 504])

export class HttpError extends Error {
  readonly status: number
  readonly body: string

  constructor(status: number, body: string) {
    super(`${status}: ${body.slice(0, 160)}`)
    this.name = 'HttpError'
    this.status = status
    this.body = body
  }
}

export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (err instanceof DOMException && err.name === 'AbortError') return true
  if (err && typeof err === 'object' && 'name' in err && (err as { name?: unknown }).name === 'AbortError') {
    return true
  }
  return false
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return new Promise(resolve => window.setTimeout(resolve, ms))
  }
  if (signal.aborted) {
    return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      window.clearTimeout(timer)
      reject(new DOMException('The operation was aborted.', 'AbortError'))
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export async function get<T>(
  path: string,
  signal?: AbortSignal,
  options?: { retries?: number },
): Promise<T> {
  const maxRetries = Math.max(0, Math.min(options?.retries ?? RETRY_DELAYS_MS.length, RETRY_DELAYS_MS.length))
  let lastError: unknown

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError')
    }
    try {
      const r = await fetch(path, { credentials: 'same-origin', signal })
      if (r.ok) {
        return (await r.json()) as T
      }
      const text = await r.text().catch(() => '')
      const httpErr = new HttpError(r.status, text)
      if (RETRYABLE_HTTP_STATUS.has(r.status) && attempt < maxRetries) {
        lastError = httpErr
        await sleepWithSignal(RETRY_DELAYS_MS[attempt], signal)
        continue
      }
      throw httpErr
    } catch (err) {
      if (isAbortError(err, signal)) {
        throw err
      }
      const isNetworkError = err instanceof TypeError
      if (isNetworkError && attempt < maxRetries) {
        lastError = err
        await sleepWithSignal(RETRY_DELAYS_MS[attempt], signal)
        continue
      }
      throw err
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

export async function post<T>(path: string, body?: object, csrf?: string): Promise<T> {
  const r = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(csrf ? { 'x-awb-csrf': csrf } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!r.ok) {
    const text = await r.text().catch(() => '')
    throw new Error(`${r.status}: ${text.slice(0, 160)}`)
  }
  return r.json() as Promise<T>
}

export async function put<T>(path: string, body?: object, csrf?: string): Promise<T> {
  const r = await fetch(path, {
    method: 'PUT',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(csrf ? { 'x-awb-csrf': csrf } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!r.ok) {
    const text = await r.text().catch(() => '')
    throw new Error(`${r.status}: ${text.slice(0, 160)}`)
  }
  return r.json() as Promise<T>
}

export async function del<T>(path: string, csrf?: string): Promise<T> {
  const r = await fetch(path, {
    method: 'DELETE',
    credentials: 'same-origin',
    headers: {
      ...(csrf ? { 'x-awb-csrf': csrf } : {}),
    },
  })
  if (!r.ok) {
    const text = await r.text().catch(() => '')
    throw new Error(`${r.status}: ${text.slice(0, 160)}`)
  }
  return r.json() as Promise<T>
}
