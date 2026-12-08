// Builds the queue snapshot straight from GitHub: one GraphQL search for every open PR requesting your review, then
// the sorting rules (signals, tags, buckets, change tracking) in code. Only the one-line summaries and the "low
// risk?" call need Claude; summarize.mjs supplies those, cached per head commit.

import config from './config.mjs';
import { gh } from './github.mjs';
import * as store from './store.mjs';
import * as summarize from './summarize.mjs';

// PRs that leave the queue (approved, dropped, merged…) stay in Completed this long, with live status.
const KEEP_DONE_MS = 7 * 24 * 3600_000;
const MAX_DONE = 40;
// Size cutoffs (additions + deletions). Quick also needs green CI, no conflicts and a low-risk skim.
// Shown when a PR has it (signals.feature_approved holds its name); nothing is inferred when it doesn't, since repos
// differ on whether it's needed.
const FEATURE_LABEL = config.feature_label;
const QUICK_MAX_LINES = 150;
// Approvals a PR needs when its base branch has no protection rule saying otherwise.
const DEFAULT_REQUIRED_APPROVALS = 2;
const BIG_MIN_LINES = 800;
const BIG_MIN_FILES = 40;

// Lockfiles and generated files don't count toward size: a dependency bump can churn hundreds of lockfile lines.
const GENERATED = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Gemfile\.lock|poetry\.lock|uv\.lock|Cargo\.lock|go\.sum|structure\.sql|schema\.rb|\.terraform\.lock\.hcl)$|\.(snap|min\.js|map)$/;

// Infrastructure plans read differently from code, so PRs that are mostly Terraform get their own group.
const TERRAFORM = /\.(tf|tfvars)$/;

const FAILING = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);

// Reviews, commits and CI: what both the queue and Completed need to describe a PR's state.
const STATUS_FIELDS = `
      reviewDecision mergeStateStatus
      baseRef { branchProtectionRule { requiredApprovingReviewCount } }
      reviews(last: 100) { nodes { state submittedAt author { login ... on User { name } } commit { oid } } }
      commits(last: 100) { nodes { commit { oid } } }
      last: commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
        __typename
        ... on CheckRun { name status conclusion }
        ... on StatusContext { context state }
      } } } } } }`;

const PR_FIELDS = `
      number title url state isDraft mergeable baseRefName headRefName headRefOid
      additions deletions changedFiles createdAt updatedAt
      repository { name owner { login } defaultBranchRef { name }${config.approved_label ? ` approvedLabel: label(name: ${JSON.stringify(config.approved_label)}) { name }` : ''} }
      author { login ... on User { name } }
      labels(first: 30) { nodes { name } }
      files(first: 100) { nodes { path additions deletions } }
      ${STATUS_FIELDS}`;

const QUERY = `query($q: String!) {
  viewer { login }
  search(query: $q, type: ISSUE, first: 100) {
    nodes { ... on PullRequest { ${PR_FIELDS} } }
  }
}`;

// PRs you added to the queue yourself (state.added), fetched by name in one aliased query.
async function fetchAdded(added) {
  const list = Object.entries(added);
  if (!list.length) return [];
  const parts = list.map(([, a], i) => {
    const [owner, name] = a.slug.split('/');
    return `a${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { pullRequest(number: ${Number(a.number)}) { ${PR_FIELDS} } }`;
  });
  const out = JSON.parse(await gh(['api', 'graphql', '-f', `query=query { ${parts.join('\n')} }`], { timeout: 60_000 }));
  // One that was deleted or became unreadable comes back null; it drops out like a closed one.
  return list.map(([key], i) => ({ key, pr: out.data?.[`a${i}`]?.pullRequest || null }));
}

// An added PR leaves the queue once it closes, or once you approve or request changes after adding it.
function addedDone(pr, me, at) {
  if (!pr || pr.state !== 'OPEN') return true;
  const mine = facts(pr, me).mine;
  return !!mine && ['APPROVED', 'CHANGES_REQUESTED'].includes(mine.state) && mine.submittedAt > at;
}

// Keys name the repo without its owner: short in file names and the UI, and PRs from two owners only collide when
// both the repo name and the number match.
const keyOf = (pr) => `${pr.repository.name}#${pr.number}`;

