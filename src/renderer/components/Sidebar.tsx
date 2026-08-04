import { useEffect, useState } from 'react'
import { LuGitBranch, LuRotateCw, LuSettings } from 'react-icons/lu'
import type { BackendProvider, SessionStatus, TranscriptItem } from '../../shared/ipc'
import { parseToolInput } from '../../shared/schema'
import type { SessionState } from '../state/sessionStore'
import { dotFor, type DotState, type Tab } from '../state/workspaceStore'
import { IS_MAC, TRAFFIC_LIGHT_INSET } from '../lib/platform'
import { TAB_DND_MIME } from './Pane'

interface Props {
  tabs: Tab[]
  statuses: Record<string, SessionStatus>
  /** Per-session state, keyed by localId — used to derive each row's activity subtext. */
  sessions: Record<string, SessionState>
  activeId: string | null
  onSelect: (localId: string) => void
  onUnarchive: (localId: string) => void
  /** Close a live tab — tucks it into the collapsed Archived section. */
  onClose: (localId: string) => void
  /** Permanently remove an archived tab (tears down its session). */
  onDelete: (localId: string) => void
  /** Reorder a tab within its workspace group via sidebar drag-and-drop. */
  onReorder: (draggedId: string, targetId: string, before: boolean) => void
  /** Open the picker to add a brand-new workspace (repo). */
  onNew: () => void
  /** Restart the whole app — frontend + backend. */
  onRestart: () => void
  /** Open the Settings page (hooks viewer, etc.). */
  onOpenSettings: () => void
  /** Start a new chat inside an already-open workspace, no picker. */
  onNewInWorkspace: (cwd: string, provider: BackendProvider) => void
  /** Create a git worktree off a workspace and open a session in it. */
  onCreateWorktree: (cwd: string, prompt: string, provider: BackendProvider) => void
  /** Workspaces (by cwd) the user has hidden — moved to the Hidden section. */
  hiddenWorkspaces: string[]
  /** Hide a whole workspace (cwd) — drops it into the Hidden section. */
  onHideWorkspace: (cwd: string) => void
  /** Reopen a hidden workspace, restoring its non-archived sessions. */
  onOpenWorkspace: (cwd: string) => void
  /**
   * The localIds currently combined into the split view, in pane order. When
   * two or more, the sidebar pulls them out of their workspace groups and shows
   * them together as a single "folder" reflecting the active split.
   */
  paneGroup: string[]
  width: number
  /** When true, the sidebar collapses to a thin rail with just an expand button. */
  collapsed: boolean
  /** Toggle the collapsed state. */
  onToggleCollapse: () => void
}

const DOT_COLOR: Record<Exclude<DotState, 'none'>, string> = {
  running: '#f0b429', // yellow — actively streaming
  unread: '#7ee787' // green — done with unread output
}

function basename(p: string): string {
  const parts = p.replace(/[/\\]+$/, '').split(/[/\\]/)
  return parts[parts.length - 1] || p
}

/**
 * Flatten a snippet of Markdown into plain, natural-reading text for a one-line
 * preview: unwrap links/images to their visible text, drop emphasis, heading,
 * list and code markers, and collapse all whitespace to single spaces. Kept
 * deliberately light — snake_case identifiers and the like survive intact.
 */
function stripMarkdown(md: string): string {
  return (
    md
      // fenced code fences — keep the code text, drop the ``` lines
      .replace(/```[^\n]*/g, '')
      // images ![alt](url) → alt, then links [text](url) / [text][ref] → text
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1')
      // inline code `code` → code
      .replace(/`([^`]+)`/g, '$1')
      // emphasis / strikethrough — only when they actually wrap content, so
      // identifiers like some_var and glob *.ts are left alone
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/~~([^~]+)~~/g, '$1')
      .replace(/\*([^*\n]+)\*/g, '$1')
      .replace(/(?<![A-Za-z0-9_])_([^_\n]+)_(?![A-Za-z0-9_])/g, '$1')
      // line-leading markers: headings, blockquotes, list bullets, numbering
      .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+)/gm, '')
      .replace(/\s+/g, ' ')
      .trim()
  )
}

