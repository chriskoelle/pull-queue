#!/usr/bin/env node
// Local server for Pull Queue, the PR review queue: serves the app, reads the queue's JSON files, acts on GitHub on your
// click, and runs Claude Code sessions in terminals the page attaches to over WebSockets.
//
// It can run commands, so it only answers on 127.0.0.1, checks the Host header (DNS rebinding) and Origin
// (other sites), and wants a per-install token on every API call and socket.

import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import config from './config.mjs';
import * as github from './github.mjs';
import * as refresh from './refresh.mjs';
import * as store from './store.mjs';
import * as summarize from './summarize.mjs';
import * as terminals from './terminals.mjs';

const REFRESH_EVERY_MS = config.refresh_minutes * 60_000;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 4777);
const STARTED_AT = new Date().toISOString();
const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ORIGINS = new Set([...HOSTS].map((h) => `http://${h}`));
const STATIC = {
  '/': join(ROOT, 'public/index.html'),
};
const MOUNTS = [
  ['/static/', join(ROOT, 'public')],
  ['/vendor/xterm/', join(ROOT, 'node_modules/@xterm/xterm')],
  ['/vendor/addon-fit/', join(ROOT, 'node_modules/@xterm/addon-fit')],
  ['/vendor/addon-web-links/', join(ROOT, 'node_modules/@xterm/addon-web-links')],
  ['/vendor/addon-webgl/', join(ROOT, 'node_modules/@xterm/addon-webgl')],
  ['/vendor/hljs/', join(ROOT, 'node_modules/@highlightjs/cdn-assets')],
];
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.map': 'application/json' };

async function loadToken() {
  const file = join(store.DATA_DIR, 'token');
  try { return (await readFile(file, 'utf8')).trim(); } catch { /* first run */ }
  const token = randomBytes(24).toString('hex');
  await writeFile(file, `${token}\n`, { mode: 0o600 });
  await chmod(file, 0o600);
  return token;
}

await store.init();
const TOKEN = await loadToken();
const tokenOk = (t) => typeof t === 'string' && t.length === TOKEN.length && timingSafeEqual(Buffer.from(t), Buffer.from(TOKEN));

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

async function serveFile(res, path) {
  try {
    if (!(await stat(path)).isFile()) throw new Error('not a file');
  } catch { return send(res, 404, 'Not found', 'text/plain'); }
  res.writeHead(200, {
    'content-type': TYPES[extname(path)] || 'application/octet-stream',
    'cache-control': 'no-cache',
    // The page loads nothing from elsewhere; the socket is same-origin.
    'content-security-policy': `default-src 'self'; connect-src 'self' ws://127.0.0.1:${PORT} ws://localhost:${PORT}; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'`,
  });
  createReadStream(path).pipe(res);
}

async function body(req) {
  if (!/^application\/json\b/.test(req.headers['content-type'] || '')) throw Object.assign(new Error('JSON only'), { status: 415 });
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw Object.assign(new Error('too large'), { status: 413 });
  }
  return raw ? JSON.parse(raw) : {};
}

const cardFor = (snapshot, done, key) => [...(snapshot?.prs || []), ...(done || [])].find((c) => c.key === key) || null;

async function fullState() {
  const [snapshot, done, reviews, state] = await Promise.all([store.readSnapshot(), store.readDone(), store.readReviews(), store.readState()]);
  return { snapshot, done, reviews, state, terminals: terminals.list(), refresh: { ...refresh.getStatus(), summarizing: summarize.pending().length, next_at: new Date(nextRefreshAt).toISOString() } };
}

