// Claude Code sessions in pseudo-terminals, one per PR, shown in the app's terminal pane.
// A session keeps running when you switch PRs; its recent output is replayed when you come back.

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pty from 'node-pty';
import config from './config.mjs';
import { ghEnv } from './github.mjs';
import { claudeBin, claudeConfigDir } from './shell.mjs';
import { DATA_DIR } from './store.mjs';

const HOME = homedir();
const PROMPT_FILE = join(dirname(fileURLToPath(import.meta.url)), '../prompts/review.md');
const WORK_DIR = join(DATA_DIR, 'work'); // where reviews of repos without a local checkout run
const REPLAY_BYTES = 2 * 1024 * 1024;
// Sessions reopen on their own when you view a PR, so idle ones are closed beyond this many (they resume later).
const MAX_LIVE = config.max_sessions;
const BUSY_MS = 15_000; // output this recent means Claude is working: never close it
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Read-only tools are pre-approved; anything else (including any GitHub write) asks in the terminal.
const REVIEW_TOOLS = [
  'Read', 'Grep', 'Glob',
  'Bash(gh pr view:*)', 'Bash(gh pr diff:*)', 'Bash(gh issue view:*)',
  'Bash(git fetch:*)', 'Bash(git show:*)', 'Bash(git log:*)', 'Bash(git diff:*)',
  `Edit(${DATA_DIR.replace(HOME, '~')}/reviews/**)`,
  ...config.review_tools,
];

// A local checkout is a folder named after the repo in one of config.checkouts. It counts only if its origin is this
// repository, so an unrelated repo with the same name isn't reviewed by mistake.
export function checkoutFor(slug) {
  const name = slug.split('/')[1];
  const remote = new RegExp(`[:/]${slug.replace(/[.]/g, '\\.')}(\\.git)?\\s*$`, 'mi');
  for (const root of config.checkouts) {
    const dir = join(root, name);
    try {
      if (remote.test(readFileSync(join(dir, '.git/config'), 'utf8'))) return dir;
    } catch { /* not here */ }
  }
  return null;
}

// The directory a session was recorded in, which `claude --resume` needs as its cwd to find it.
export async function sessionCwd(id) {
  if (!UUID.test(id || '')) return null;
  const root = join(claudeConfigDir(), 'projects');
  let dirs = [];
  try { dirs = await readdir(root); } catch { return null; }
  for (const d of dirs) {
    const file = join(root, d, `${id}.jsonl`);
    try { await stat(file); } catch { continue; }
    // The first entries carry the cwd; read just the head of a possibly large transcript.
    const fh = await open(file, 'r');
    try {
      const { buffer, bytesRead } = await fh.read(Buffer.alloc(256 * 1024), 0, 256 * 1024, 0);
      const m = buffer.subarray(0, bytesRead).toString('utf8').match(/"cwd":"((?:[^"\\]|\\.)*)"/);
      return m ? JSON.parse(`"${m[1]}"`) : null;
    } finally { await fh.close(); }
  }
  return null;
}

async function reviewPrompt({ slug, number, sha, sessionId, checkout }) {
  const template = await readFile(PROMPT_FILE, 'utf8');
  return template
    .replaceAll('{{slug}}', slug).replaceAll('{{number}}', number).replaceAll('{{sha}}', sha)
    .replaceAll('{{session_id}}', sessionId)
    .replaceAll('{{checkout}}', checkout ? 'You are in its local checkout.' : 'There is no local checkout: review from the diff alone, and note that in a nit if it limited the review.');
}

const terms = new Map(); // key -> {key, pty, buf, clients, sessionId, cwd, kind, exited, exitCode, startedAt}
let onListChange = () => {};
export const setListener = (fn) => { onListChange = fn; };

/** Keys of sessions that printed recently, so Claude is likely mid-turn. */
export const busy = () => [...terms.values()].filter((t) => !t.exited && Date.now() - t.outAt < BUSY_MS).map((t) => t.key);
export const list = () => [...terms.values()].map(({ key, sessionId, kind, exited, exitCode, startedAt }) => ({ key, sessionId, kind, exited, exitCode, startedAt }));
export const get = (key) => terms.get(key);

/**
 * Start Claude for a PR.
 *   mode "review"   a new review session (prev = null), or a re-review continuing prev after new commits
 *   mode "resume"   reopen prev as it is, nothing sent
 * Returns the session id.
 */