/** Natural, present-tense phrasing for the common tools, keyed by lowercase name. */
const TOOL_VERB: Record<string, string> = {
  read: 'Reading',
  edit: 'Editing',
  multiedit: 'Editing',
  write: 'Writing',
  notebookedit: 'Editing',
  bash: 'Running',
  grep: 'Searching for',
  glob: 'Looking for',
  webfetch: 'Fetching',
  websearch: 'Searching the web for',
  task: 'Working on',
  agent: 'Working on',
  todowrite: 'Updating the task list'
}

/** A natural one-liner describing what a tool call is doing (e.g. "Reading Sidebar.tsx"). */
function toolSubtext(name: string, inputJson: string): string {
  const verb = TOOL_VERB[name.toLowerCase()]
  const input = parseToolInput(inputJson)
  const str = (v: unknown): string =>
    typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : ''
  if (!input) return verb ?? name
  const path = str(input.file_path) || str(input.path) || str(input.notebook_path)
  const detail =
    str(input.command) ||
    str(input.pattern) ||
    str(input.query) ||
    str(input.url) ||
    str(input.description) ||
    str(input.prompt)
  const target = path ? basename(path) : detail
  const label = verb ?? name
  return target ? `${label} ${target}` : label
}

/**
 * Gray subtext for a sidebar row: the most recent thing the agent did — its
 * latest reply text, or the last tool it invoked — flattened to one natural
 * line. Markdown markers are stripped so the preview reads like prose rather
 * than raw source. Returns '' when there's nothing to show yet.
 */
function sessionSubtext(items: TranscriptItem[] | undefined): string {
  if (!items) return ''
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind !== 'message') continue
    const blocks = it.message.blocks
    for (let j = blocks.length - 1; j >= 0; j--) {
      const b = blocks[j]
      if (b.kind === 'text' && b.text.trim()) {
        const clean = stripMarkdown(b.text)
        if (!clean) continue
        return (it.message.role === 'user' ? 'You: ' : '') + clean
      }
      if (b.kind === 'tool_use') return toolSubtext(b.name, b.inputJson)
    }
  }
  return ''
}

/** A ticking clock: re-renders the caller every `intervalMs` so relative times stay fresh. */
function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(id)
  }, [intervalMs])
  return now
}

/** Timestamp of the user's most recent message in a transcript, or null if they haven't spoken yet. */
function lastUserTs(items: TranscriptItem[] | undefined): number | null {
  if (!items) return null
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'message' && it.message.role === 'user') return it.message.ts
  }
  return null
}

/** Compact "time ago" for the sidebar (e.g. "now", "5m", "2h", "3d", "2w"). */
function formatSince(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 45) return 'now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h`
  const d = Math.round(h / 24)
  if (d < 7) return `${d}d`
  return `${Math.round(d / 7)}w`
}

function Dot({ state }: { state: DotState }) {
  if (state === 'none') return <span className="inline-block w-2 h-2 shrink-0" />
  return (
    <span
      className={`inline-block w-2 h-2 rounded-full shrink-0 ${state === 'running' ? 'pulse' : ''}`}
      style={{ background: DOT_COLOR[state] }}
      title={state === 'running' ? 'Running' : 'Done · unread'}
    />
  )
}

