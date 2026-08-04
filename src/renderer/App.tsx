import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AuthInfo, BackendProvider, SessionStatus } from '../shared/ipc'
import { CommandPalette, type Command } from './components/CommandPalette'
import { ConversationView } from './components/ConversationView'
import { DiffSidebar } from './components/DiffSidebar'
import { ImportSessions } from './components/ImportSessions'
import { Pane } from './components/Pane'
import { PaneTree } from './components/PaneTree'
import { SettingsPage } from './components/SettingsPage'
import { Sidebar } from './components/Sidebar'
import { StartScreen } from './components/StartScreen'
import { useWorkspace } from './state/useWorkspace'
import { paneIds, pruneTree, visibleTabOrder } from './state/workspaceStore'

export function App() {
  const [auth, setAuth] = useState<AuthInfo | null>(null)
  // Command palette overlay (⌘P / ⌘⇧P).
  const [paletteOpen, setPaletteOpen] = useState(false)
  // "Import from Claude Code" browser overlay — lists CLI/other-repo threads.
  const [importOpen, setImportOpen] = useState(false)
  // Settings page overlay (⌘,) — hooks viewer, etc.
  const [settingsOpen, setSettingsOpen] = useState(false)
  const ws = useWorkspace()
  const { state, restoring } = ws

  // The layout tree to render, pruned to leaves whose tab+session still exist —
  // so a closed/deleted session never leaves a blank pane. Splits collapse
  // automatically as leaves drop out (see pruneTree).
  const liveTree = pruneTree(
    state.panes,
    (id) => state.tabs.some((t) => t.localId === id) && Boolean(state.sessions[id])
  )
  const liveIds = paneIds(liveTree)
  const multiPane = liveIds.length > 1
  const firstPaneId = liveIds[0]
  // Latest pane order (visual left→right, top→bottom), read by the ⌘⇧J/⌘⇧K
  // pane-focus shortcuts without re-subscribing the keydown listener each render.
  const liveIdsRef = useRef<string[]>(liveIds)
  liveIdsRef.current = liveIds

  // Sidebar width (px), drag the divider to resize; persisted across reloads.
  const MIN_SIDEBAR = 180
  const MAX_SIDEBAR = 560
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const saved = Number(localStorage.getItem('sidebarWidth'))
    return Number.isFinite(saved) && saved > 0
      ? Math.min(MAX_SIDEBAR, Math.max(MIN_SIDEBAR, saved))
      : 256
  })
  // Collapsed sidebar shrinks to a thin rail; persisted across reloads.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => localStorage.getItem('sidebarCollapsed') === '1'
  )
  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((v) => {
      const next = !v
      localStorage.setItem('sidebarCollapsed', next ? '1' : '0')
      return next
    })
  }, [])
  const resizing = useRef(false)

  // Right-side git-diff sidebar. Width persisted like the left sidebar; hidden by
  // default (an openable panel), toggled with ⌘⌥B or the command palette.
  const MIN_DIFF = 260
  const MAX_DIFF = 760
  const [diffWidth, setDiffWidth] = useState(() => {
    const saved = Number(localStorage.getItem('diffSidebarWidth'))
    return Number.isFinite(saved) && saved > 0
      ? Math.min(MAX_DIFF, Math.max(MIN_DIFF, saved))
      : 400
  })
  const [diffOpen, setDiffOpen] = useState(() => localStorage.getItem('diffSidebarOpen') === '1')
  const toggleDiff = useCallback(() => {
    setDiffOpen((v) => {
      const next = !v
      localStorage.setItem('diffSidebarOpen', next ? '1' : '0')
      return next
    })
  }, [])
  const diffResizing = useRef(false)

  useEffect(() => {
    window.api.getAuth().then(setAuth).catch(() => undefined)
  }, [])

  const startResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    resizing.current = true
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    const onMove = (ev: MouseEvent): void => {
      if (!resizing.current) return
      const w = Math.min(MAX_SIDEBAR, Math.max(MIN_SIDEBAR, ev.clientX))
      setSidebarWidth(w)
    }
    const onUp = (): void => {
      resizing.current = false
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      setSidebarWidth((w) => {
        localStorage.setItem('sidebarWidth', String(w))
        return w
      })
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, [])

  // Drag the right sidebar's left edge — width grows toward the left, so it's
  // measured from the window's right edge (innerWidth − cursorX).
  const startDiffResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    diffResizing.current = true
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    const onMove = (ev: MouseEvent): void => {
      if (!diffResizing.current) return
      const w = Math.min(MAX_DIFF, Math.max(MIN_DIFF, window.innerWidth - ev.clientX))
      setDiffWidth(w)
    }
    const onUp = (): void => {
      diffResizing.current = false
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      setDiffWidth((w) => {
        localStorage.setItem('diffSidebarWidth', String(w))
        return w
      })
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, [])

  // Opening a workspace surfaces all of its recent conversations as lazy tabs
  // (and starts a fresh one if it has none) — see useWorkspace.openWorkspace.
  const startNew = useCallback(
    (cwd: string, yolo: boolean, provider: BackendProvider) => {
      void ws.openWorkspace(cwd, yolo, provider)
    },
    [ws]
  )

  // Pick a repo folder and open it directly — no prompt. The workspace's recent
  // conversations are surfaced automatically by openWorkspace.
  const pickAndOpen = useCallback(async () => {
    const dir = await window.api.pickRepo()
    if (dir) void ws.openWorkspace(dir)
  }, [ws])

  // New chat in an already-open workspace: skip the picker entirely and begin
  // immediately in that cwd (yolo on by default, matching ws.begin).
  const startNewInWorkspace = useCallback(
    (cwd: string, provider: BackendProvider = 'claude') => {
      void ws.begin({ cwd, provider, yolo: true })
    },
    [ws]
  )

  // Create a git worktree off a workspace and open a session seeded with the
  // task prompt. Surfaces failures (not a git repo, git missing) to the user.
  const createWorktree = useCallback(
    async (cwd: string, prompt: string, provider: BackendProvider = 'claude') => {
      try {
        await ws.createWorktree(cwd, prompt, provider)
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        window.alert(`Couldn't create worktree:\n\n${message}`)
      }
    },
    [ws]
  )

  const resume = useCallback(
    async (
      cwd: string,
      sessionId: string,
      yolo: boolean,
      provider: BackendProvider,
      // Replace the current (e.g. empty home) tab in place instead of opening a
      // new one — used when resuming from the home screen's recent cards.
      replace = false
    ) => {
      // If this conversation is already open in a tab, just focus it instead of
      // opening a duplicate.
      const existing = ws.state.tabs.find(
        (t) =>
          t.cwd === cwd &&
          t.provider === provider &&
          (ws.state.sessions[t.localId]?.sdkSessionId ?? t.sdkSessionId) === sessionId
      )
      if (existing) {
        ws.setActive(existing.localId)
        return
      }
      const items = await window.api
        .loadHistory({ sessionId, cwd, provider })
        .catch(() => [])
      void ws.begin(
        { cwd, provider, resumeSessionId: sessionId, yolo },
        items,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        replace
      )
    },
    [ws]
  )

  // Switch focus to the next (dir +1) or previous (dir −1) visible tab, vim
  // style (⌘J = down/next, ⌘K = up/previous). Cycles through the sidebar's
  // top-to-bottom order and wraps around the ends. No-op with fewer than two
  // tabs open.
  const cycleTab = useCallback(
    (dir: 1 | -1) => {
      const order = visibleTabOrder(state.tabs, state.hiddenWorkspaces)
      if (order.length < 2) return
      const idx = order.findIndex((t) => t.localId === state.activeId)
      const next =
        idx === -1 ? order[0] : order[(idx + dir + order.length) % order.length]
      if (next && next.localId !== state.activeId) ws.setActive(next.localId)
    },
    [state.tabs, state.hiddenWorkspaces, state.activeId, ws]
  )

  // Move focus to the next (dir +1) or previous (dir −1) split pane, vim style
  // (⌘⇧J = down/next, ⌘⇧K = up/previous), cycling in visual order and wrapping.
  // No-op unless the main area is split into 2+ panes.
  const cyclePane = useCallback(
    (dir: 1 | -1) => {
      const ids = liveIdsRef.current
      if (ids.length < 2) return
      const idx = ids.indexOf(state.activeId ?? '')
      const next = idx === -1 ? ids[0] : ids[(idx + dir + ids.length) % ids.length]
      if (next && next !== state.activeId) ws.setActive(next)
    },
    [state.activeId, ws]
  )

  // Esc interrupts the focused session.
  // Cmd/Ctrl+T opens a new pane in the active session's workspace.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      // ⌘P or ⌘⇧P toggles the command palette.
      if ((e.metaKey || e.ctrlKey) && (e.key === 'p' || e.key === 'P')) {
        e.preventDefault()
        setPaletteOpen((v) => !v)
        return
      }
      // ⌘, toggles the Settings page (macOS convention).
      if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault()
        setSettingsOpen((v) => !v)
        return
      }
      // While the palette is open it owns the keyboard (Esc/↑/↓/Enter).
      if (paletteOpen) return
      // ⌘J / ⌘K switch tabs; add ⇧ to move focus between split panes instead
      // (vim j=down/next, k=up/previous).
      if ((e.metaKey || e.ctrlKey) && (e.key === 'j' || e.key === 'J')) {
        e.preventDefault()
        e.shiftKey ? cyclePane(1) : cycleTab(1)
        return
      }
      if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault()
        e.shiftKey ? cyclePane(-1) : cycleTab(-1)
        return
      }
      // ⌘1…⌘8 jump straight to the Nth visible tab; ⌘9 jumps to the last.
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key >= '1' && e.key <= '9') {
        const order = visibleTabOrder(state.tabs, state.hiddenWorkspaces)
        if (order.length) {
          e.preventDefault()
          const n = Number(e.key)
          const target = n === 9 ? order[order.length - 1] : order[n - 1]
          if (target && target.localId !== state.activeId) ws.setActive(target.localId)
        }
        return
      }
      // ⌘D splits the active session into a new pane on the right.
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && (e.key === 'd' || e.key === 'D')) {
        const tab = state.tabs.find((t) => t.localId === state.activeId)
        if (tab) {
          e.preventDefault()
          ws.newPane(tab.cwd, tab.provider, 'right')
        }
        return
      }
      if (e.key === 'Escape' && state.activeId) ws.interrupt(state.activeId)
      // ⌘⇧T reopens the most recently archived tab. Must precede the ⌘T check,
      // which also matches 'T' and would otherwise swallow this chord.
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 't' || e.key === 'T')) {
        const lastArchived = state.tabs
          .filter((t) => t.archived)
          .sort((a, b) => b.seq - a.seq)[0]
        if (lastArchived) {
          e.preventDefault()
          ws.unarchive(lastArchived.localId)
        }
        return
      }
      if ((e.metaKey || e.ctrlKey) && (e.key === 't' || e.key === 'T')) {
        const tab = state.tabs.find((t) => t.localId === state.activeId)
        if (tab) {
          e.preventDefault()
          ws.newPane(tab.cwd, tab.provider)
        }
      }
      // ⌘⌥B toggles the right-side diff sidebar. Checked before the plain ⌘B
      // below — with Option held, e.key is a dead char on macOS, so match on the
      // physical key (e.code) instead.
      if ((e.metaKey || e.ctrlKey) && e.altKey && e.code === 'KeyB') {
        e.preventDefault()
        toggleDiff()
        return
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 'b' || e.key === 'B')) {
        e.preventDefault()
        toggleSidebar()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    state.activeId,
    state.tabs,
    state.hiddenWorkspaces,
    ws,
    toggleSidebar,
    toggleDiff,
    paletteOpen,
    cycleTab,
    cyclePane
  ])

  // ⌘W removes the focused pane from a split; when it's the last remaining pane
  // it archives the tab instead — a non-destructive "close" that tucks the
  // session into the Archived section (reopen with ⌘⇧T) rather than tearing it
  // down, and never quits the app. The native window-close shortcut is
  // intercepted in the main process (it would otherwise quit before any
  // renderer keydown fires) and forwarded here as a request.
  useEffect(() => {
    return window.api.onClosePaneRequest(() => {
      if (!state.activeId) return
      if (multiPane) ws.closePane(state.activeId)
      else ws.archive(state.activeId)
    })
  }, [state.activeId, multiPane, ws])

  // Commands surfaced in the ⌘P / ⌘⇧P palette. Built from the active tab and
  // the list of open sessions; entries disable themselves when not applicable.
  const commands = useMemo<Command[]>(() => {
    const activeTab = state.tabs.find((t) => t.localId === state.activeId)
    const hasActive = Boolean(activeTab && state.activeId)
    const list: Command[] = [
      {
        id: 'new-chat',
        title: 'New Chat in Workspace',
        subtitle: activeTab?.cwd,
        group: 'General',
        keywords: 'create session tab pane',
        shortcut: '⌘T',
        enabled: hasActive,
        run: () => activeTab && ws.newPane(activeTab.cwd, activeTab.provider)
      },
      {
        id: 'add-pane-right',
        title: 'Add Pane Right',
        subtitle: activeTab?.cwd,
        group: 'Panes',
        keywords: 'split new session beside east horizontal',
        shortcut: '⌘D',
        enabled: hasActive,
        run: () => activeTab && ws.newPane(activeTab.cwd, activeTab.provider, 'right')
      },
      {
        id: 'add-pane-left',
        title: 'Add Pane Left',
        subtitle: activeTab?.cwd,
        group: 'Panes',
        keywords: 'split new session beside west horizontal',
        enabled: hasActive,
        run: () => activeTab && ws.newPane(activeTab.cwd, activeTab.provider, 'left')
      },
      {
        id: 'add-pane-down',
        title: 'Add Pane Down',
        subtitle: activeTab?.cwd,
        group: 'Panes',
        keywords: 'split new session below bottom vertical stack',
        enabled: hasActive,
        run: () => activeTab && ws.newPane(activeTab.cwd, activeTab.provider, 'bottom')
      },
      {
        id: 'add-pane-up',
        title: 'Add Pane Up',
        subtitle: activeTab?.cwd,
        group: 'Panes',
        keywords: 'split new session above top vertical stack',
        enabled: hasActive,
        run: () => activeTab && ws.newPane(activeTab.cwd, activeTab.provider, 'top')
      },
      {
        id: 'open-workspace',
        title: 'Open Workspace…',
        group: 'General',
        keywords: 'pick repo folder directory new project',
        run: () => void pickAndOpen()
      },
      {
        id: 'import-session',
        title: 'Import from Claude Code…',
        group: 'General',
        keywords: 'resume continue terminal cli thread session history other repo',
        run: () => setImportOpen(true)
      },
      {
        id: 'create-worktree',
        title: 'Create Git Worktree…',
        subtitle: activeTab?.cwd,
        group: 'General',
        keywords: 'branch git parallel',
        enabled: hasActive,
        run: () => {
          if (!activeTab) return
          const prompt = window.prompt('Task for the new worktree session:')
          if (prompt && prompt.trim()) {
            void createWorktree(activeTab.cwd, prompt.trim(), activeTab.provider)
          }
        }
      },
      {
        id: 'toggle-sidebar',
        title: sidebarCollapsed ? 'Show Sidebar' : 'Hide Sidebar',
        group: 'General',
        keywords: 'collapse expand panel',
        shortcut: '⌘B',
        run: toggleSidebar
      },
      {
        id: 'toggle-diff-sidebar',
        title: diffOpen ? 'Hide Diff Sidebar' : 'Show Diff Sidebar',
        group: 'General',
        keywords: 'git changes diff sidebar panel review commit main',
        shortcut: '⌘⌥B',
        run: toggleDiff
      },
      {
        id: 'interrupt',
        title: 'Interrupt Session',
        group: 'Session',
        keywords: 'stop cancel escape abort',
        shortcut: '⎋',
        enabled: hasActive,
        run: () => state.activeId && ws.interrupt(state.activeId)
      },
      {
        id: 'clear-session',
        title: 'Clear Session',
        group: 'Session',
        keywords: 'reset wipe transcript fresh new',
        enabled: hasActive,
        run: () => state.activeId && ws.clearSession(state.activeId)
      },
      {
        id: 'archive-tab',
        title: 'Archive Tab',
        group: 'Session',
        keywords: 'hide tuck close',
        shortcut: '⌘W',
        enabled: hasActive,
        run: () => state.activeId && ws.archive(state.activeId)
      },
      {
        id: 'reopen-archived-tab',
        title: 'Reopen Last Archived Tab',
        group: 'Session',
        keywords: 'unarchive restore last closed',
        shortcut: '⌘⇧T',
        enabled: state.tabs.some((t) => t.archived),
        run: () => {
          const lastArchived = state.tabs
            .filter((t) => t.archived)
            .sort((a, b) => b.seq - a.seq)[0]
          if (lastArchived) ws.unarchive(lastArchived.localId)
        }
      },
      {
        id: 'close-tab',
        title: 'Close Tab',
        group: 'Session',
        keywords: 'remove quit',
        enabled: hasActive,
        run: () => state.activeId && ws.closeTab(state.activeId)
      },
      {
        id: 'open-settings',
        title: 'Open Settings',
        group: 'App',
        keywords: 'settings hooks preferences config gear',
        shortcut: '⌘,',
        run: () => setSettingsOpen(true)
      },
      {
        id: 'restart-app',
        title: 'Restart App',
        group: 'App',
        keywords: 'reload relaunch',
        run: () => window.api.restartApp()
      }
    ]
    // One "Switch to…" entry per non-archived tab that isn't already active.
    for (const t of state.tabs) {
      if (t.archived || t.localId === state.activeId) continue
      list.push({
        id: `switch-${t.localId}`,
        title: `Switch to: ${t.title}`,
        subtitle: t.cwd,
        group: 'Switch to session',
        keywords: 'tab session focus go to',
        run: () => ws.setActive(t.localId)
      })
    }
    return list
  }, [
    state.tabs,
    state.activeId,
    ws,
    sidebarCollapsed,
    toggleSidebar,
    diffOpen,
    toggleDiff,
    createWorktree,
    pickAndOpen
  ])

  // The "Import from Claude Code" overlay, mounted in every render branch (the
  // launcher and the full workspace) so it can be opened from the StartScreen
  // button or the command palette. Picking a thread resumes it in its own cwd.
  const importModal = (
    <ImportSessions
      open={importOpen}
      onClose={() => setImportOpen(false)}
      onPick={(cwd, sessionId) => {
        setImportOpen(false)
        void resume(cwd, sessionId, true, 'claude')
      }}
    />
  )

  // Startup restore is still bringing saved tabs back — show a quiet loading
  // state rather than flashing the launcher (which would look like a "new /
  // resume session" prompt on every restart).
  if (restoring && state.tabs.length === 0) {
    return (
      <div className="h-full grid place-items-center text-ink-500 text-sm">
        Restoring your workspace…
      </div>
    )
  }

  // No sessions to restore → full-screen launcher.
  if (state.tabs.length === 0) {
    return (
      <>
        <StartScreen
          onNew={startNew}
          onResume={resume}
          onImport={() => setImportOpen(true)}
        />
        {importModal}
      </>
    )
  }

  const statuses: Record<string, SessionStatus> = {}
  for (const [id, s] of Object.entries(state.sessions)) statuses[id] = s.status

  return (
    <div className="h-full flex">
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        commands={commands}
      />
      <SettingsPage
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        cwd={state.tabs.find((t) => t.localId === state.activeId)?.cwd}
      />
      {importModal}
      <Sidebar
        tabs={state.tabs}
        statuses={statuses}
        sessions={state.sessions}
        activeId={state.activeId}
        onSelect={ws.setActive}
        onUnarchive={ws.unarchive}
        onClose={ws.closeTab}
        onDelete={ws.deleteTab}
        onReorder={ws.moveTab}
        onNew={() => void pickAndOpen()}
        onRestart={() => window.api.restartApp()}
        onOpenSettings={() => setSettingsOpen(true)}
        onNewInWorkspace={startNewInWorkspace}
        onCreateWorktree={createWorktree}
        hiddenWorkspaces={state.hiddenWorkspaces}
        onHideWorkspace={ws.hideWorkspace}
        onOpenWorkspace={ws.openWorkspace}
        paneGroup={multiPane ? liveIds : []}
        width={sidebarWidth}
        collapsed={sidebarCollapsed}
        onToggleCollapse={toggleSidebar}
      />

      {!sidebarCollapsed && (
        <div
          onMouseDown={startResize}
          title="Drag to resize sidebar"
          className="w-1 shrink-0 cursor-col-resize bg-ink-800 hover:bg-accent transition-colors"
        />
      )}

      <div className="flex-1 min-w-0 flex flex-col">
        {liveTree ? (
          <div className="flex-1 min-h-0 flex">
            <PaneTree
              node={liveTree}
              onResize={ws.resizePane}
              renderLeaf={(id) => {
                const tab = state.tabs.find((t) => t.localId === id)
                const session = state.sessions[id]
                if (!tab || !session) return null
                return (
                  <Pane
                    key={id}
                    focused={id === state.activeId}
                    split={multiPane}
                    onFocus={() => {
                      if (id !== state.activeId) ws.setActive(id)
                    }}
                    onDropTab={(draggedId, side) => ws.splitPane(draggedId, id, side)}
                  >
                    <ConversationView
                      auth={auth}
                      session={session}
                      tab={tab}
                      onSend={(text, images) => ws.send(id, text, images)}
                      onEditMessage={(messageId, text, images) =>
                        void ws.editAndRewind(id, messageId, text, images)
                      }
                      onDraftChange={(text, images) => ws.setDraft(id, text, images)}
                      onInterrupt={() => ws.interrupt(id)}
                      onUnqueue={(index) => ws.unqueue(id, index)}
                      onClose={() => ws.closeTab(id)}
                      onClosePane={multiPane ? () => ws.closePane(id) : undefined}
                      onNewPane={() => ws.newPane(tab.cwd, tab.provider)}
                      onClear={() => ws.clearSession(id)}
                      onResumeConversation={(sessionId) =>
                        resume(tab.cwd, sessionId, true, tab.provider, true)
                      }
                      onImport={() => setImportOpen(true)}
                      onClearError={() => ws.clearError(id)}
                      onDismissContextLost={() => ws.dismissContextLost(id)}
                      onAnswerPermission={(requestId, decision) =>
                        ws.answerPermission(id, requestId, decision)
                      }
                      onAnswerQuestion={(requestId, answer) =>
                        ws.answerQuestion(id, requestId, answer)
                      }
                      onShowSidebar={
                        sidebarCollapsed && id === firstPaneId ? toggleSidebar : undefined
                      }
                    />
                  </Pane>
                )
              }}
            />
          </div>
        ) : (
          <div className="flex-1 grid place-items-center text-ink-500 text-sm">
            Select a session from the sidebar.
          </div>
        )}
      </div>

      {diffOpen && (
        <>
          <div
            onMouseDown={startDiffResize}
            title="Drag to resize diff sidebar"
            className="w-1 shrink-0 cursor-col-resize bg-ink-800 hover:bg-accent transition-colors"
          />
          <DiffSidebar
            localId={state.activeId}
            status={state.activeId ? statuses[state.activeId] : undefined}
            width={diffWidth}
            onClose={toggleDiff}
          />
        </>
      )}
    </div>
  )
}
