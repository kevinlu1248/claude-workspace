import { useEffect, useMemo, useRef, useState } from 'react'
import type { ImportableSession } from '../../shared/ipc'

interface Props {
  open: boolean
  onClose: () => void
  /** Resume the chosen thread in its own working directory. */
  onPick: (cwd: string, sessionId: string) => void
}

/** Short, readable form of a repo path: the last two segments (e.g. `me/repo`). */
function repoLabel(cwd: string): string {
  const parts = cwd.split('/').filter(Boolean)
  return parts.slice(-2).join('/') || cwd
}

/**
 * "Import from Claude Code" browser. Lists every Claude Code session across all
 * project folders — including threads started in the terminal CLI — grouped by
 * repo, filterable by a fuzzy-ish substring query. Picking one resumes it in the
 * folder it was created in, so the user never has to open that repo first.
 *
 * Overlay + keyboard conventions mirror CommandPalette (Esc to dismiss, click
 * outside to close). Data is fetched lazily each time the modal opens.
 */
export function ImportSessions({ open, onClose, onPick }: Props) {
  const [sessions, setSessions] = useState<ImportableSession[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const [query, setQuery] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  // Fetch the cross-project session list each time the modal opens; reset query.
  useEffect(() => {
    if (!open) return
    setQuery('')
    setLoading(true)
    setError(false)
    let cancelled = false
    window.api
      .listAllSessions()
      .then((list) => {
        if (!cancelled) setSessions(list)
      })
      .catch(() => {
        if (!cancelled) setError(true)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    requestAnimationFrame(() => inputRef.current?.focus())
    return () => {
      cancelled = true
    }
  }, [open])

  // Filter by a plain case-insensitive substring over title, repo path, and
  // branch — enough to find a thread among a few hundred without fuzzy ranking.
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return sessions
    return sessions.filter((s) =>
      [s.title, s.cwd, s.gitBranch, s.firstPrompt]
        .filter(Boolean)
        .some((f) => (f as string).toLowerCase().includes(q))
    )
  }, [sessions, query])

  // Group the filtered sessions by their repo (cwd), preserving newest-first
  // order: a repo's position is set by its most recent session (list is already
  // sorted by lastModified desc from the main process).
  const groups = useMemo(() => {
    const byCwd = new Map<string, ImportableSession[]>()
    for (const s of filtered) {
      const arr = byCwd.get(s.cwd)
      if (arr) arr.push(s)
      else byCwd.set(s.cwd, [s])
    }
    return [...byCwd.entries()]
  }, [filtered])

  if (!open) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[10vh] bg-black/40"
      onMouseDown={onClose}
    >
      <div
        className="w-full max-w-xl mx-4 rounded-xl border border-ink-700 bg-ink-900 shadow-2xl overflow-hidden flex flex-col max-h-[76vh]"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="px-4 pt-3.5 pb-2 border-b border-ink-700">
          <div className="flex items-center gap-2 mb-2.5">
            <h2 className="text-[14px] font-semibold text-ink-100">Import from Claude Code</h2>
            <span className="text-[11.5px] text-ink-500">
              Continue any thread — including ones started in the terminal
            </span>
            <button
              onClick={onClose}
              className="ml-auto text-[12px] text-ink-400 hover:text-ink-200"
            >
              close
            </button>
          </div>
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault()
                onClose()
              }
            }}
            placeholder="Search by topic, repo, or branch…"
            className="w-full bg-ink-950 rounded-lg px-3 py-2 text-[13px] text-ink-100 placeholder:text-ink-500 border border-ink-800 focus:border-ink-600 focus:outline-none"
          />
        </div>

        <div className="overflow-y-auto py-1.5">
          {loading ? (
            <div className="px-4 py-6 text-center text-[13px] text-ink-500">
              Loading Claude Code sessions…
            </div>
          ) : error ? (
            <div className="px-4 py-6 text-center text-[13px] text-red-400">
              Couldn't read Claude Code sessions.
            </div>
          ) : groups.length === 0 ? (
            <div className="px-4 py-6 text-center text-[13px] text-ink-500">
              {sessions.length === 0
                ? 'No Claude Code sessions found.'
                : 'No sessions match your search.'}
            </div>
          ) : (
            groups.map(([cwd, items]) => (
              <div key={cwd}>
                <div
                  className="px-4 pt-2 pb-1 text-[10px] uppercase tracking-wide font-semibold text-ink-500 truncate"
                  title={cwd}
                >
                  {repoLabel(cwd)}
                  <span className="ml-1.5 font-mono normal-case tracking-normal text-ink-600">
                    {cwd}
                  </span>
                </div>
                {items.map((s) => (
                  <button
                    key={s.sessionId}
                    onClick={() => onPick(s.cwd, s.sessionId)}
                    className="flex w-full items-center gap-3 px-4 py-2 text-left transition-colors hover:bg-ink-850"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-[13px] text-ink-100 truncate">{s.title}</div>
                      <div className="text-[11.5px] text-ink-500 truncate">
                        {new Date(s.lastModified).toLocaleString()}
                        {s.gitBranch && (
                          <span className="ml-2 font-mono text-ink-600">⎇ {s.gitBranch}</span>
                        )}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