function TabRow({
  tab,
  status,
  active,
  onSelect,
  onUnarchive,
  onClose,
  onDelete,
  onReorder,
  archived,
  showCwd,
  subtext,
  ago
}: {
  tab: Tab
  status: SessionStatus
  active: boolean
  archived: boolean
  /** Archived rows live outside their workspace group, so they show the cwd. */
  showCwd: boolean
  /** Gray one-liner of the agent's most recent message / tool activity. */
  subtext: string
  /** Compact "time since your last message" (e.g. "5m"); '' when you haven't spoken yet. */
  ago: string
  onSelect: (id: string) => void
  onUnarchive: (id: string) => void
  onClose: (id: string) => void
  onDelete: (id: string) => void
  /**
   * Reorder handler for sidebar drag-and-drop: drop `draggedId` before/after
   * this row within the workspace group. Omitted for rows that don't support
   * reordering (e.g. archived), which then act only as split-drag sources.
   */
  onReorder?: (draggedId: string, targetId: string, before: boolean) => void
}) {
  // Which edge (top/bottom) a valid tab drag is hovering over — drives the
  // accent insertion line. Null when nothing is dragging onto this row.
  const [dropEdge, setDropEdge] = useState<'before' | 'after' | null>(null)
  return (
    <div
      onClick={() => onSelect(tab.localId)}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(TAB_DND_MIME, tab.localId)
        e.dataTransfer.effectAllowed = 'move'
      }}
      onDragOver={
        onReorder
          ? (e) => {
              if (!e.dataTransfer.types.includes(TAB_DND_MIME)) return
              e.preventDefault()
              e.dataTransfer.dropEffect = 'move'
              const rect = e.currentTarget.getBoundingClientRect()
              setDropEdge(e.clientY - rect.top < rect.height / 2 ? 'before' : 'after')
            }
          : undefined
      }
      onDragLeave={onReorder ? () => setDropEdge(null) : undefined}
      onDrop={
        onReorder
          ? (e) => {
              const draggedId = e.dataTransfer.getData(TAB_DND_MIME)
              const rect = e.currentTarget.getBoundingClientRect()
              const before = e.clientY - rect.top < rect.height / 2
              setDropEdge(null)
              if (!draggedId || draggedId === tab.localId) return
              // Handled here — don't let the drop bubble to a pane (split) target.
              e.preventDefault()
              e.stopPropagation()
              onReorder(draggedId, tab.localId, before)
            }
          : undefined
      }
      title="Drag to reorder, or into the conversation area to open a split pane"
      className={`group relative flex items-center gap-2 px-2.5 py-2 rounded-lg cursor-pointer transition-colors ${
        active ? 'bg-ink-700' : 'hover:bg-ink-800'
      }`}
    >
      {dropEdge && (
        <div
          className={`absolute left-1 right-1 h-0.5 bg-accent rounded-full ${
            dropEdge === 'before' ? '-top-0.5' : '-bottom-0.5'
          }`}
        />
      )}
      <div className="flex-1 min-w-0">
        <div className="flex items-baseline gap-2">
          <div className="flex-1 min-w-0 text-[13px] text-ink-100 truncate">{tab.title}</div>
          {ago && (
            <div
              className="shrink-0 text-[10px] text-ink-500 tabular-nums"
              title="Time since your last message"
            >
              {ago}
            </div>
          )}
        </div>
        {subtext && <div className="text-[11px] text-ink-500 truncate">{subtext}</div>}
        {(showCwd || tab.queued.length > 0) && (
          <div className="text-[11px] text-ink-500 truncate font-mono">
            {showCwd && basename(tab.cwd)}
            {tab.queued.length > 0 && (
              <span className="text-accent">
                {showCwd ? ' · ' : ''}
                {tab.queued.length} queued
              </span>
            )}
          </div>
        )}
      </div>
      <div className="flex items-center opacity-0 group-hover:opacity-100 transition-opacity">
        {archived && (
          <button
            onClick={(e) => {
              e.stopPropagation()
              onUnarchive(tab.localId)
            }}
            title="Restore"
            className="text-ink-400 hover:text-ink-100 px-1.5 py-0.5 text-[12px]"
          >
            ↥
          </button>
        )}
        <button
          onClick={(e) => {
            e.stopPropagation()
            archived ? onDelete(tab.localId) : onClose(tab.localId)
          }}
          title={archived ? 'Delete permanently' : 'Close (move to Archived)'}
          className="text-ink-400 hover:text-red-300 px-1.5 py-0.5 text-[12px]"
        >
          ✕
        </button>
      </div>
      {/* Status dot sits at the row's right edge, vertically centered. */}
      <span className="shrink-0">
        <Dot state={dotFor(status, tab.unread)} />
      </span>
    </div>
  )
}

/**
 * Inline prompt shown under a workspace header when the user clicks the
 * worktree button. They describe the task; the branch name is derived from it
 * server-side and a session opens in the new worktree, seeded with the prompt.
 */
