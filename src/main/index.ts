import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { app, BrowserWindow, dialog, nativeImage, shell } from 'electron'
import { IPC } from '../shared/ipc'
import { registerIpc } from './ipc'
import type { SessionManager } from './sessions/SessionManager'

// Set the app name as early as possible (before `ready` / any menu is built) so
// the macOS menu bar, About/Hide/Quit items, and notifications read "Tesseract"
// instead of "Electron" (the dev binary's bundle name) or the bare package
// name. Packaged builds also pick up `productName` from package.json.
app.setName('Tesseract')

// setName() ALSO relocates the userData dir (to ".../Tesseract"), which would
// strand the existing localStorage — saved tabs, titles, drafts — in the dir
// from a previous name. Pin userData to the original stable "claude-workspace"
// location so renaming the app never orphans persisted state.
app.setPath('userData', join(app.getPath('appData'), 'claude-workspace'))

let mainWindow: BrowserWindow | null = null

/** The live session registry, set once IPC is wired at startup. */
let manager: SessionManager | null = null

/**
 * Set once the user has confirmed quitting past in-progress sessions (or once a
 * quit with no busy sessions is underway). Gates the close/quit guards so the
 * confirmation dialog shows exactly once and the second, real close proceeds.
 */
let quitConfirmed = false

/**
 * Ask the user whether to abandon in-progress sessions. Resolves true if they
 * chose to quit anyway. Shown modally over the given window.
 */
async function confirmQuitWhileBusy(win: BrowserWindow): Promise<boolean> {
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['Quit anyway', 'Keep working'],
    defaultId: 1,
    cancelId: 1,
    title: 'Sessions in progress',
    message: 'Some sessions are still working.',
    detail:
      'One or more sessions are mid-task. Quitting now will stop them and lose any in-flight work. Are you sure you want to quit?'
  })
  return response === 0
}

/** App icon shipped at <root>/build/icon.png (empty image if missing — never throws). */
const appIcon = nativeImage.createFromPath(join(app.getAppPath(), 'build', 'icon.png'))

/**
 * Kill any Claude agent subprocesses orphaned by a previously crashed or
 * hard-restarted instance (e.g. an electron-vite dev restart that SIGKILLs the
 * old app, reparenting its `claude` children to launchd). The match pattern is
 * the SDK's bundled binary path, so it never touches the user's own terminal
 * `claude` sessions. Safe to run at startup: this instance has no children yet.
 */
function sweepOrphanAgents(): void {
  try {
    execFile('pkill', ['-9', '-f', 'claude-agent-sdk-darwin-arm64/claude'], () => {})
  } catch {
    /* best-effort */
  }
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 720,
    minHeight: 480,
    show: false,
    backgroundColor: '#0b0d12',
    title: 'Tesseract',
    icon: appIcon.isEmpty() ? undefined : appIcon,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  mainWindow.on('ready-to-show', () => mainWindow?.show())

  // Drop the reference once the window is gone. Electron leaves `mainWindow`
  // pointing at a destroyed BrowserWindow after 'closed', and any later call on
  // it (or via the registerIpc getter) throws "Object has been destroyed".
  mainWindow.on('closed', () => {
    mainWindow = null
  })

  // Guard the window against closing while a session is mid-task. Prevent the
  // close, ask the user, and only really close if they confirm. This also
  // intercepts the Cmd/Ctrl+Q quit path: cancelling the window close aborts the
  // quit, so we never tear sessions down without asking first.
  mainWindow.on('close', (event) => {
    if (quitConfirmed || !manager?.hasBusySessions()) return
    event.preventDefault()
    const win = mainWindow
    if (!win || win.isDestroyed()) return
    void confirmQuitWhileBusy(win).then((quit) => {
      if (!quit || win.isDestroyed()) return
      quitConfirmed = true
      win.close()
    })
  })

  // ⌘W / Ctrl+W must close the focused pane (or the tab, if it's the last one)
  // — not the window. The default menu's "Close Window" accelerator handles
  // ⌘W natively and would quit before any renderer keydown fires, so cancel it
  // here and forward the intent to the renderer, which owns the pane/tab logic.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.shift || input.alt) return
    if ((input.meta || input.control) && input.key.toLowerCase() === 'w') {
      event.preventDefault()
      mainWindow?.webContents.send(IPC.menuClosePane)
    }
  })

  // Open external links in the user's browser, never in-app.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  // Safety net: a plain <a href> click (no target=_blank) triggers a navigation
  // rather than window.open, which would replace the app. Intercept any attempt
  // to navigate away from the app shell and hand the URL to the OS browser.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const appUrl = process.env['ELECTRON_RENDERER_URL']
    if (appUrl && url.startsWith(appUrl)) return // allow in-app dev navigation
    if (/^https?:|^mailto:/i.test(url)) {
      event.preventDefault()
      void shell.openExternal(url)
    }
  })

  // electron-vite injects the dev server URL in development.
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    void mainWindow.loadURL(devUrl)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// Single-instance lock: a second launch would spawn its own fleet of agent
// subprocesses on top of the first's, compounding resource use. Refuse it and
// just focus the existing window instead.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    // On macOS closing the window leaves the app running, so a second launch can
    // arrive with no live window. Reopen one instead of no-oping — and never
    // touch a destroyed handle, which is what threw here before.
    if (!mainWindow || mainWindow.isDestroyed()) {
      void app.whenReady().then(() => createWindow())
      return
    }
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  })

  app.whenReady().then(() => {
    // Reap any agents orphaned by a previous instance before we start our own.
    sweepOrphanAgents()

    // macOS shows the dock icon from here (the BrowserWindow `icon` is Win/Linux only).
    if (process.platform === 'darwin' && app.dock && !appIcon.isEmpty()) {
      app.dock.setIcon(appIcon)
    }

    manager = registerIpc(() => mainWindow)

    createWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })

    // Tear down every live session's subprocess on quit so nothing is orphaned.
    // But if a session is mid-task, confirm first: Cmd/Ctrl+Q reaches here
    // before any window 'close' fires, so preventing the quit here (and only
    // re-quitting once confirmed) keeps sessions alive until the user decides.
    app.on('before-quit', (event) => {
      if (!quitConfirmed && manager?.hasBusySessions()) {
        event.preventDefault()
        const win = mainWindow
        if (!win || win.isDestroyed()) return
        void confirmQuitWhileBusy(win).then((quit) => {
          if (!quit) return
          quitConfirmed = true
          app.quit()
        })
        return
      }
      void manager?.closeAll()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
