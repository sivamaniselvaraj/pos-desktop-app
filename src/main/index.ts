import { app, BrowserWindow, Menu } from 'electron';
import { join } from 'path';
import { existsSync, readFileSync } from 'fs';
import { startHttpServer, stopHttpServer } from './api/httpServer';
import { registerIpcHandlers } from './ipcHandlers';
import { startKotReconciliation, stopKotReconciliation } from './kot/kotReconciliation';
import { startMenuCache, stopMenuCache } from './menuCache';
import { initLogging } from './logger/logger.js';
import { startPrinterWatch, stopPrinterWatch } from './printers/printerManager';
import { destroyHtmlPrintWindow } from './printers/helpers/htmlPrintHelper';
import { startUpdateManager, stopUpdateManager } from './updates/updateManager';
import { startOfflineMode, stopOfflineMode } from './offline/offlineManager';
import { startOrderQueue, stopOrderQueue } from './sync/orderQueue';
import { startLiveUpdates, stopLiveUpdates } from './live/liveUpdatesManager';
import { startDesktopAlerts } from './alerts/desktopAlerts';
import { startNotificationHub } from './alerts/notificationHub';
import { IpcChannels } from '../shared/ipc';

// First thing: copy every console line into the log file (see logger.ts), so
// problems at a restaurant can be read from %APPDATA%\Virunthagam POS\logs.
initLogging();

/**
 * Where .env.local lives depends on dev vs packaged:
 *  - Dev: app.getAppPath() resolves to the project root (next to
 *    package.json) — correct, that's where a developer's .env.local sits.
 *  - Packaged: app.getAppPath() resolves INSIDE the read-only app.asar
 *    archive, which never contains .env.local (a secrets file that must
 *    never be bundled into the distributed app). Using that path silently
 *    finds nothing. Use the per-OS user data directory instead — the same
 *    writable, non-privileged location already used for the encrypted auth
 *    session and local printer settings.
 *
 *    Windows: %APPDATA%\Virunthagam POS\.env.local
 *    macOS:   ~/Library/Application Support/Virunthagam POS/.env.local
 *    Linux:   ~/.config/Virunthagam POS/.env.local
 */
function resolveEnvPath(): string {
  const dir = app.isPackaged ? app.getPath('userData') : app.getAppPath();
  return join(dir, '.env.local');
}

// Minimal .env.local loader (avoids an extra dependency).
function loadEnv(): void {
  const envPath = resolveEnvPath();
  console.log(`Loading config from: ${envPath}`);

  if (!existsSync(envPath)) {
    console.warn(
      `.env.local not found at ${envPath} — using defaults/environment variables only. ` +
        (app.isPackaged
          ? 'For a packaged/installed build, place .env.local in the app data folder shown above.'
          : ''),
    );
    return;
  }

  let content: string;
  try {
    content = readFileSync(envPath, 'utf8');
  } catch (err) {
    // Surface real read failures (permissions, locked file, etc.) instead of
    // silently continuing with no config, which looks identical to "file
    // doesn't exist" and is much harder to diagnose.
    console.error(`Found ${envPath} but could not read it:`, err);
    return;
  }

  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx === -1) continue;
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim();
    // `key in process.env` checks KEY PRESENCE, not whether it holds a real
    // value — if some other source (OS/shell, a launcher script, an empty
    // exported placeholder) already put an EMPTY string there, `in` is still
    // true and this would silently refuse to fill it from .env.local,
    // leaving config.ts's getters reading '' forever regardless of what
    // .env.local actually says. Check truthiness instead: an OS env var only
    // wins if it actually has a value; empty/missing both defer to the file.
    if (!process.env[key]) process.env[key] = value;
  }
}