// A PR to add to the queue yourself: a GitHub link, owner/repo#123, or repo#123 when the queue (or config.orgs)
// says whose repo that is.
async function parseRef(ref) {
  const text = String(ref || '').trim();
  let m = text.match(/^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/) || text.match(/^([\w.-]+\/[\w.-]+)#(\d+)$/);
  if (m) return github.validatePr(m[1], m[2]);
  m = text.match(/^([\w.-]+)#(\d+)$/);
  if (!m) throw Object.assign(new Error('Paste a pull request link, or owner/repo#123.'), { status: 400 });
  const [snapshot, done] = await Promise.all([store.readSnapshot(), store.readDone()]);
  const owners = new Set([...(snapshot?.prs || []), ...done].filter((c) => c.repo === m[1] && c.slug).map((c) => c.slug.split('/')[0]));
  if (!owners.size && config.orgs.length === 1) owners.add(config.orgs[0]);
  if (owners.size !== 1) throw Object.assign(new Error(`Which owner's ${m[1]}? Use owner/repo#123.`), { status: 400 });
  return github.validatePr(`${[...owners][0]}/${m[1]}`, m[2]);
}

async function addPr(ref) {
  const { slug, number } = await parseRef(ref);
  const key = `${slug.split('/')[1]}#${number}`;
  const snapshot = await store.readSnapshot();
  if ((snapshot?.prs || []).some((c) => c.key === key)) return { key, already: true };
  const head = await github.prHead(slug, number);
  if (head.state !== 'OPEN') throw Object.assign(new Error(`${slug}#${number} is ${head.state.toLowerCase()}.`), { status: 400 });
  const now = new Date().toISOString();
  await store.updateState((s) => {
    const acted = { ...s.acted };
    delete acted[key];
    return { ...s, acted, added: { ...s.added, [key]: { slug, number: Number(number), at: now } } };
  });
  // A refresh already under way read the state before this; run another if it missed the PR.
  const inQueue = async () => ((await store.readSnapshot())?.prs || []).some((c) => c.key === key);
  await refresh.refresh().catch(() => {});
  if (!(await inQueue())) await refresh.refresh().catch(() => {});
  broadcast();
  return { key };
}

const api = {
  'GET /api/state': () => fullState(),

  // Refresh now (the page asks on focus and from its Refresh button); errors land in the status, not here.
  async 'POST /api/refresh'() {
    refresh.refresh().catch(() => {}).finally(broadcast);
    broadcast();
    return { ok: true };
  },

  async 'POST /api/state'(req) {
    const { op, key, on, ref } = await body(req);
    if (op === 'seen') {
      // The baseline for "new since your last visit" is the previous visit's time, returned before it moves.
      let previous = null;
      await store.updateState((s) => { previous = s.last_seen_at; return { ...s, last_seen_at: new Date().toISOString() }; });
      return { previous };
    }
    if (op === 'override' && typeof key === 'string') {
      await store.updateState((s) => {
        const overrides = { ...s.overrides };
        if (on) overrides[key] = true; else delete overrides[key];
        return { ...s, overrides };
      });
      return { ok: true };
    }
    if (op === 'add') return addPr(ref);
    if (op === 'remove' && typeof key === 'string') {
      const now = new Date().toISOString();
      await store.updateState((s) => {
        const added = { ...s.added };
        delete added[key];
        return { ...s, added, acted: { ...s.acted, [key]: { action: 'remove', at: now } } };
      });
      refreshNow();
      return { ok: true };
    }
    throw Object.assign(new Error('unknown op'), { status: 400 });
  },

  // [{key, act: approve|remove-me, texts: [...]}]: each PR's actions run in order; its first decides "acted".
  async 'POST /api/actions'(req) {
    const { items } = await body(req);
    if (!Array.isArray(items) || !items.length) throw Object.assign(new Error('items required'), { status: 400 });
    const flat = items.flatMap((it) => it.texts || []);
    const results = await github.applyActions(flat);
    const byKey = {};
    let i = 0;
    for (const it of items) byKey[it.key] = results.slice(i, (i += it.texts.length));
    const now = new Date().toISOString();
    await store.updateState((s) => {
      const acted = { ...s.acted };
      for (const it of items) if (byKey[it.key][0]?.status === 'done') acted[it.key] = { action: it.act, at: now };
      return { ...s, acted };
    });
    return { results: byKey };
  },

  async 'GET /api/pr'(_req, url) {
    return github.prInfo(url.searchParams.get('repo'), url.searchParams.get('number'));
  },

  async 'GET /api/diff'(_req, url) {
    return github.prDiff(url.searchParams.get('repo'), url.searchParams.get('number'));
  },

  async 'POST /api/terminal'(req) {
    const { key, mode, cols, rows } = await body(req);
    if (!['review', 'resume'].includes(mode)) throw Object.assign(new Error('mode must be review or resume'), { status: 400 });
    const [snapshot, done, review, state] = await Promise.all([store.readSnapshot(), store.readDone(), store.readReview(String(key)), store.readState()]);
    const card = cardFor(snapshot, done, key);
    if (!card) throw Object.assign(new Error('That PR is not in the queue.'), { status: 404 });
    // Cards from before slugs were stored still have their URL.
    const slug = card.slug || new URL(card.url).pathname.split('/').slice(1, 3).join('/');
    const { number } = github.validatePr(slug, card.number);
    const head = await github.prHead(slug, number);
    if (mode === 'review' && head.state !== 'OPEN') throw new Error(`PR is ${head.state.toLowerCase()}`);
    // The PR's session: the one this app last started, else the one a saved review names.
    const known = [state.sessions?.[key]?.session_id, review?.session_id, card?.review?.session_id].filter(Boolean);
    let prev = null;
    for (const id of known) if (await terminals.sessionCwd(id)) { prev = id; break; }
    if (mode === 'resume' && !prev) throw new Error('This PR has no review session on this Mac yet.');
    const prevSha = review?.sha || card?.review?.sha;
    // Same head as the last review: a new review would repeat it, so reopen the session instead.
    const effective = mode === 'review' && prev && prevSha && head.headRefOid.startsWith(prevSha.slice(0, 7)) ? 'resume' : mode;
    const sessionId = await terminals.start({ key, slug, number, sha: head.headRefOid, mode: effective, prev, prevSha, cols, rows });
    await store.updateState((s) => ({ ...s, sessions: { ...s.sessions, [key]: { session_id: sessionId, at: new Date().toISOString() } } }));
    return { key, sessionId, mode: effective };
  },

  async 'DELETE /api/terminal'(_req, url) {
    terminals.stop(url.searchParams.get('key'));
    return { ok: true };
  },

  // The same session in the Claude desktop app (claude://resume is undocumented but brings a CLI session in).
  async 'POST /api/open-desktop'(req) {
    const { sessionId } = await body(req);
    if (!(await terminals.sessionCwd(sessionId))) throw new Error('No such session on this Mac.');
    await new Promise((resolve, reject) => execFile('/usr/bin/open', [`claude://resume?session=${sessionId}`], (e) => (e ? reject(e) : resolve())));
    return { ok: true };
  },

  // The desktop app checks this to reuse a running server, and uses the pid to restart it.
  'GET /api/health': async () => ({ ok: true, pid: process.pid, started_at: STARTED_AT, busy: terminals.busy() }),
};

const server = createServer(async (req, res) => {
  if (!HOSTS.has(req.headers.host)) return send(res, 421, 'Wrong host', 'text/plain');
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname.startsWith('/api/')) {
      if (!tokenOk(req.headers['x-token'])) return send(res, 401, { error: 'bad token' });
      const origin = req.headers.origin;
      if (origin && !ORIGINS.has(origin)) return send(res, 403, { error: 'bad origin' });
      const handler = api[`${req.method} ${url.pathname}`];
      if (!handler) return send(res, 404, { error: 'not found' });
      return send(res, 200, await handler(req, url));
    }
    if (req.method !== 'GET') return send(res, 405, 'Method not allowed', 'text/plain');
    if (STATIC[url.pathname]) return serveFile(res, STATIC[url.pathname]);
    for (const [prefix, dir] of MOUNTS) {
      if (!url.pathname.startsWith(prefix)) continue;
      const path = normalize(join(dir, decodeURIComponent(url.pathname.slice(prefix.length))));
      if (!path.startsWith(`${dir}/`)) break;
      return serveFile(res, path);
    }
    return send(res, 404, 'Not found', 'text/plain');
  } catch (e) {
    if (!res.headersSent) send(res, e.status || 500, { error: e.message || String(e) });
  }
});