export async function start({ key, slug, number, sha, mode, prev, prevSha, cols = 100, rows = 30 }) {
  const existing = terms.get(key);
  if (existing && !existing.exited) return existing.sessionId;

  const checkout = checkoutFor(slug);
  let sessionId, cwd, args;
  if (prev) {
    cwd = (await sessionCwd(prev)) || null;
    if (!cwd) throw new Error('That session\'s transcript is no longer on this Mac.');
    sessionId = prev;
    args = ['--resume', prev];
  } else {
    sessionId = randomUUID();
    cwd = checkout || WORK_DIR;
    args = ['--session-id', sessionId, '--name', `Review ${slug}#${number}`];
  }
  await mkdir(cwd, { recursive: true });
  const prompt = await reviewPrompt({ slug, number, sha, sessionId, checkout });
  // You reach these sessions through the app, so Remote Control (on by default for many) only adds startup notices,
  // such as another process already holding it for a resumed conversation.
  args.push('--settings', JSON.stringify({ remoteControlAtStartup: false }));
  args.push('--append-system-prompt', prompt, '--allowedTools', ...REVIEW_TOOLS);
  if (mode === 'review') {
    args.push('--', prev
      ? `New commits since ${String(prevSha || '').slice(0, 7) || 'your last review'}. Review it again at ${sha.slice(0, 7)}: say whether the earlier concerns were addressed, review what changed, and write the full updated review with fresh ids.`
      : `Review ${slug}#${number} (head ${sha.slice(0, 7)}).`);
  }

  const p = pty.spawn(claudeBin(), args, {
    name: 'xterm-256color', cols, rows, cwd,
    env: { ...ghEnv(), TERM: 'xterm-256color', COLORTERM: 'truecolor' },
  });
  const t = { key, pty: p, buf: '', clients: new Set(), sessionId, cwd, kind: mode, exited: false, exitCode: null, startedAt: new Date().toISOString(), usedAt: Date.now(), outAt: Date.now() };
  terms.set(key, t);
  p.onData((d) => {
    t.buf += d;
    t.outAt = Date.now();
    if (t.buf.length > REPLAY_BYTES) t.buf = t.buf.slice(-REPLAY_BYTES);
    for (const ws of t.clients) ws.send(JSON.stringify({ t: 'out', d }));
  });
  p.onExit(({ exitCode }) => {
    Object.assign(t, { exited: true, exitCode });
    for (const ws of t.clients) ws.send(JSON.stringify({ t: 'exit', code: exitCode }));
    onListChange();
  });
  closeIdle(key);
  onListChange();
  return sessionId;
}

// Close the least recently used sessions nobody is looking at and that aren't mid-answer.
function closeIdle(keep) {
  const live = [...terms.values()].filter((t) => !t.exited);
  if (live.length <= MAX_LIVE) return;
  const idle = live
    .filter((t) => t.key !== keep && !t.clients.size && Date.now() - t.outAt > BUSY_MS)
    .sort((a, b) => a.usedAt - b.usedAt);
  for (const t of idle.slice(0, live.length - MAX_LIVE)) {
    t.pty.kill();
    terms.delete(t.key);
  }
}

export function attach(key, ws) {
  const t = terms.get(key);
  if (!t) { ws.close(4404, 'no terminal'); return; }
  t.clients.add(ws);
  t.usedAt = Date.now();
  // One pty has one size, so with several viewers (two windows) the one used last sets it, as tmux does. Opening the
  // session in another window doesn't count as using it: only typing or focusing does, so a glance from a second
  // window can't rewrap the first one's terminal.
  const own = () => {
    if (t.owner === ws) return;
    t.owner = ws;
    if (ws.size && !t.exited) t.pty.resize(...ws.size);
  };
  ws.send(JSON.stringify({ t: 'replay', d: t.buf, exited: t.exited, code: t.exitCode }));
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (t.exited) return;
    if (m.t === 'in' && typeof m.d === 'string') { own(); t.pty.write(m.d); t.usedAt = Date.now(); }
    else if (m.t === 'focus') own();
    else if (m.t === 'resize' && m.cols > 0 && m.rows > 0) {
      ws.size = [Math.min(m.cols, 500), Math.min(m.rows, 200)];
      if (!t.owner || !t.clients.has(t.owner)) own(); // the only (or first live) viewer sizes it
      else if (t.owner === ws) t.pty.resize(...ws.size);
    }
  });
  ws.on('close', () => {
    t.clients.delete(ws);
    t.usedAt = Date.now();
    if (t.owner === ws) { t.owner = null; const next = [...t.clients].at(-1); if (next?.size && !t.exited) { t.owner = next; t.pty.resize(...next.size); } }
  });
}

export function stop(key) {
  const t = terms.get(key);
  if (t && !t.exited) t.pty.kill();
  terms.delete(key);
  onListChange();
}

export function stopAll() {
  for (const t of terms.values()) if (!t.exited) t.pty.kill();
}
