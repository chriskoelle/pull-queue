// GitHub through the user's own gh login. Actions run only from a click in the app.
//
// Actions are short strings:
//   "approve acme/storefront#418 @a1b2c3d"  approve, only if the head commit still starts with that sha
//   "remove-me acme/storefront#418"         drop you as a requested reviewer
//   "label acme/storefront#418"             add config.approved_label (skipped where the repo has no such label)

import { execFile } from 'node:child_process';
import { join } from 'node:path';
import config from './config.mjs';
import { childPath, shellVar, which } from './shell.mjs';

const LABEL = config.approved_label;
const SLUG = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const ACTION = /^(approve|remove-me|label) ([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})#(\d{1,7})(?: @([0-9a-f]{7,40}))?$/;
export const MAX_ACTIONS = 25;
const AUTH_HINT = 'gh login expired: run `env -u GITHUB_TOKEN gh auth login -h github.com`, then try again.';

// gh's config location (GH_CONFIG_DIR, or XDG_CONFIG_HOME/gh) may be set only in the login shell; without it gh
// falls back to ~/.config/gh, which can hold a different or stale login.
export function ghEnv() {
  const xdg = shellVar('XDG_CONFIG_HOME');
  const dir = shellVar('GH_CONFIG_DIR') || (xdg ? join(xdg, 'gh') : undefined); // undefined: gh's own default
  return { ...process.env, ...(dir ? { GH_CONFIG_DIR: dir } : {}), PATH: childPath() };
}

export function gh(args, { timeout = 30_000, maxBuffer = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(which('gh'), args, { timeout, maxBuffer, env: ghEnv() }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const msg = stderr.trim() || err.message;
      reject(new Error(/Bad credentials|401/.test(msg) ? AUTH_HINT : msg));
    });
  });
}

const ghJson = async (args) => JSON.parse(await gh(args));

let login;
const myLogin = async () => (login ??= (await gh(['api', 'user', '-q', '.login'])).trim());

/** `slug` is owner/name. */
export function validatePr(slug, number) {
  if (typeof slug !== 'string' || !SLUG.test(slug)) throw new Error('repo must be owner/name');
  const n = Number(number);
  if (!Number.isInteger(n) || n < 1) throw new Error('number must be a positive integer');
  return { slug, number: String(n) };
}

const prView = (slug, number, fields) => ghJson(['pr', 'view', number, '-R', slug, '--json', fields]);

export const prHead = async (slug, number) => {
  const { number: n } = validatePr(slug, number);
  return prView(slug, n, 'state,headRefOid');
};

// The diff is cached per head sha: it can't change without the sha changing.
const diffs = new Map();
export async function prDiff(slug, number) {
  const { number: n } = validatePr(slug, number);
  const { headRefOid: sha } = await prView(slug, n, 'headRefOid');
  const key = `${slug}#${n}@${sha}`;
  if (!diffs.has(key)) {
    diffs.set(key, gh(['pr', 'diff', n, '-R', slug], { timeout: 60_000 }).catch((e) => { diffs.delete(key); throw e; }));
    if (diffs.size > 50) diffs.delete(diffs.keys().next().value);
  }
  return { sha, diff: await diffs.get(key) };
}

// The PR's description as GitHub renders (and sanitizes) it, plus the facts the PR column shows.
export async function prInfo(slug, number) {
  const { number: n } = validatePr(slug, number);
  const pr = await ghJson(['api', `repos/${slug}/pulls/${n}`, '-H', 'Accept: application/vnd.github.html+json']);
  return {
    title: pr.title, url: pr.html_url, state: pr.state, draft: pr.draft, merged: pr.merged,
    author: pr.user?.login, base: pr.base?.ref, head: pr.head?.ref, head_sha: pr.head?.sha,
    created_at: pr.created_at, updated_at: pr.updated_at,
    body_html: pr.body_html || '',
  };
}

const perform = {
  async approve({ slug, number, sha }) {
    if (!sha) return ['failed', 'approve needs the head sha you reviewed'];
    const pr = await prView(slug, number, 'state,headRefOid');
    if (pr.state !== 'OPEN') return ['skipped', `PR is ${pr.state.toLowerCase()}`];
    if (!pr.headRefOid.startsWith(sha)) return ['skipped', `new commits since you looked (now ${pr.headRefOid.slice(0, 7)})`];

    await gh(['pr', 'review', number, '-R', slug, '--approve']);
    const me = await myLogin();
    const reviews = await ghJson(['api', `repos/${slug}/pulls/${number}/reviews`, '--paginate', '--slurp']);
    const mine = reviews.flat().filter((r) => r.user?.login === me && r.state !== 'PENDING').at(-1);
    return mine?.state === 'APPROVED' && mine.commit_id === pr.headRefOid
      ? ['done', `approved at ${pr.headRefOid.slice(0, 7)}`]
      : ['failed', 'approval did not show up on the PR'];
  },

  async 'remove-me'({ slug, number }) {
    const me = await myLogin();
    const requested = async () => (await prView(slug, number, 'reviewRequests')).reviewRequests.some((r) => r.login === me);
    if (!(await requested())) return ['skipped', 'you were not a requested reviewer'];
    // `--remove-reviewer @me` exits 0 but leaves the request in place; it needs the login.
    await gh(['pr', 'edit', number, '-R', slug, '--remove-reviewer', me]);
    return (await requested()) ? ['failed', 'still requested after removal'] : ['done', 'removed you as reviewer'];
  },

  async label({ slug, number }) {
    if (!LABEL) return ['skipped', 'no approved_label set in config.json'];
    try { await gh(['api', `repos/${slug}/labels/${encodeURIComponent(LABEL)}`, '--silent']); } catch (e) {
      if (/404|Not Found/.test(e.message)) return ['skipped', `${slug} has no "${LABEL}" label`];
      throw e;
    }
    const hasLabel = async () => (await prView(slug, number, 'labels')).labels.some((l) => l.name === LABEL);
    if (await hasLabel()) return ['skipped', 'label already there'];
    await gh(['pr', 'edit', number, '-R', slug, '--add-label', LABEL]);
    return (await hasLabel()) ? ['done', `added "${LABEL}"`] : ['failed', 'label did not show up on the PR'];
  },
};

export async function applyActions(actions) {
  if (!Array.isArray(actions) || actions.length < 1 || actions.length > MAX_ACTIONS) {
    throw new Error(`actions must be a list of 1 to ${MAX_ACTIONS} strings`);
  }
  // Parse everything first so one malformed entry runs nothing.
  const parsed = actions.map((text) => {
    const m = typeof text === 'string' && text.trim().match(ACTION);
    if (!m) throw new Error(`Not an action: ${JSON.stringify(text)}`);
    const [, type, slug, number, sha] = m;
    return { text, type, slug, number, sha };
  });
  const results = [];
  for (const action of parsed) {
    try {
      const [status, detail] = await perform[action.type](action);
      results.push({ action: action.text, status, detail });
    } catch (e) {
      results.push({ action: action.text, status: 'failed', detail: e.message });
    }
  }
  return results;
}
