// Settings from ~/.pr-queue/config.json, read once at start (Restart Server applies a change). A file rather than
// environment variables because an app opened from the Dock never sees the shell's environment.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DATA_DIR } from './store.mjs';

const HOME = homedir();

const DEFAULTS = {
  // Only PRs in these GitHub organizations or users; empty means every PR requesting your review.
  orgs: [],
  // Folders holding local checkouts, searched one level deep for a folder named after the repo.
  checkouts: ['Dev', 'dev', 'Developer', 'code', 'Code', 'src', 'Projects', 'projects', 'repos', 'workspace', 'github'].map((d) => join(HOME, d)),
  refresh_minutes: 5,
  summary_model: 'sonnet',
  max_sessions: 4,
  // Tools pre-approved in review sessions on top of the read-only set, e.g. an issue tracker's read tools.
  review_tools: [],
  // A label added along with the approval that completes a PR's review, in repos that have it. Null: never.
  approved_label: null,
  // A label shown on cards when a PR has it (e.g. a separate product sign-off). Null: none.
  feature_label: null,
};

function load() {
  let file = {};
  try { file = JSON.parse(readFileSync(join(DATA_DIR, 'config.json'), 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') console.error(`config.json ignored: ${e.message}`);
  }
  const config = { ...DEFAULTS };
  for (const [key, value] of Object.entries(file)) {
    if (!(key in DEFAULTS)) { console.error(`config.json: unknown setting "${key}"`); continue; }
    const want = DEFAULTS[key] === null ? 'string' : Array.isArray(DEFAULTS[key]) ? 'array' : typeof DEFAULTS[key];
    const got = Array.isArray(value) ? 'array' : typeof value;
    if (value === null ? DEFAULTS[key] !== null : got !== want) { console.error(`config.json: "${key}" should be a ${want}`); continue; }
    config[key] = key === 'checkouts' ? value.map((p) => p.replace(/^~(?=\/|$)/, HOME)) : value;
  }
  return Object.freeze(config);
}

export default load();
