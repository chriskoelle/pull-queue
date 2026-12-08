// The queue's data lives in plain JSON files so any Claude session can read and write it with ordinary
// file tools (the pr-queue-sync skill does), and the server pushes a change event whenever one changes.
//
//   ~/.pr-queue/snapshot.json            the queue, rebuilt from GitHub by refresh.mjs
//   ~/.pr-queue/summaries/<repo>_<n>.json one-line summaries per head commit (summarize.mjs)
//   ~/.pr-queue/reviews/<repo>_<n>.json  a saved review per PR (review sessions, the sync skill)
//   ~/.pr-queue/state.json               this app's own state: overrides, acted, sessions, last_seen_at
//   ~/.pr-queue/config.json              settings (config.mjs)

import { watch } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DATA_DIR = process.env.PR_QUEUE_HOME || join(homedir(), '.pr-queue');
export const REVIEWS_DIR = join(DATA_DIR, 'reviews');
const SNAPSHOT = join(DATA_DIR, 'snapshot.json');
const STATE = join(DATA_DIR, 'state.json');

export const reviewPath = (key) => join(REVIEWS_DIR, `${key.replace('#', '_')}.json`);

async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch { return fallback; }
}

// Write to a temp file and rename, so a reader (or the file watcher) never sees half a file.
async function writeJson(path, data) {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`);
  await rename(tmp, path);
}

// The folder holds the server's token and saved reviews of private code: owner only.
export async function init() {
  await mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
  await chmod(DATA_DIR, 0o700);
  await mkdir(REVIEWS_DIR, { recursive: true });
}

export const readSnapshot = () => readJson(SNAPSHOT, null);
export const writeSnapshot = (snap) => writeJson(SNAPSHOT, snap);

// PRs that recently left the queue, kept apart from snapshot.json (which other writers may replace).
const DONE = join(DATA_DIR, 'done.json');
export const readDone = () => readJson(DONE, []);
export const writeDone = (list) => writeJson(DONE, list);

export async function readReviews() {
  let names = [];
  try { names = await readdir(REVIEWS_DIR); } catch { return []; }
  const docs = await Promise.all(names.filter((n) => n.endsWith('.json')).map((n) => readJson(join(REVIEWS_DIR, n), null)));
  return docs.filter((d) => d && typeof d.key === 'string');
}

export const readReview = (key) => readJson(reviewPath(key), null);
export const writeReview = (key, doc) => writeJson(reviewPath(key), { ...doc, key });

const EMPTY_STATE = { overrides: {}, acted: {}, sessions: {}, added: {}, last_seen_at: null };
export const readState = async () => ({ ...EMPTY_STATE, ...(await readJson(STATE, {})) });

// State writes are serialized so two quick clicks can't interleave a read-modify-write.
let chain = Promise.resolve();
export function updateState(fn) {
  const run = chain.then(async () => {
    const next = fn(await readState()) ?? undefined;
    if (next) await writeJson(STATE, next);
    return next;
  });
  chain = run.catch(() => {});
  return run;
}

// One debounced callback for any change under the data dir (fs.watch is recursive on macOS).
export function onChange(cb) {
  let timer = null;
  const w = watch(DATA_DIR, { recursive: true }, (_event, name) => {
    if (String(name || '').endsWith('.tmp')) return;
    clearTimeout(timer);
    timer = setTimeout(cb, 150);
  });
  return () => w.close();
}
