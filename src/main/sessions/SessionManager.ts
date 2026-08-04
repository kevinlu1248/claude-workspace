/**
 * SessionManager — owns the per-session backend adapters and routes their
 * events to the renderer (keyed by a stable localId). Also serves session
 * listing and JSONL history reconstruction via the SDK's session APIs.
 *
 * Phase 1: each session runs in the repo's working directory. Phase 2 will give
 * each session its own git worktree here without changing the adapter or UI.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, resolve, sep } from 'node:path'
import type {
  AnswerPermissionArgs,
  AnswerQuestionArgs,
  GitDiffMode,
  GitDiffResult,
  ImportableSession,
  SendArgs,
  SessionCard,
  SessionCardUpdate,
  SessionEventEnvelope,
  SessionStatus,
  SessionSummary,
  StartSessionArgs,
  BackendProvider
} from '../../shared/ipc'
import { computeGitDiff } from './gitDiff'
import { historyToItems, type PersistedMessage, type TranscriptItem } from '../../shared/schema'
import { AgentSdkAdapter } from '../backend/AgentSdkAdapter'
import type { BackendAdapter } from '../backend/BackendAdapter'
import { CodexCliAdapter } from '../backend/CodexCliAdapter'
import { listCodexSessions, loadCodexHistory } from '../backend/codexHistory'
import { generateSummary } from '../backend/generateSummary'
import { generateTitle } from '../backend/generateTitle'
import { loadSdk } from '../backend/sdk'
import { SummaryCache } from './summaryCache'

/** How many recent conversations the new-message screen shows as cards. */
const MAX_CARDS = 6

