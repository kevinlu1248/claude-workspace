import { useCallback, useEffect, useMemo, useState } from 'react'
import { LuChevronDown, LuChevronRight, LuRotateCw, LuX } from 'react-icons/lu'
import type { GitDiffFile, GitDiffMode, GitDiffResult, SessionStatus } from '../../shared/ipc'
import { CodeDiff } from './CodeDiff'

interface Props {
  /** The active session whose diffs are shown, or null when none is focused. */
  localId: string | null
  /** The active session's status — used to auto-refresh when a turn finishes. */
  status?: SessionStatus
  width: number
  /** Collapse (hide) the sidebar. */
  onClose: () => void
}

const MODES: { mode: GitDiffMode; label: string; title: string }[] = [
  { mode: 'session', label: 'Session', title: 'Files this session changed' },
  { mode: 'lastCommit', label: 'Last commit', title: 'Uncommitted changes vs HEAD' },
  { mode: 'main', label: 'Main', title: 'All changes vs the main branch' }
]

function basename(p: string): string {
  const parts = p.replace(/[/\\]+$/, '').split(/[/\\]/)
  return parts[parts.length - 1] || p
}

const STATUS_STYLE: Record<GitDiffFile['status'], string> = {
  added: 'text-[#3fb950]',
  modified: 'text-[#d29922]',
  deleted: 'text-[#f85149]'
}
const STATUS_LETTER: Record<GitDiffFile['status'], string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D'
}

/** One collapsible file entry: header (path + status) over its red/green diff. */
function FileEntry({ file, defaultOpen }: { file: GitDiffFile; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen)
  const dir = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/') + 1) : ''
  return (
    <div className="border-b border-ink-800/70">
      <button
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center gap-1.5 px-2 py-1.5 text-left hover:bg-ink-800/40"
        title={file.path}
      >
        {open ? (
          <LuChevronDown className="shrink-0 text-ink-500" size={13} />
        ) : (
          <LuChevronRight className="shrink-0 text-ink-500" size={13} />
        )}
        <span
          className={`shrink-0 font-mono text-[11px] font-semibold ${STATUS_STYLE[file.status]}`}
        >
          {STATUS_LETTER[file.status]}
        </span>
        <span className="truncate min-w-0 text-[12px]">
          <span className="text-ink-300">{basename(file.path)}</span>
          {dir && <span className="text-ink-500"> {dir}</span>}
        </span>
      </button>
      {open && (
        <div className="px-2 pb-2">
          {file.binary ? (
            <div className="text-[12px] text-ink-500 italic px-1 py-2">Binary file — diff hidden.</div>
          ) : (
            <CodeDiff oldText={file.oldText} newText={file.newText} filePath={file.path} />
          )}
        </div>
      )}
    </div>
  )
}

/**
 * Right-side sidebar that compiles the active session's git diffs. Three modes —
 * session (default), last-commit, and main — switch what's shown. Refreshes on
 * demand and whenever the session goes idle (a turn just finished).
 */
export function DiffSidebar({ localId, status, width, onClose }: Props) {
  const [mode, setMode] = useState<GitDiffMode>('session')
  const [result, setResult] = useState<GitDiffResult | null>(null)
  const [loading, setLoading] = useState(false)

  const load = useCallback(async () => {
    if (!localId) {
      setResult(null)
      return
    }
    setLoading(true)
    try {
      setResult(await window.api.getGitDiff({ localId, mode }))
    } catch {
      setResult({ files: [], available: false, reason: 'Failed to compute diff.' })
    } finally {
      setLoading(false)
    }
  }, [localId, mode])

  // Reload on mount and whenever the session or mode changes.
  useEffect(() => {
    void load()
  }, [load])

  // Auto-refresh when the focused session finishes a turn (transitions to idle).
  useEffect(() => {
    if (status === 'idle') void load()
  }, [status, load])

  const files = result?.files ?? []
  const summary = useMemo(() => {
    if (!files.length) return ''
    const n = files.length
    return `${n} file${n === 1 ? '' : 's'} changed`
  }, [files])

  return (
    <div
      className="shrink-0 flex flex-col h-full border-l border-ink-800 bg-ink-900/60"
      style={{ width }}
    >
      <div className="flex items-center justify-between px-2 py-2 border-b border-ink-800">
        <span className="text-[12px] font-semibold text-ink-300">Changes</span>
        <div className="flex items-center gap-1">
          <button
            onClick={() => void load()}
            title="Refresh"
            className="p-1 rounded text-ink-400 hover:text-ink-300 hover:bg-ink-800"
          >
            <LuRotateCw size={13} className={loading ? 'animate-spin' : ''} />
          </button>
          <button
            onClick={onClose}
            title="Hide diff sidebar (⌘⌥B)"
            className="p-1 rounded text-ink-400 hover:text-ink-300 hover:bg-ink-800"
          >
            <LuX size={14} />
          </button>
        </div>
      </div>

      {/* Mode switcher */}
      <div className="flex gap-1 p-1.5 border-b border-ink-800">
        {MODES.map((m) => (
          <button
            key={m.mode}
            onClick={() => setMode(m.mode)}
            title={m.title}
            className={`flex-1 px-1.5 py-1 rounded text-[11px] transition-colors ${
              mode === m.mode
                ? 'bg-accent-soft text-ink-300'
                : 'text-ink-400 hover:text-ink-300 hover:bg-ink-800'
            }`}
          >
            {m.label}
          </button>
        ))}
      </div>

      <div className="px-2 py-1 text-[11px] text-ink-500 border-b border-ink-800/70">
        {result?.mainBranch && mode === 'main' ? `vs ${result.mainBranch} · ` : ''}
        {summary || (loading ? 'Loading…' : 'No changes')}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto">
        {!localId ? (
          <div className="p-3 text-[12px] text-ink-500">No active session.</div>
        ) : result && !result.available ? (
          <div className="p-3 text-[12px] text-ink-500">{result.reason}</div>
        ) : files.length === 0 && !loading ? (
          <div className="p-3 text-[12px] text-ink-500">
            {mode === 'session'
              ? 'No files changed by this session yet.'
              : 'Working tree is clean.'}
          </div>
        ) : (
          files.map((f) => (
            <FileEntry key={`${mode}:${f.path}`} file={f} defaultOpen={files.length <= 8} />
          ))
        )}
      </div>
    </div>
  )
}