async function fetchPrs() {
  // user: matches organizations too, and several of them are ORed.
  const owners = config.orgs.filter((o) => /^[A-Za-z0-9-]{1,39}$/.test(o)).map((o) => ` user:${o}`).join('');
  const q = `is:pr is:open review-requested:@me archived:false${owners}`;
  const out = JSON.parse(await gh(['api', 'graphql', '-f', `query=${QUERY}`, '-f', `q=${q}`], { timeout: 60_000 }));
  if (out.errors?.length) throw new Error(out.errors.map((e) => e.message).join('; '));
  return { me: out.data.viewer.login, prs: out.data.search.nodes.filter((n) => n?.number) };
}

// First name from the profile; bots and people without a name get their login, capitalized ("Dependabot").
const firstName = (actor) => {
  if (actor?.name?.trim()) return actor.name.trim().split(/\s+/)[0];
  const login = String(actor?.login || 'someone').replace(/^app\//, '').replace(/\[bot\]$/, '');
  return login[0].toUpperCase() + login.slice(1);
};

function ci(pr) {
  const nodes = pr.last?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes || [];
  const checks = nodes.map((n) => (n.__typename === 'CheckRun'
    ? { name: n.name, failing: FAILING.has(n.conclusion), pending: n.status !== 'COMPLETED' }
    : { name: n.context, failing: FAILING.has(n.state), pending: ['PENDING', 'EXPECTED'].includes(n.state) }));
  const failing = [...new Set(checks.filter((c) => c.failing).map((c) => c.name))];
  const pending = checks.some((c) => c.pending);
  return { ci: !checks.length ? 'none' : failing.length ? 'failing' : pending ? 'pending' : 'green', ci_failing: failing };
}

// Stacked PRs: the base is another PR's branch rather than the default branch. Rare, so one lookup each.
async function stackedOn(pr) {
  if (pr.baseRefName === (pr.repository.defaultBranchRef?.name || 'main')) return null;
  try {
    const list = JSON.parse(await gh(['pr', 'list', '-R', slugOf(pr), '--head', pr.baseRefName, '--state', 'all', '--limit', '1', '--json', 'number,state']));
    return list[0] || null;
  } catch { return null; }
}

const slugOf = (pr) => `${pr.repository.owner.login}/${pr.repository.name}`;

// Mostly Terraform by lines reviewed.
function terraform(pr) {
  const files = (pr.files?.nodes || []).filter((f) => !GENERATED.test(f.path));
  const lines = (list) => list.reduce((n, f) => n + f.additions + f.deletions, 0);
  const tf = lines(files.filter((f) => TERRAFORM.test(f.path)));
  return tf > 0 && tf * 2 >= lines(files);
}

// Lines a reviewer reads. With more than 100 files GitHub's list is cut off, so fall back to the full count.
function reviewLines(pr) {
  const files = pr.files?.nodes || [];
  if (!files.length || pr.changedFiles > files.length) return pr.additions + pr.deletions;
  return files.filter((f) => !GENERATED.test(f.path)).reduce((n, f) => n + f.additions + f.deletions, 0);
}

// Repos differ: the base branch's protection rule says how many approvals a merge needs.
const requiredApprovals = (pr) => pr.baseRef?.branchProtectionRule?.requiredApprovingReviewCount ?? DEFAULT_REQUIRED_APPROVALS;

function facts(pr, me) {
  const reviews = pr.reviews?.nodes || [];
  // Latest review per author that counts (approve / changes requested).
  const latest = new Map();
  for (const r of reviews) {
    if (!['APPROVED', 'CHANGES_REQUESTED'].includes(r.state) || !r.author) continue;
    const prev = latest.get(r.author.login);
    if (!prev || prev.submittedAt < r.submittedAt) latest.set(r.author.login, r);
  }
  const counted = [...latest.values()].filter((r) => r.author.login !== me);
  const mine = reviews.filter((r) => r.author?.login === me && r.state !== 'PENDING').sort((a, b) => a.submittedAt.localeCompare(b.submittedAt)).at(-1) || null;
  const oids = (pr.commits?.nodes || []).map((n) => n.commit.oid);
  const mineIdx = mine?.commit?.oid ? oids.indexOf(mine.commit.oid) : -1;
  return {
    approvers: counted.filter((r) => r.state === 'APPROVED').map((r) => firstName(r.author)),
    changesRequested: counted.filter((r) => r.state === 'CHANGES_REQUESTED').map((r) => firstName(r.author)),
    mine,
    commitsSinceMine: mineIdx >= 0 ? oids.length - mineIdx - 1 : null,
  };
}

const STATE_WORD = { APPROVED: 'approved', CHANGES_REQUESTED: 'requested changes', COMMENTED: 'commented', DISMISSED: 'reviewed' };

function buildCard(pr, me, stacked, prev, summary) {
  const repo = pr.repository.name;
  const key = keyOf(pr);
  const f = facts(pr, me);
  const { ci: ciState, ci_failing } = ci(pr);
  const lines = reviewLines(pr);
  const conflicts = pr.mergeable === 'CONFLICTING';
  const labels = (pr.labels?.nodes || []).map((l) => l.name);
  const required = requiredApprovals(pr);
  // Your approval would be the one that meets the requirement; the approved label, if any, goes on with it.
  const completes = required > 0 && f.approvers.length === required - 1;
  const canLabel = !!pr.repository.approvedLabel;

  const tags = [];
  if (pr.isDraft) tags.push('draft');
  if (completes && canLabel) tags.push('last approval → label');
  if (conflicts) tags.push('conflicts');
  if (stacked) tags.push(`stacked on #${stacked.number} (${String(stacked.state).toLowerCase()})`);
  if (f.mine) {
    const since = f.commitsSinceMine == null ? '' : `, ${f.commitsSinceMine} commit${f.commitsSinceMine === 1 ? '' : 's'} since`;
    tags.push(`re-requested — you ${STATE_WORD[f.mine.state] || 'reviewed'} at ${String(f.mine.commit?.oid || '').slice(0, 7)}${since}`);
  }

  // alt_bucket is where it goes if you move a covered PR back.
  const risk = summary?.risk || null;
  let base;
  if (pr.isDraft || ciState === 'failing' || f.changesRequested.length) base = 'blocked';
  else if (terraform(pr)) base = 'infra';
  else if (lines > BIG_MIN_LINES || pr.changedFiles > BIG_MIN_FILES) base = 'big';
  else if (lines <= QUICK_MAX_LINES && ['green', 'none'].includes(ciState) && !conflicts && risk === 'low') base = 'quick';
  else base = 'medium';
  const bucket = required > 0 && f.approvers.length >= required ? 'drop' : base;

  return {
    key, repo, slug: slugOf(pr), number: pr.number, title: pr.title, url: pr.url,
    author: firstName(pr.author),
    adds: pr.additions, dels: pr.deletions, files: pr.changedFiles, review_lines: lines,
    approvers: f.approvers,
    tags, bucket, alt_bucket: base,
    short: summary?.short || prev?.short || '',
    summary: summary?.summary || prev?.summary || pr.title,
    bullets: summary?.bullets || [],
    summarizing: !summary,
    head_sha: pr.headRefOid,
    signals: {
      conflicts, ci: ciState, ci_failing,
      changes_requested: f.changesRequested,
      destroy: !!summary?.destroy,
      rerequested: !!f.mine,
      feature_approved: !!FEATURE_LABEL && labels.includes(FEATURE_LABEL) && FEATURE_LABEL,
    },
    completes_review: completes,
    required_approvals: required,
    can_label: canLabel,
    my_last_review: f.mine ? { state: f.mine.state, commit: f.mine.commit?.oid || null } : null,
    review: prev?.review || null,
    first_seen_at: prev?.first_seen_at,
    changed_at: prev?.changed_at,
    change_note: prev?.change_note,
  };
}

// What changed since the last snapshot, in a short sentence ("2 new commits; CI now green").
function changeNote(card, prev, oidsNow) {
  if (!prev) return 'New in queue';
  const notes = [];
  if (prev.head_sha !== card.head_sha) {
    const i = oidsNow.indexOf(prev.head_sha);
    const n = i >= 0 ? oidsNow.length - i - 1 : null;
    notes.push(n ? `${n} new commit${n === 1 ? '' : 's'}` : 'new commits');
  }
  const added = card.approvers.filter((a) => !(prev.approvers || []).includes(a));
  if (added.length) notes.push(`approved by ${added.join(', ')}`);
  const ps = prev.signals || {};
  const s = card.signals;
  if (ps.ci && ps.ci !== s.ci && ['failing', 'green'].includes(s.ci)) notes.push(`CI now ${s.ci === 'failing' ? 'red' : 'green'}`);
  const newCr = s.changes_requested.filter((a) => !(ps.changes_requested || []).includes(a));
  if (newCr.length) notes.push(`changes requested by ${newCr.join(', ')}`);
  if (s.conflicts !== !!ps.conflicts) notes.push(s.conflicts ? 'merge conflicts appeared' : 'conflicts cleared');
  if (s.rerequested && !ps.rerequested) notes.push('re-requested after your review');
  if (!notes.length) return null;
  const text = notes.join('; ');
  return text[0].toUpperCase() + text.slice(1);
}

// ---- Completed: PRs that left the queue, refreshed in one aliased query so their merge and CI state stay live.
async function fetchLive(cards) {
  if (!cards.length) return new Map();
  const parts = cards.map((c, i) => {
    const [owner, name] = c.slug.split('/');
    return `p${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { pullRequest(number: ${Number(c.number)}) {
      number title isDraft mergeable state mergedAt closedAt headRefOid additions deletions changedFiles
      labels(first: 30) { nodes { name } }
      ${STATUS_FIELDS}
    } }`;
  });
  const out = JSON.parse(await gh(['api', 'graphql', '-f', `query=query { viewer { login } ${parts.join('\n')} }`], { timeout: 60_000 }));
  const live = new Map();
  // A PR that was deleted or became unreadable comes back null (with an error); keep the others.
  cards.forEach((c, i) => { const pr = out.data?.[`p${i}`]?.pullRequest; if (pr) live.set(c.key, { pr, me: out.data.viewer.login }); });
  return live;
}

// Why it left the queue, decided once when it leaves.
function doneReason(pr, me, acted) {
  if (pr.state === 'MERGED') return 'merged';
  if (pr.state === 'CLOSED') return 'closed';
  const mine = facts(pr, me).mine;
  if (mine?.state === 'APPROVED') return 'approved';
  if (mine?.state === 'CHANGES_REQUESTED') return 'changes requested';
  if (acted?.action === 'remove-me') return 'dropped';
  if (acted?.action === 'remove') return 'removed';
  return 'no longer requested';
}

// The card as it was in the queue, with what's true now on GitHub.
function liveCard(card, pr, me) {
  const f = facts(pr, me);
  const { ci: ciState, ci_failing } = ci(pr);
  return {
    ...card,
    title: pr.title, head_sha: pr.headRefOid, adds: pr.additions, dels: pr.deletions, files: pr.changedFiles,
    approvers: f.approvers,
    tags: pr.isDraft ? ['draft'] : [],
    signals: { ...card.signals, feature_approved: !!FEATURE_LABEL && (pr.labels?.nodes || []).some((l) => l.name === FEATURE_LABEL) && FEATURE_LABEL, ci: ciState, ci_failing, conflicts: pr.mergeable === 'CONFLICTING', changes_requested: f.changesRequested, rerequested: false },
    my_last_review: f.mine ? { state: f.mine.state, commit: f.mine.commit?.oid || null } : card.my_last_review,
    required_approvals: requiredApprovals(pr),
    review_decision: pr.reviewDecision, // APPROVED once the branch's approval rule is met
    merge_state: pr.mergeStateStatus,   // BEHIND: the base branch moved on and must be merged in first
    done: { ...card.done, state: pr.state, merged_at: pr.mergedAt, closed_at: pr.closedAt },
  };
}

async function updateDone(previous, cards, now) {
  const previousPrs = previous?.prs || [];
  const keys = new Set(cards.map((c) => c.key));
  const acted = (await store.readState()).acted || {};
  const kept = (await store.readDone()).filter((c) => !keys.has(c.key) && Date.now() - new Date(c.done?.at) < KEEP_DONE_MS)
    .map((c) => (c.slug ? c : { ...c, slug: new URL(c.url).pathname.split('/').slice(1, 3).join('/') }));
  const left = previousPrs.filter((c) => !keys.has(c.key) && !kept.some((d) => d.key === c.key))
    .map(({ change_note, changed_at, ...c }) => ({ ...c, done: { at: now } }));
  const list = [...left, ...kept].sort((a, b) => b.done.at.localeCompare(a.done.at)).slice(0, MAX_DONE);

  let live = new Map();
  try { live = await fetchLive(list); } catch (e) { console.error(`completed PRs: ${e.message}`); }
  const done = list.map((c) => {
    const l = live.get(c.key);
    if (!l) return c;
    const card = liveCard(c, l.pr, l.me);
    card.done.reason ??= doneReason(l.pr, l.me, acted[c.key]);
    return card;
  });
  await store.writeDone(done);
  return done;
}

let running = null;
let status = { running: false, at: null, error: null };
export const getStatus = () => status;

/** Refresh the snapshot from GitHub; concurrent calls share one run. */
export function refresh() {
  running ??= run().finally(() => { running = null; });
  return running;
}

async function run() {
  status = { ...status, running: true };
  const now = new Date().toISOString();
  try {
    const previous = await store.readSnapshot();
    const prevCards = new Map((previous?.prs || []).map((c) => [c.key, c]));
    const { me, prs } = await fetchPrs();
    const { added = {} } = await store.readState();
    const searched = new Set(prs.map(keyOf));
    const finished = [];
    for (const { key, pr } of await fetchAdded(added)) {
      if (addedDone(pr, me, added[key].at)) finished.push(key);
      else if (!searched.has(key)) prs.push(pr);
    }
    if (finished.length) {
      await store.updateState((s) => {
        const next = { ...s.added };
        for (const key of finished) if (next[key]?.at === added[key].at) delete next[key];
        return { ...s, added: next };
      });
    }

    const cards = [];
    for (const pr of prs) {
      const key = keyOf(pr);
      const prev = prevCards.get(key);
      const summary = await summarize.cached(key, pr.headRefOid);
      const card = buildCard(pr, me, await stackedOn(pr), prev, summary);
      if (added[key] && !finished.includes(key)) {
        card.added = true;
        // Not a review request, so an earlier review of yours doesn't make it "re-requested".
        if (!searched.has(key)) {
          card.tags = ['added by you', ...card.tags.filter((t) => !t.startsWith('re-requested'))];
          card.signals.rerequested = false;
        }
      }
      const note = changeNote(card, prev, (pr.commits?.nodes || []).map((n) => n.commit.oid));
      card.first_seen_at = prev?.first_seen_at || now;
      if (note) Object.assign(card, { changed_at: now, change_note: note });
      cards.push(card);
      if (!summary) summarize.queue({ key, slug: card.slug, number: card.number, sha: card.head_sha, myCommit: card.my_last_review?.commit || null });
    }
    cards.sort((a, b) => (a.adds + a.dels) - (b.adds + b.dels));

    await updateDone(previous, cards, now);
    await store.writeSnapshot({ generated_at: now, errors: [], prs: cards });
    status = { running: false, at: now, error: null };
  } catch (e) {
    status = { running: false, at: status.at, error: e.message };
    throw e;
  }
}

/** Fold freshly made summaries into the snapshot without re-fetching GitHub. */
export async function applySummaries() {
  const snap = await store.readSnapshot();
  if (!snap) return;
  let changed = false;
  for (const card of snap.prs || []) {
    if (!card.summarizing) continue;
    const s = await summarize.cached(card.key, card.head_sha);
    if (!s) continue;
    Object.assign(card, { short: s.short, summary: s.summary, bullets: s.bullets || [], summarizing: false });
    card.signals.destroy = !!s.destroy;
    // The low-risk call can move a small, green PR into Quick wins.
    const lines = card.review_lines ?? card.adds + card.dels;
    if (card.alt_bucket === 'medium' && lines <= QUICK_MAX_LINES && ['green', 'none'].includes(card.signals.ci) && !card.signals.conflicts && s.risk === 'low') {
      card.alt_bucket = 'quick';
      if (card.bucket === 'medium') card.bucket = 'quick';
    }
    changed = true;
  }
  if (changed) await store.writeSnapshot(snap);
}
