/**
 * Bounded LRU in-memory Stale-While-Revalidate (SWR) response cache.
 * Keeps UI workspace/preset/session switches at 0 ms while allowing
 * quiet background revalidation whenever tick or projection revision changes.
 */

export interface CacheEntry<T> {
  data: T
  storedAt: number
  version: string
}

export class SwrLruCache {
  private readonly maxEntries: number
  private readonly store = new Map<string, CacheEntry<unknown>>()

  constructor(maxEntries = 64) {
    this.maxEntries = Math.max(8, maxEntries)
  }

  get<T>(key: string): CacheEntry<T> | undefined {
    const entry = this.store.get(key)
    if (!entry) return undefined
    // Promote to most-recently-used
    this.store.delete(key)
    this.store.set(key, entry)
    return entry as CacheEntry<T>
  }

  set<T>(key: string, data: T, version = ''): CacheEntry<T> {
    if (this.store.has(key)) {
      this.store.delete(key)
    }
    const entry: CacheEntry<T> = {
      data,
      storedAt: Date.now(),
      version,
    }
    this.store.set(key, entry)
    while (this.store.size > this.maxEntries) {
      const oldestKey = this.store.keys().next().value
      if (oldestKey === undefined) break
      this.store.delete(oldestKey)
    }
    return entry
  }

  isFresh<T>(
    entry: CacheEntry<T> | undefined,
    expectedVersion: string,
    maxAgeMs = 30_000,
  ): boolean {
    if (!entry) return false
    if (entry.storedAt <= 0) return false
    if (entry.version !== expectedVersion) return false
    return Date.now() - entry.storedAt < maxAgeMs
  }

  /**
   * Mark every cached entry stale without erasing its data,
   * so revisiting any preset/session still renders immediately from stale data
   * while triggering a quiet background refresh.
   */
  markAllStale(): void {
    for (const entry of this.store.values()) {
      entry.storedAt = 0
    }
  }

  delete(key: string): void {
    this.store.delete(key)
  }

  clear(): void {
    this.store.clear()
  }

  get size(): number {
    return this.store.size
  }
}

export const swrCache = new SwrLruCache(64)
