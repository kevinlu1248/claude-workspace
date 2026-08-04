/**
 * Persistent cache of AI-generated conversation summaries (title + description).
 *
 * Generating a summary costs a model round-trip, so we do it once per
 * conversation and remember the result across app restarts in a small JSON file
 * under userData. An entry is keyed by sessionId.
 *
 * Freshness is NOT gated on the conversation's mtime. mtime advances for reasons
 * unrelated to the summary needing an update — trailing SDK writes after the
 * last turn, the lazy generator snapshotting mtime before its model call
 * finishes, resuming/reading a session — so an exact-mtime check made the
 * new-message screen regenerate cards on nearly every visit. Instead, once a
 * summary exists we keep serving it, and the live-session path
 * (SessionManager.summarizeSession, run on every task completion) overwrites the
 * entry when a conversation actually changes. The stored `lastModified` is
 * retained as metadata for debugging / future smarter invalidation.
 */
import { app } from 'electron'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export interface CachedSummary {
  title: string
  description: string
  /** lastModified of the conversation when this summary was generated. */
  lastModified: number
}

type CacheShape = Record<string, CachedSummary>

export class SummaryCache {
  private cache: CacheShape | null = null
  private writeTimer: ReturnType<typeof setTimeout> | null = null
  private readonly file = join(app.getPath('userData'), 'session-summaries.json')

  private async load(): Promise<CacheShape> {
    if (this.cache) return this.cache
    try {
      const raw = await readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw)
      this.cache = parsed && typeof parsed === 'object' ? (parsed as CacheShape) : {}
    } catch {
      // Missing or corrupt file — start fresh.
      this.cache = {}
    }
    return this.cache
  }

  /** Return the cached summary if one exists (not gated on mtime — see file header). */
  async get(sessionId: string): Promise<CachedSummary | null> {
    const cache = await this.load()
    return cache[sessionId] ?? null
  }

  async set(sessionId: string, value: CachedSummary): Promise<void> {
    const cache = await this.load()
    cache[sessionId] = value
    this.scheduleWrite()
  }

  /** Debounced write — background generation finishes in bursts. */
  private scheduleWrite(): void {
    if (this.writeTimer) return
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null
      void this.flush()
    }, 500)
  }

  private async flush(): Promise<void> {
    if (!this.cache) return
    try {
      await mkdir(dirname(this.file), { recursive: true })
      await writeFile(this.file, JSON.stringify(this.cache), 'utf8')
    } catch {
      // A failed cache write only costs a future regeneration — never fatal.
    }
  }
}