/** Collapse a raw summary/prompt into a single-line snippet title fallback. */
function snippet(s: SessionSummary, max = 60): string {
  const text = (s.firstPrompt || s.summary || s.sessionId).replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * Whether a persisted `user`-type message is genuine user prose (renders as a
 * user bubble) rather than a synthetic tool-result message. Mirrors the
 * user-bubble criterion in historyToItems(): a non-empty string content, or a
 * content array carrying at least one text/image/thinking block (tool_result-
 * only messages don't count). Keeps rewind's user-ordinal aligned with the
 * transcript the renderer shows.
 */
function isUserProse(m: PersistedMessage): boolean {
  const content = (m.message as { content?: unknown } | null)?.content
  if (typeof content === 'string') return content.trim().length > 0
  if (!Array.isArray(content)) return false
  return content.some((b) => {
    const type = (b as { type?: string })?.type
    return type === 'text' || type === 'image' || type === 'thinking'
  })
}

/**
 * Temp-dir roots to hide from the cross-project import list. Tesseract's
 * throwaway title/summary generations run with `cwd: os.tmpdir()` (see
 * generateTitle.ts / generateSummary.ts), so they persist as sessions under the
 * temp dir and would otherwise pollute the importable list. We match against
 * both the raw tmpdir and its realpath (on macOS tmpdir() is `/var/folders/…`
 * while the SDK records the resolved `/private/var/folders/…`).
 */
const TMP_ROOTS: string[] = (() => {
  const raw = tmpdir()
  const roots = new Set([raw])
  try {
    roots.add(realpathSync(raw))
  } catch {
    // realpath can fail on exotic setups — the raw path still catches most.
  }
  return [...roots]
})()

/** Whether a session's cwd is inside a temp-dir root (a throwaway session). */
function isUnderTmp(cwd: string): boolean {
  return TMP_ROOTS.some((root) => cwd === root || cwd.startsWith(root + sep))
}

/**
 * Session-tag marker stamped onto every thread Tesseract itself creates (via the
 * SDK's `tagSession`, which appends a tag entry to the session's JSONL). The
 * import picker ("Import from Claude Code") lists only threads created OUTSIDE
 * Tesseract — i.e. by the `claude` CLI — so we hide any session carrying this
 * tag. Sessions created by older Tesseract builds predate the tag and can't be
 * marked retroactively, so they remain visible in the import list.
 */
const TESSERACT_TAG = 'tesseract'

interface SessionRecord {
  localId: string
  adapter: BackendAdapter
  provider: BackendProvider
  cwd: string
  sdkSessionId?: string
  /**
   * The last status emitted by this session's adapter. Tracked here (not just
   * in the renderer) so the main process can tell, on window close / quit,
   * whether any session is mid-turn and warrant an "are you sure?" prompt.
   */
  status?: SessionStatus
  /**
   * Files touched by this session's file-editing tool calls, keyed by absolute
   * path → the file's content the FIRST time it was touched this session (null
   * if it didn't exist yet). Powers the diff sidebar's "session" mode. Captured
   * synchronously in canUseTool, before the edit is applied (see recordToolUse).
   */
  touchedFiles: Map<string, string | null>
}

/** File-editing tools whose `file_path` we snapshot for the session diff. */
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

/**
 * Statuses where a session is mid-turn (actively working or blocked on the
 * user). Mirrors the renderer's BUSY set in workspaceStore.ts — quitting while
 * any session is in one of these states would kill in-flight work, so we prompt
 * first. 'starting'/'suspended'/'idle'/terminal states are all safe to close.
 */
const BUSY_STATUSES = new Set<SessionStatus>(['connecting', 'running', 'awaiting-permission'])

export class SessionManager {
  private sessions = new Map<string, SessionRecord>()
  private summaryCache = new SummaryCache()
  /** Session ids whose summary is currently being generated (de-dupes work). */
  private generating = new Set<string>()

  constructor(
    private readonly emit: (env: SessionEventEnvelope) => void,
    /** Push a background-completed card to the renderer (optional in tests). */
    private readonly emitSummary?: (update: SessionCardUpdate) => void
  ) {}

  /** Spawn an adapter under a specific localId and wire its events to the UI. */
  private async startAdapter(
    localId: string,
    opts: {
      cwd: string
      provider?: BackendProvider
      model?: string
      resumeSessionId?: string
      yolo?: boolean
      pendingSend?: boolean
    }
  ): Promise<void> {
    const provider = opts.provider ?? 'claude'
    const adapter = provider === 'codex' ? new CodexCliAdapter() : new AgentSdkAdapter()
    const record: SessionRecord = {
      localId,
      adapter,
      provider,
      cwd: opts.cwd,
      sdkSessionId: opts.resumeSessionId,
      touchedFiles: new Map()
    }
    this.sessions.set(localId, record)
    // Tag brand-new Claude threads as Tesseract-created so the import picker can
    // exclude them (it lists only CLI-created threads). Resumes/revives carry a
    // resumeSessionId and are skipped — an already-tagged Tesseract thread keeps
    // its tag, and an imported CLI thread must stay untagged so it remains
    // importable. Only the first sdk_session (a new thread's id is unknown until
    // the subprocess materializes) triggers the tag; later inits are ignored.
    const isFreshClaudeSession = provider === 'claude' && !opts.resumeSessionId
    let tagged = false
    await adapter.start(opts, {
      onEvent: (event) => {
        if (event.kind === 'sdk_session') {
          record.sdkSessionId = event.sdkSessionId
          if (isFreshClaudeSession && !tagged) {
            tagged = true
            void this.markSessionAsTesseract(event.sdkSessionId, record.cwd)
          }
        }
        if (event.kind === 'status') record.status = event.status
        this.emit({ localId, event })
      },
      onToolUse: (toolName, input) => this.recordToolUse(record, toolName, input)
    })
  }

  /**
   * Stamp a Tesseract-origin tag onto a freshly created SDK session so the
   * import picker can filter it out. Best-effort: tagging only affects the
   * import list, so a failure (e.g. the JSONL isn't on disk yet) is swallowed
   * rather than surfaced — the thread simply stays visible in the import list.
   */
  private async markSessionAsTesseract(sessionId: string, cwd: string): Promise<void> {
    try {
      const sdk = await loadSdk()
      await sdk.tagSession(sessionId, TESSERACT_TAG, { dir: cwd })
    } catch {
      // Non-fatal — the tag is a nicety for the import picker, not correctness.
    }
  }

  /**
   * Snapshot a file-editing tool's target before it runs, so the diff sidebar's
   * "session" mode can diff the pre-session content against the current file.
   * Fires from canUseTool (pre-execution), so we read the ORIGINAL content —
   * synchronously, to guarantee it lands before the edit is applied. Only the
   * FIRST touch per file is recorded; a missing file is stored as null (created
   * this session).
   */
  private recordToolUse(
    record: SessionRecord,
    toolName: string,
    input: Record<string, unknown>
  ): void {
    if (!EDIT_TOOLS.has(toolName)) return
    const raw = input.file_path ?? input.notebook_path
    if (typeof raw !== 'string' || !raw) return
    const abs = isAbsolute(raw) ? raw : resolve(record.cwd, raw)
    if (record.touchedFiles.has(abs)) return
    try {
      record.touchedFiles.set(abs, readFileSync(abs, 'utf8'))
    } catch {
      record.touchedFiles.set(abs, null) // new file (or unreadable) — created this session
    }
  }

  /** Compile the git diff for a session in the requested mode (never throws). */
  async getGitDiff(localId: string, mode: GitDiffMode): Promise<GitDiffResult> {
    const record = this.sessions.get(localId)
    if (!record) return { files: [], available: false, reason: 'Session is not active.' }
    return computeGitDiff({ cwd: record.cwd, mode, touchedFiles: record.touchedFiles })
  }

  async start(args: StartSessionArgs): Promise<{ localId: string }> {
    const localId = randomUUID()
    await this.startAdapter(localId, {
      cwd: args.cwd,
      provider: args.provider,
      model: args.model,
      resumeSessionId: args.resumeSessionId,
      yolo: args.yolo ?? true
    })
    return { localId }
  }

  /**
   * Revive a suspended tab under its existing localId — spins a fresh subprocess
   * and resumes the prior SDK session (`--resume`). No-op if already live.
   */
  async revive(args: {
    localId: string
    cwd: string
    provider?: BackendProvider
    resumeSessionId?: string
    pendingSend?: boolean
  }): Promise<void> {
    if (this.sessions.has(args.localId)) return
    await this.startAdapter(args.localId, {
      cwd: args.cwd,
      provider: args.provider,
      resumeSessionId: args.resumeSessionId,
      yolo: true,
      pendingSend: args.pendingSend
    })
  }

  send(args: SendArgs): void {
    this.sessions.get(args.localId)?.adapter.send(args.text, args.images)
  }

  async interrupt(localId: string): Promise<void> {
    await this.sessions.get(localId)?.adapter.interrupt()
  }

  answerPermission(args: AnswerPermissionArgs): void {
    this.sessions.get(args.localId)?.adapter.answerPermission(args.requestId, args.decision)
  }

  answerQuestion(args: AnswerQuestionArgs): void {
    this.sessions.get(args.localId)?.adapter.answerQuestion(args.requestId, args.answer)
  }

  async close(localId: string): Promise<void> {
    const record = this.sessions.get(localId)
    if (!record) return
    await record.adapter.close()
    this.sessions.delete(localId)
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((id) => this.close(id)))
  }

  /**
   * Whether any live session is mid-turn (streaming, connecting, or blocked on a
   * permission prompt). Used by the main process to decide whether closing the
   * window / quitting should ask the user to confirm first.
   */
  hasBusySessions(): boolean {
    for (const record of this.sessions.values()) {
      if (record.status && BUSY_STATUSES.has(record.status)) return true
    }
    return false
  }

  async listSessions(cwd: string, provider: BackendProvider = 'claude'): Promise<SessionSummary[]> {
    if (provider === 'codex') return listCodexSessions(cwd)
    const sdk = await loadSdk()
    const sessions = await sdk.listSessions({ dir: cwd, limit: 50 })
    return sessions.map((s) => ({
      sessionId: s.sessionId,
      summary: s.summary,
      lastModified: s.lastModified,
      firstPrompt: s.firstPrompt,
      provider: 'claude'
    }))
  }

  /**
   * Every Claude Code session across ALL project folders, newest first — powers
   * the "Import from Claude Code" browser so a thread started in the terminal
   * (or any repo not yet opened in Tesseract) can be picked up and continued.
   *
   * `listSessions()` with no `dir` returns sessions across all projects; each
   * carries its own `cwd`, which is exactly what resume needs. We drop sessions
   * with no cwd (subagent transcripts and the like — not resumable) and those
   * living under a temp dir (Tesseract's own throwaway title/summary queries).
   * Codex sessions are stored separately and aren't part of this SDK listing.
   */
  async listAllSessions(): Promise<ImportableSession[]> {
    const sdk = await loadSdk()
    const sessions = await sdk.listSessions({ limit: 500 })
    return sessions
      // Only surface threads created OUTSIDE Tesseract (by the `claude` CLI):
      // drop throwaway temp-dir sessions and any thread Tesseract itself tagged.
      .filter((s) => s.cwd && !isUnderTmp(s.cwd) && s.tag !== TESSERACT_TAG)
      .map((s) => ({
        sessionId: s.sessionId,
        cwd: s.cwd as string,
        title: s.customTitle || s.summary || s.firstPrompt || s.sessionId,
        firstPrompt: s.firstPrompt,
        gitBranch: s.gitBranch,
        lastModified: s.lastModified
      }))
      .sort((a, b) => b.lastModified - a.lastModified)
  }

  /**
   * Summarize a conversation's first user message into a short title via a
   * throwaway one-shot model call. Returns null on failure (the caller keeps
   * its placeholder title). Stateless — no session record is involved.
   */
  generateTitle(firstMessage: string): Promise<string | null> {
    return generateTitle(firstMessage)
  }

  /**
   * Regenerate a live conversation's AI description from its latest state and
   * cache it (keyed by SDK session id), so the "pick up where you left off"
   * cards are already warm. Called on every task completion: the title is taken
   * from the tab (kept stable across turns) and only the description is
   * refreshed. The cache is tagged with the conversation's current lastModified
   * so a later getSessionSummaries() lookup hits it instead of regenerating, and
   * the result is broadcast so any open new-session screen patches live.
   *
   * Returns the stored {title, description}, or null if generation failed (the
   * caller keeps whatever it had).
   */
  async summarizeSession(args: {
    sessionId: string
    cwd: string
    provider?: BackendProvider
    title: string
    firstPrompt: string
    latestState: string
  }): Promise<{ title: string; description: string } | null> {
    const provider = args.provider ?? 'claude'
    const generated = await generateSummary(args.firstPrompt, args.latestState)
    if (!generated) return null
    // Keep the tab's existing title; only the description is regenerated. Fall
    // back to the generated title if the tab never got a real one.
    const title = args.title.trim() || generated.title
    const description = generated.description
    // Record the conversation's current mtime alongside the summary (metadata
    // only — cache reads are no longer gated on it; see SummaryCache header).
    const sessions = await this.listSessions(args.cwd, provider)
    const match = sessions.find((s) => s.sessionId === args.sessionId)
    const lastModified = match?.lastModified ?? Date.now()
    await this.summaryCache.set(args.sessionId, { title, description, lastModified })
    this.emitSummary?.({
      cwd: args.cwd,
      provider,
      card: {
        sessionId: args.sessionId,
        title,
        description,
        lastModified,
        firstPrompt: args.firstPrompt,
        provider,
        pending: false
      }
    })
    return { title, description }
  }

  /**
   * Recent conversations as cards for the new-message screen. Returns
   * immediately with cached AI summaries where available and snippet fallbacks
   * elsewhere. Cards missing their AI summary come back with `pending: true`,
   * but generation for them is also kicked off eagerly in the background here
   * (see {@link warmSummaries}) so they fill in on their own — the renderer's
   * lazy per-card request via {@link generateSessionSummary} is now just a
   * fallback. Since summaries are cached persistently, this precompute is a
   * one-time cost per new/changed conversation.
   */
  async getSessionSummaries(
    cwd: string,
    provider: BackendProvider = 'claude'
  ): Promise<SessionCard[]> {
    const summaries = (await this.listSessions(cwd, provider)).slice(0, MAX_CARDS)
    const cards: SessionCard[] = []
    for (const s of summaries) {
      const cached = await this.summaryCache.get(s.sessionId)
      cards.push({
        sessionId: s.sessionId,
        title: cached ? cached.title : snippet(s),
        description: cached ? cached.description : null,
        lastModified: s.lastModified,
        firstPrompt: s.firstPrompt,
        provider,
        pending: !cached
      })
    }
    // Precompute the missing summaries in the background so cards arrive fully
    // formed instead of generating one-by-one as they scroll into view. Fire-
    // and-forget: each result is broadcast via emitSummary and patched in place.
    const pending = cards.filter((c) => c.pending).map((c) => c.sessionId)
    if (pending.length > 0) void this.warmSummaries(cwd, provider, pending)
    return cards
  }

  /**
   * Precompute AI summaries for the given recent conversations, in the
   * background. Best-effort and sequential (one model call at a time) to avoid a
   * burst of concurrent generations; each result is persisted to the cache and
   * broadcast via emitSummary so any open new-session screen patches it in.
   * De-duped against in-flight and already-cached work by
   * {@link generateSessionSummary}.
   */
  private async warmSummaries(
    cwd: string,
    provider: BackendProvider,
    sessionIds: string[]
  ): Promise<void> {
    for (const sessionId of sessionIds) {
      try {
        await this.generateSessionSummary(cwd, provider, sessionId)
      } catch {
        // Best-effort precompute — a failure just falls back to lazy generation.
      }
    }
  }

  /**
   * Lazily generate (or serve from cache) a single recent conversation's AI
   * summary, on demand — the renderer calls this only for cards it actually
   * displays. Returns the resolved card and broadcasts it via {@link emitSummary}
   * so any open new-session screen patches in place. De-dupes concurrent
   * requests for the same session id and returns null if the session is no
   * longer listed.
   */
  async generateSessionSummary(
    cwd: string,
    provider: BackendProvider = 'claude',
    sessionId: string
  ): Promise<SessionCard | null> {
    const summaries = await this.listSessions(cwd, provider)
    const s = summaries.find((it) => it.sessionId === sessionId)
    if (!s) return null

    // Serve a cache hit without spending a model call.
    const cached = await this.summaryCache.get(s.sessionId)
    if (cached) {
      return {
        sessionId: s.sessionId,
        title: cached.title,
        description: cached.description,
        lastModified: s.lastModified,
        firstPrompt: s.firstPrompt,
        provider,
        pending: false
      }
    }

    // De-dupe: if a generation for this session is already in flight, skip —
    // the in-flight one will broadcast the result to every listener.
    if (this.generating.has(s.sessionId)) return null
    this.generating.add(s.sessionId)
    try {
      const result = await generateSummary(s.firstPrompt ?? '', s.summary ?? '')
      if (result) {
        await this.summaryCache.set(s.sessionId, {
          title: result.title,
          description: result.description,
          lastModified: s.lastModified
        })
      }
      const card: SessionCard = {
        sessionId: s.sessionId,
        title: result ? result.title : snippet(s),
        description: result ? result.description : null,
        lastModified: s.lastModified,
        firstPrompt: s.firstPrompt,
        provider,
        pending: false
      }
      this.emitSummary?.({ cwd, provider, card })
      return card
    } finally {
      this.generating.delete(s.sessionId)
    }
  }

  /**
   * Fork a session's transcript up to just before a chosen earlier user
   * message, so the conversation can be rewound and re-run from that point. The
   * target is identified by its ordinal among genuine user messages (0-based) —
   * stable across the renderer's live `u-N` ids and the persisted SDK uuids,
   * since both produce exactly one user bubble per genuine user turn, in order.
   *
   * The SDK's `forkSession({ upToMessageId })` slices the transcript inclusive
   * of `upToMessageId`, so we fork up to the message immediately *preceding* the
   * target user message — leaving the prior turns intact as context. Returns the
   * new forked session id (resumable via `--resume`), or null when the target is
   * the first user message (nothing precedes it → start a fresh conversation).
   *
   * Codex sessions have no fork primitive, so they always rewind to fresh.
   */
  async rewindFork(args: {
    sessionId: string
    cwd: string
    provider?: BackendProvider
    userOrdinal: number
  }): Promise<{ sessionId: string | null }> {
    // Editing the first message restarts the conversation; nothing to fork.
    if (args.userOrdinal <= 0 || args.provider === 'codex') return { sessionId: null }
    const sdk = await loadSdk()
    const messages = (await sdk.getSessionMessages(args.sessionId, {
      dir: args.cwd,
      includeSystemMessages: false
    })) as unknown as PersistedMessage[]
    // Indices (into the full ordered list) of genuine user-prose messages — the
    // ones that render as user bubbles. Tool-result "user" messages and subagent
    // (parent_tool_use_id) turns are excluded, matching historyToItems().
    const userIndices: number[] = []
    messages.forEach((m, i) => {
      if (m.type === 'user' && !m.parent_tool_use_id && isUserProse(m)) userIndices.push(i)
    })
    const target = userIndices[args.userOrdinal]
    // Target missing, or nothing precedes it → start fresh.
    if (target === undefined || target <= 0) return { sessionId: null }
    const upToMessageId = messages[target - 1].uuid
    const { sessionId } = await sdk.forkSession(args.sessionId, {
      dir: args.cwd,
      upToMessageId
    })
    return { sessionId }
  }

  async loadHistory(args: {
    sessionId: string
    cwd: string
    provider?: BackendProvider
  }): Promise<TranscriptItem[]> {
    if (args.provider === 'codex') return loadCodexHistory(args)
    const sdk = await loadSdk()
    const messages = await sdk.getSessionMessages(args.sessionId, {
      dir: args.cwd,
      includeSystemMessages: false
    })
    return historyToItems(messages as unknown as PersistedMessage[])
  }
}
