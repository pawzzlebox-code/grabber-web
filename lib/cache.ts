// Bounded LRU + TTL cache (fixes BUG-05 unbounded infoCache memory leak)
// and RFC 9110 byte-range parser (fixes BUG-16 resumable file downloads).

export class BoundedCache<V> {
  private readonly store = new Map<string, { value: V; expiresAt: number }>()
  private readonly maxEntries: number
  private readonly ttlMs: number

  constructor(maxEntries: number, ttlMs: number) {
    this.maxEntries = Math.max(1, maxEntries)
    this.ttlMs = Math.max(1, ttlMs)
  }

  get(key: string, now = Date.now()): V | undefined {
    const entry = this.store.get(key)
    if (!entry) return undefined
    if (entry.expiresAt <= now) {
      this.store.delete(key)
      return undefined
    }
    // Refresh recency (Map iterates in insertion order)
    this.store.delete(key)
    this.store.set(key, entry)
    return entry.value
  }

  set(key: string, value: V, now = Date.now()): void {
    if (this.store.has(key)) this.store.delete(key)
    this.store.set(key, { value, expiresAt: now + this.ttlMs })
    while (this.store.size > this.maxEntries) {
      const oldestKey = this.store.keys().next().value
      if (oldestKey === undefined) break
      this.store.delete(oldestKey)
    }
  }

  prune(now = Date.now()): number {
    let removed = 0
    for (const [k, entry] of this.store) {
      if (entry.expiresAt <= now) {
        this.store.delete(k)
        removed++
      }
    }
    return removed
  }

  get size(): number {
    return this.store.size
  }

  clear(): void {
    this.store.clear()
  }
}

export type ByteRangeResult =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'range'; start: number; end: number }

/**
 * Parse a single HTTP `Range: bytes=start-end` header against a file of `total` bytes.
 * Supports:
 *   - `bytes=0-1023`   (explicit bounds, clamped to total - 1)
 *   - `bytes=1024-`    (from offset to EOF)
 *   - `bytes=-500`     (last 500 bytes suffix range)
 * Rejects multi-range headers or unsatisfiable ranges.
 */
export function parseByteRange(header: string | null | undefined, total: number): ByteRangeResult {
  if (!header) return { kind: 'none' }
  const trimmed = header.trim()
  if (!trimmed) return { kind: 'none' }
  if (total <= 0) return { kind: 'invalid' }

  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed)
  if (!match) return { kind: 'invalid' }

  const [, rawStart, rawEnd] = match
  if (!rawStart && !rawEnd) return { kind: 'invalid' }

  let start: number
  let end: number

  if (!rawStart) {
    // Suffix range: bytes=-N (last N bytes)
    const suffixLen = parseInt(rawEnd, 10)
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return { kind: 'invalid' }
    start = Math.max(0, total - suffixLen)
    end = total - 1
  } else {
    start = parseInt(rawStart, 10)
    end = rawEnd ? Math.min(parseInt(rawEnd, 10), total - 1) : total - 1
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
      return { kind: 'invalid' }
    }
  }

  return { kind: 'range', start, end }
}