function WorktreeComposer({
  onSubmit,
  onCancel
}: {
  onSubmit: (prompt: string) => void
  onCancel: () => void
}) {
  const [text, setText] = useState('')
  const submit = (): void => {
    const value = text.trim()
    if (value) onSubmit(value)
  }
  return (
    <div className="px-1.5 pb-1">
      <textarea
        autoFocus
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            submit()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            onCancel()
          }
        }}
        rows={2}
        placeholder="Describe the task — a worktree + branch are created from it…"
        className="w-full resize-none rounded-md bg-ink-800 border border-ink-700 px-2 py-1.5 text-[12px] text-ink-100 placeholder:text-ink-500 focus:outline-none focus:border-accent"
      />
      <div className="flex items-center gap-1.5 mt-1">
        <button
          onClick={submit}
          disabled={!text.trim()}
          className="px-2 py-0.5 rounded-md bg-accent/90 hover:bg-accent text-ink-950 text-[11px] font-semibold disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
        >
          Create worktree
        </button>
        <button
          onClick={onCancel}
          className="px-2 py-0.5 rounded-md text-ink-400 hover:text-ink-100 text-[11px] transition-colors"
        >
          Cancel
        </button>
      </div>
    </div>
  )
}

interface WorkspaceGroup {
  cwd: string
  provider: BackendProvider
  tabs: Tab[]
  /** Highest seq among the group's tabs — used to float active workspaces up. */
  recent: number
}

/** Group live tabs by workspace (cwd), most-recently-used workspace first. */
function groupByWorkspace(tabs: Tab[]): WorkspaceGroup[] {
  const map = new Map<string, Tab[]>()
  for (const t of tabs) {
    const key = `${t.provider}:${t.cwd}`
    const arr = map.get(key)
    if (arr) arr.push(t)
    else map.set(key, [t])
  }
  // Preserve the tabs array order within each group (creation order by default;
  // drag-and-drop reordering via `moveTab` rewrites it). Groups float by most
  // recent seq. Mirrors `visibleTabOrder` — keep the two in sync.
  return [...map.values()]
    .map((ts) => ({
      cwd: ts[0].cwd,
      provider: ts[0].provider,
      tabs: ts,
      recent: Math.max(...ts.map((t) => t.seq))
    }))
    .sort((a, b) => b.recent - a.recent)
}