// Sockets: /ws pushes "changed" when the data or terminals change; /ws/term attaches to one PR's terminal.
const events = new WebSocketServer({ noServer: true });
const terms = new WebSocketServer({ noServer: true });
const broadcast = () => { for (const ws of events.clients) ws.send('{"t":"changed"}'); };
store.onChange(broadcast);
summarize.setListener(() => refresh.applySummaries().catch((e) => console.error(`applying summaries: ${e.message}`)));
const refreshNow = () => refresh.refresh().catch((e) => console.error(`refresh failed: ${e.message}`)).finally(broadcast);
let nextRefreshAt = Date.now() + REFRESH_EVERY_MS;
setInterval(() => { nextRefreshAt = Date.now() + REFRESH_EVERY_MS; refreshNow(); }, REFRESH_EVERY_MS).unref();
terminals.setListener(broadcast);

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const ok = HOSTS.has(req.headers.host) && ORIGINS.has(req.headers.origin) && tokenOk(url.searchParams.get('token'));
  if (!ok) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return; }
  if (url.pathname === '/ws') events.handleUpgrade(req, socket, head, (ws) => events.emit('connection', ws));
  else if (url.pathname === '/ws/term') terms.handleUpgrade(req, socket, head, (ws) => terminals.attach(url.searchParams.get('key'), ws));
  else socket.destroy();
});

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { terminals.stopAll(); process.exit(0); });

server.listen(PORT, '127.0.0.1', () => {
  const link = `http://127.0.0.1:${PORT}/?t=${TOKEN}`;
  refreshNow();
  console.log(`PR queue on http://127.0.0.1:${PORT} (data in ${store.DATA_DIR})`);
  if (process.argv.includes('--open')) execFile('/usr/bin/open', [link]);
  // Only to a terminal: the link carries the token, and a log file is readable more widely than ~/.pr-queue/token.
  else if (process.stdout.isTTY) console.log(`Open: ${link}`);
});