let mainWindow: BrowserWindow | null = null;
const isDev = process.env.NODE_ENV === 'development';

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'Virunthagam POS',
    icon: join(__dirname, 'assets/icons/icon.ico'), 
        // No File/Edit/View/Window/Help menu bar — Menu.setApplicationMenu(null)
    // below removes it entirely, this is a Windows/Linux-only backstop in
    // case something ever re-adds a default menu (falls back to "hidden
    // until Alt is pressed" rather than always-visible, which is still far
    // closer to "no menu" than the default). The native title bar itself
    // (minimize/maximize/close) is untouched — this only affects the menu
    // bar underneath it, not the window frame.
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // preload is bundled (esbuild), so it needs no local requires
    },
  });

  if (isDev) {
    mainWindow.loadURL('http://localhost:5173');
    mainWindow.webContents.openDevTools();
  } else {
    mainWindow.loadFile(join(__dirname, '../../renderer/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
    // The hidden HTML print window (htmlPrint.ts) is a window too; close it so
    // 'window-all-closed' fires and the app quits as before.
    destroyHtmlPrintWindow();
  });
}

// One desktop app per machine. A second copy would fail to take the API port, so phones
// would keep talking to the FIRST copy while the pairing code was created in the second,
// and every pairing would fail with "code expired or already used". The second copy
// quits and the first one is brought to the front.
if (!app.requestSingleInstanceLock()) {
  console.error('Another copy of the app is already running. Closing this one.');
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

app.whenReady().then(async () => {
  if (!app.hasSingleInstanceLock()) return;
  loadEnv();

  // Removes File/Edit/View/Window/Help entirely on Windows/Linux — no menu
  // bar, and nothing for Alt to reveal either (autoHideMenuBar on the
  // BrowserWindow above only hides-until-Alt; this removes it outright).
  // On macOS the OS always requires a minimal application menu (app name +
  // Quit/Hide) — that's an OS-level constraint Electron can't override, not
  // a gap in this approach. It does still strip Electron's default
  // File/Edit/View/Window/Help additions there too. The native title bar
  // (minimize/maximize/close) is a separate thing entirely and is untouched
  // by this — those stay because `frame` was never set to false.
  Menu.setApplicationMenu(null);

  // Load settings from DB or local config
  const { loadSettings } = await import('./settings/settingsManager.js');
  await loadSettings();

  registerIpcHandlers(() => mainWindow);

  // Offline mode (docs/OFFLINE_MODE.md): opens the local database, starts the
  // 5 s health check and keeps this computer's copy of the outlet's data.
  // Before the menu cache, so a start without internet reads the saved menu.
  startOfflineMode(() => mainWindow);

  try {
    await startHttpServer();
  } catch (err) {
    console.error('Failed to start HTTP server:', err);
  }

  // Runs once now, then every 30s — catches any order whose KOT never made
  // it to the printer because the app was down when it should have fired.
  // See kotReconciliation.ts for the full design and its constraints.
  startKotReconciliation();

  // Order queue (docs/ORDER_QUEUE.md): new orders are saved on this computer first and
  // sent one at a time with a request id; this sends what an earlier run left behind.
  startOrderQueue(() => mainWindow);

  // Populates the in-memory menu cache now, then refreshes every 5 minutes.
  // See menuCache.ts.
  startMenuCache();

  createWindow();

  // Desktop alerts (docs/DESKTOP_ALERTS.md): new phone orders, KOTs that did not
  // print, late orders. The order watch is the phone notifications' own read;
  // started here too so it runs even if the phone API could not start.
  startDesktopAlerts(() => mainWindow);
  startNotificationHub();

  // Live updates (docs/LIVE_UPDATES.md): screens and phones reload when this
  // outlet's orders or tables change, here or on another computer.
  startLiveUpdates(() => mainWindow);

  // Tell the UI when the printer list changes (checked every 60 s, cached in
  // between). Replaces the status bar polling getPrinters() every 10 s.
  startPrinterWatch((printers) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IpcChannels.PRINTER_STATUS, printers);
    }
  });

  // App updates: checks a minute after start, then every 4 hours; downloads in
  // the background and installs only when the cashier presses Install now.
  startUpdateManager(() => mainWindow);

  app.on('activate', () => {
    if (!mainWindow) createWindow(); // not getAllWindows(): the hidden print window may exist
  });
});

app.on('window-all-closed', () => {
  stopHttpServer();
  stopKotReconciliation();
  stopOrderQueue();
  stopMenuCache();
  stopPrinterWatch();
  stopUpdateManager();
  stopOfflineMode();
  stopLiveUpdates();
  if (process.platform !== 'darwin') app.quit();
});