export function Sidebar({
  tabs,
  statuses,
  sessions,
  activeId,
  onSelect,
  onUnarchive,
  onClose,
  onDelete,
  onReorder,
  onNew,
  onRestart,
  onOpenSettings,
  onNewInWorkspace,
  onCreateWorktree,
  hiddenWorkspaces,
  onHideWorkspace,
  onOpenWorkspace,
  paneGroup,
  width,
  collapsed,
  onToggleCollapse
}: Props) {
  const [showArchived, setShowArchived] = useState(false)
  const [showHidden, setShowHidden] = useState(false)
  // Ticks every 30s so each row's "time since your last message" stays current.
  const now = useNow(30_000)
  const sinceUser = (localId: string): string => {
    const ts = lastUserTs(sessions[localId]?.items)
    return ts == null ? '' : formatSince(now - ts)
  }
  // The workspace group (keyed by `provider:cwd`) whose worktree prompt is open.
  const [worktreeFor, setWorktreeFor] = useState<string | null>(null)
  const isHidden = (cwd: string): boolean => hiddenWorkspaces.includes(cwd)
  // Sessions currently combined into the split (2+ panes) stay in their normal
  // workspace group but are clustered together with an accent bar — see the
  // group render below. A single pane is just the normal full view, not a group.
  const grouped = paneGroup.length > 1
  const paneSet = new Set(paneGroup)
  // Pane (visual) order, so the cluster lists its members left→right / top→bottom.
  const paneOrder = new Map(paneGroup.map((id, i) => [id, i]))
  // Hidden workspaces (and everything in them) drop out of the visible groups
  // and the Archived list — they live only in the Hidden section below.
  const groups = groupByWorkspace(tabs.filter((t) => !t.archived && !isHidden(t.cwd)))
  const archived = tabs
    .filter((t) => t.archived && !isHidden(t.cwd))
    .sort((a, b) => b.seq - a.seq)
  // One entry per hidden workspace, with a count of its non-archived sessions.
  const hidden = hiddenWorkspaces.map((cwd) => ({
    cwd,
    count: tabs.filter((t) => t.cwd === cwd && !t.archived).length
  }))

  // Hidden: render nothing — App shows a floating reveal button instead.
  if (collapsed) return null

  return (
    <div
      style={{ width }}
      className="shrink-0 flex flex-col border-r border-ink-800 bg-ink-900/60"
    >
      <div
        className="app-drag h-11 flex items-center gap-2 px-3 border-b border-ink-800"
        style={IS_MAC ? { paddingLeft: TRAFFIC_LIGHT_INSET } : undefined}
      >
        <img src="/icon.svg" alt="Tesseract" className="w-5 h-5 rounded-md shrink-0" />
        <button
          onClick={onOpenSettings}
          title="Settings (⌘,)"
          className="no-drag ml-auto grid place-items-center px-1.5 py-1 rounded-lg text-ink-400 hover:text-ink-100 hover:bg-ink-800 transition-colors"
        >
          <LuSettings size={14} aria-hidden />
        </button>
        <button
          onClick={() => {
            // Both dev and packaged now do a full rebuild + relaunch (dev spawns
            // a fresh `npm run dev`), which closes every running session.
            if (window.confirm('Rebuild and restart Tesseract? This closes all running sessions.'))
              onRestart()
          }}
          title="Rebuild and restart the app (frontend + backend)"
          className="no-drag ml-1.5 grid place-items-center px-1.5 py-1 rounded-lg text-ink-400 hover:text-ink-100 hover:bg-ink-800 transition-colors"
        >
          <LuRotateCw size={14} aria-hidden />
        </button>
        <button
          onClick={onNew}
          title="Open another workspace"
          className="no-drag ml-1.5 px-2.5 py-1 rounded-lg bg-ink-700 hover:bg-ink-600 text-ink-100 text-[12px] font-semibold transition-colors"
        >
          +
        </button>
        <button
          onClick={onToggleCollapse}
          title="Collapse sidebar (⌘B)"
          className="no-drag ml-1.5 text-ink-400 hover:text-ink-100 px-1.5 py-1 rounded-lg hover:bg-ink-800 text-[15px] leading-none transition-colors"
        >
          «
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-2 space-y-3">
        {groups.map((g) => {
          const groupKey = `${g.provider}:${g.cwd}`
          // Within a workspace, the sessions that are part of the current split
          // cluster together (in pane order) under an accent bar; the rest stay
          // as normal rows below them.
          const combined = grouped
            ? g.tabs
                .filter((t) => paneSet.has(t.localId))
                .sort((a, b) => (paneOrder.get(a.localId) ?? 0) - (paneOrder.get(b.localId) ?? 0))
            : []
          const rest = grouped ? g.tabs.filter((t) => !paneSet.has(t.localId)) : g.tabs
          const renderRow = (tab: Tab): JSX.Element => (
            <TabRow
              key={tab.localId}
              tab={tab}
              status={statuses[tab.localId] ?? 'idle'}
              active={tab.localId === activeId}
              archived={false}
              showCwd={false}
              subtext={sessionSubtext(sessions[tab.localId]?.items)}
              ago={sinceUser(tab.localId)}
              onSelect={onSelect}
              onUnarchive={onUnarchive}
              onClose={onClose}
              onDelete={onDelete}
              onReorder={onReorder}
            />
          )
          return (
          <div key={groupKey} className="space-y-1">
            <div className="group/ws flex items-center gap-2 px-1.5 pt-1">
              <span
                className="flex-1 min-w-0 truncate text-[11px] uppercase tracking-wide text-ink-500 font-mono"
                title={g.cwd}
              >
                {basename(g.cwd)}
                <span className="ml-2 normal-case tracking-normal text-ink-600">
                  {g.provider === 'claude' ? 'Claude' : 'Codex'}
                </span>
              </span>
              <button
                onClick={() => setWorktreeFor((k) => (k === groupKey ? null : groupKey))}
                title="New worktree (branch off this workspace)"
                className={`shrink-0 px-1 grid place-items-center rounded hover:bg-ink-800 transition-colors ${
                  worktreeFor === groupKey ? 'text-accent' : 'text-ink-400 hover:text-ink-100'
                }`}
              >
                <LuGitBranch size={13} aria-hidden />
              </button>
              <button
                onClick={() => onNewInWorkspace(g.cwd, g.provider)}
                title="New chat in this workspace"
                className="shrink-0 text-ink-400 hover:text-ink-100 px-1.5 leading-none text-[15px] rounded hover:bg-ink-800 transition-colors"
              >
                +
              </button>
              <button
                onClick={() => onHideWorkspace(g.cwd)}
                title="Hide this workspace"
                className="shrink-0 text-ink-400 hover:text-ink-100 px-1 leading-none text-[13px] rounded hover:bg-ink-800 transition-colors"
              >
                ×
              </button>
            </div>
            {worktreeFor === groupKey && (
              <WorktreeComposer
                onSubmit={(prompt) => {
                  setWorktreeFor(null)
                  onCreateWorktree(g.cwd, prompt, g.provider)
                }}
                onCancel={() => setWorktreeFor(null)}
              />
            )}
            {combined.length > 0 && (
              <div
                className="ml-0.5 pl-2 border-l-2 border-accent/40 space-y-1"
                title="Combined in the split view"
              >
                {combined.map(renderRow)}
              </div>
            )}
            {rest.map(renderRow)}
          </div>
          )
        })}
        {groups.length === 0 && (
          <div className="text-[12px] text-ink-500 italic px-2 py-3">No active sessions.</div>
        )}
      </div>

      {archived.length > 0 && (
        <div className="border-t border-ink-800 p-2">
          <button
            onClick={() => setShowArchived((v) => !v)}
            className="w-full text-left text-[11px] uppercase tracking-wide text-ink-500 hover:text-ink-300 px-1.5 py-1"
          >
            {showArchived ? '▾' : '▸'} Archived ({archived.length})
          </button>
          {showArchived && (
            <div className="space-y-1 mt-1">
              {archived.map((tab) => (
                <TabRow
                  key={tab.localId}
                  tab={tab}
                  status={statuses[tab.localId] ?? 'idle'}
                  active={tab.localId === activeId}
                  archived
                  showCwd
                  subtext={sessionSubtext(sessions[tab.localId]?.items)}
                  ago={sinceUser(tab.localId)}
                  onSelect={onSelect}
                  onUnarchive={onUnarchive}
                  onClose={onClose}
                  onDelete={onDelete}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {hidden.length > 0 && (
        <div className="border-t border-ink-800 p-2">
          <button
            onClick={() => setShowHidden((v) => !v)}
            className="w-full text-left text-[11px] uppercase tracking-wide text-ink-500 hover:text-ink-300 px-1.5 py-1"
          >
            {showHidden ? '▾' : '▸'} Hidden ({hidden.length})
          </button>
          {showHidden && (
            <div className="space-y-1 mt-1">
              {hidden.map((h) => (
                <div
                  key={h.cwd}
                  onClick={() => onOpenWorkspace(h.cwd)}
                  title={`Reopen ${h.cwd}`}
                  className="group flex items-center gap-2 px-2.5 py-2 rounded-lg cursor-pointer hover:bg-ink-800 transition-colors"
                >
                  <div className="flex-1 min-w-0">
                    <div className="text-[13px] text-ink-100 truncate font-mono">
                      {basename(h.cwd)}
                    </div>
                    <div className="text-[11px] text-ink-500 truncate">
                      {h.count} session{h.count === 1 ? '' : 's'}
                    </div>
                  </div>
                  <button
                    onClick={(e) => {
                      e.stopPropagation()
                      onOpenWorkspace(h.cwd)
                    }}
                    title="Reopen workspace"
                    className="opacity-0 group-hover:opacity-100 text-ink-400 hover:text-ink-100 px-1.5 py-0.5 text-[12px] transition-opacity"
                  >
                    ↥
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
