// The desktop app: a window onto the local server.
//
// The app doesn't own the server. It reuses one that's already running, or starts it as a detached background
// process, so quitting or reloading the app leaves the Claude sessions running. The server also runs under the
// system Node rather than Electron's, so node-pty needs no rebuild for Electron.

import { app, BrowserWindow, dialog, Menu, shell } from 'electron';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The packaged app holds only this file and build.json; it runs the server (and serves the page) from the checkout
// it was built from, so a code change needs only Restart Server, not a rebuild.
const HERE = dirname(fileURLToPath(import.meta.url));
const builtFrom = () => { try { return JSON.parse(readFileSync(join(HERE, 'build.json'), 'utf8')).root; } catch { return null; } };
const ROOT = process.env.PR_QUEUE_ROOT || (app.isPackaged ? builtFrom() : null) || join(HERE, '..');
const DATA_DIR = process.env.PR_QUEUE_HOME || join(homedir(), '.pr-queue');
const PORT = Number(process.env.PORT || 4777);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const WINDOW_FILE = join(DATA_DIR, 'window.json');
const LOG_FILE = join(DATA_DIR, 'server.log');

app.setName('Pull Queue');

const readToken = () => { try { return readFileSync(join(DATA_DIR, 'token'), 'utf8').trim(); } catch { return null; } };

async function health() {
  const token = readToken();
  if (!token) return null;
  try {
    const res = await fetch(`${ORIGIN}/api/health`, { headers: { 'x-token': token }, signal: AbortSignal.timeout(3000) });
    return res.ok ? await res.json() : null;
  } catch { return null; }
}

// A Dock launch has no shell PATH, so ask the user's shell where Node is (mise, nvm and Homebrew all set it up
// there). Version managers often hook only interactive shells, and a login shell alone can find an older system
// Node first, so try the interactive one first, from the checkout so .node-version applies, and skip anything older
// than the server needs.
const MIN_NODE = 22;

function nodeBin() {
  if (process.env.PR_QUEUE_NODE) return process.env.PR_QUEUE_NODE;
  const candidates = [];
  for (const flags of ['-ilc', '-lc']) {
    try {
      candidates.push(execFileSync(process.env.SHELL || '/bin/zsh', [flags, 'command -v node'], { cwd: ROOT, encoding: 'utf8', timeout: 10_000 }).trim().split('\n').at(-1));
    } catch { /* try the next */ }
  }
  candidates.push('/opt/homebrew/bin/node', '/usr/local/bin/node');
  return candidates.find((bin) => bin && existsSync(bin) && nodeMajor(bin) >= MIN_NODE) || 'node';
}

function nodeMajor(bin) {
  try {
    return Number(execFileSync(bin, ['-p', 'process.versions.node.split(".")[0]'], { encoding: 'utf8', timeout: 10_000 }).trim());
  } catch {
    return 0;
  }
}

function spawnServer() {
  mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const log = openSync(LOG_FILE, 'a');
  const child = spawn(nodeBin(), [join(ROOT, 'server/index.mjs')], { cwd: ROOT, detached: true, stdio: ['ignore', log, log], env: process.env });
  child.unref();
}

async function waitFor(check, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const v = await check();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

async function ensureServer() {
  if (await health()) return true;
  spawnServer();
  return !!(await waitFor(health, 20_000));
}

async function restartServer() {
  // Idle sessions resume when you next view their PR, so only a session that's mid-turn has anything to lose.
  const busy = (await health())?.busy || [];
  if (busy.length) {
    const { response } = await dialog.showMessageBox({
      type: 'warning', buttons: ['Restart', 'Cancel'], defaultId: 1, cancelId: 1,
      message: `Claude is still working on ${busy.join(', ')}. Restart anyway?`,
      detail: 'Restarting ends that turn. The session resumes when you view the PR again.',
    });
    if (response !== 0) return;
  }
  const h = await health();
  if (h?.pid) {
    try { process.kill(h.pid, 'SIGTERM'); } catch { /* already gone */ }
    await waitFor(async () => !(await health()), 10_000);
  }
  if (await ensureServer()) win?.loadURL(appUrl());
  else serverFailed();
}

const appUrl = () => `${ORIGIN}/?t=${readToken()}`;

function serverFailed() {
  dialog.showErrorBox('Pull Queue', `The server didn't start. Its log is in ${LOG_FILE}.`);
}

// ---- Window
let win = null;

function savedBounds() {
  try { return JSON.parse(readFileSync(WINDOW_FILE, 'utf8')); } catch { return { width: 1600, height: 1000 }; }
}

function createWindow() {
  const b = savedBounds();
  win = new BrowserWindow({
    ...b, minWidth: 1100, minHeight: 600,
    title: 'Pull Queue',
    backgroundColor: '#1a1a19',
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  if (b.maximized) win.maximize();
  win.once('ready-to-show', () => win.show());

  // Links (GitHub, tickets) open in the browser; the window only ever shows the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url) && !url.startsWith(ORIGIN)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith(ORIGIN)) return;
    e.preventDefault();
    if (/^https?:/.test(url)) shell.openExternal(url);
  });

  win.on('close', () => {
    const maximized = win.isMaximized();
    writeFileSync(WINDOW_FILE, JSON.stringify({ ...(maximized ? savedBounds() : win.getBounds()), maximized }));
  });
  win.on('closed', () => { win = null; });
  win.loadURL(appUrl());
}

// No Undo/Redo or Force Reload items: ⌘Z and ⌘⇧R belong to the page (undo an action, refresh the queue).
function buildMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { label: 'Restart Server', click: restartServer },
        { label: 'Show Server Log', click: () => shell.openPath(LOG_FILE) },
        { type: 'separator' },
        { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { label: 'Edit', submenu: [{ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    {
      label: 'View',
      submenu: [
        { role: 'reload' }, { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ]));
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(async () => {
    buildMenu();
    if (!app.isPackaged) app.dock?.setIcon(join(ROOT, 'electron/icon.png')); // the .app has it in its bundle
    if (!existsSync(join(ROOT, 'server/index.mjs'))) {
      dialog.showErrorBox('Pull Queue', `No checkout at ${ROOT}. Rebuild the app from the checkout (npm run package), or set PR_QUEUE_ROOT.`);
      app.quit();
      return;
    }
    if (!(await ensureServer())) { serverFailed(); app.quit(); return; }
    createWindow();
  });
  // A Mac app stays open with no windows; the Dock icon brings the window back.
  app.on('activate', () => { if (!win) createWindow(); });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
