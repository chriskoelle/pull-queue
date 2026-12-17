import { findFile, lineId, parseDiff, renderDiff } from './diff.js';
import { loadLanguages } from './highlight.js';
import { createTerminal } from './term.js';
import { after, esc, fmtTime, fmtWhen, safeUrl } from './util.js';

const REFOCUS_REFRESH_MS = 60_000; // coming back to the window refreshes if the last one is older than this
// "rerequested" is a group, not a bucket: a re-requested PR keeps its bucket's actions but is listed first.
const GROUPS = [
  ['rerequested', 'Back to you', 'Re-requested after your review'],
  ['drop', 'Already covered', 'Has the approvals it needs without you'],
  ['quick', 'Quick wins', 'Small, green, low risk'],
  ['infra', 'Infra', 'Mostly Terraform'],
  ['medium', 'Medium', 'Worth a real look'],
  ['big', 'Big', 'Needs dedicated time'],
  ['blocked', 'Blocked', 'Draft, failing CI or changes requested'],
];
const ACT_LABEL = { approve: 'Approve', 'remove-me': 'Drop me', remove: 'Remove' };
const DONE_LABEL = { approve: 'Approved', 'remove-me': 'Dropped', remove: 'Removed', changes: 'Changes requested' };
const $ = (id) => document.getElementById(id);

// Token: arrives once in the URL the server prints, then lives in localStorage.
const urlToken = new URLSearchParams(location.search).get('t');
if (urlToken) { localStorage.setItem('prq-token', urlToken); history.replaceState(null, '', '/'); }
const TOKEN = localStorage.getItem('prq-token');

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'x-token': TOKEN || '', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// ---- State
let snapshot = null;
let done = [];             // PRs that recently left the queue (Completed), each with a `done` field
let reviews = new Map();   // key -> saved review doc (~/.pr-queue/reviews)
let appState = { overrides: {}, acted: {}, sessions: {} };
let terms = new Map();     // key -> {sessionId, kind, exited, exitCode, startedAt}
let baseline = null;       // previous visit's time, for new/changed dots
let selected = localStorage.getItem('prq-selected'); // '' when you cleared it, so a reload keeps it clear
// An action runs UNDO_MS after the click unless undone: an approval can't be taken back on GitHub.
const UNDO_MS = 5000;
const pending = new Map(); // key -> {act, texts, until, timer}
const running = new Map(); // key -> act, while GitHub is being called
const results = new Map(); // key -> [{status, detail}]
const keptOpen = new Set();
let completedShut = null; // the selected PR whose auto-opened Completed section you closed
const diffs = new Map();   // `${key}@${sha}` -> {files} | {error} | {loading: true}
const openedFiles = new Set();
const termNote = new Map(); // key -> status/error text in the terminal bar
let loadError = null;
let refreshStatus = { running: false, at: null, error: null, summarizing: 0 };

const prs = () => (Array.isArray(snapshot?.prs) ? snapshot.prs : []);
const allCards = () => [...prs(), ...done];
const cardOf = (key) => allCards().find((c) => c.key === key) || null;
const isOpen = (c) => !c.done || c.done.state === 'OPEN' || !c.done.state;
// The repo holding at least half the cards is shown without its name, as GitHub does inside a repo.
let homeRepo = null;
function findHomeRepo() {
  const counts = new Map();
  for (const c of allCards()) counts.set(c.repo, (counts.get(c.repo) || 0) + 1);
  const [repo, n] = [...counts].sort((x, y) => y[1] - x[1])[0] || [];
  homeRepo = n * 2 >= allCards().length ? repo : null;
}
const prLabel = (c) => (c.repo === homeRepo ? `#${c.number}` : `${c.repo}#${c.number}`);
// owner/name; cards saved before slugs were stored still have their URL.
const slugOf = (c) => c.slug || new URL(c.url).pathname.split('/').slice(1, 3).join('/');
const isNew = (c) => !c.done && !!baseline && after(c.first_seen_at, baseline);
const isChanged = (c) => !c.done && !isNew(c) && !!baseline && after(c.changed_at, baseline);
const matchesHead = (rv, c) => !!(rv && rv.sha && c.head_sha && c.head_sha.startsWith(String(rv.sha).slice(0, 7)));

// The card's review: the refresh's copy or the saved one, preferring one at the current head, then the newest.
function bestReview(c) {
  const all = [c._snapReview, reviews.get(c.key)].filter((rv) => rv?.verdict);
  const current = all.filter((rv) => matchesHead(rv, c));
  const pool = current.length ? current : all;
  const when = (rv) => String(rv.edited_at || rv.at);
  return pool.sort((a, b) => when(b).localeCompare(when(a)))[0] || null;
}

const reviewCurrent = (c) => matchesHead(c.review, c);
const reviewSaysWait = (c) => reviewCurrent(c) && (c.review.recommend ?? 'approve') !== 'approve';
// A covered PR stops being "covered" once you move it or your own review asks for changes or questions.
const cardBucket = (c) => (c.bucket === 'drop' && (appState.overrides[c.key] || reviewSaysWait(c)) ? (c.alt_bucket || 'medium') : c.bucket);
const groupOf = (c) => (c.signals?.rerequested ? 'rerequested' : cardBucket(c));
const termOf = (key) => terms.get(key) || null;
const termLive = (key) => !!termOf(key) && !termOf(key).exited;
const sessionOf = (c) => termOf(c.key)?.sessionId || appState.sessions?.[c.key]?.session_id || c.review?.session_id || null;

function itemsOf(rv) {
  if (Array.isArray(rv?.items)) return rv.items;
  return [
    ...(rv?.concerns || []).map((text, i) => ({ id: `c${i + 1}`, kind: 'concern', text })),
    ...(rv?.nits || []).map((text, i) => ({ id: `n${i + 1}`, kind: 'nit', text })),
  ];
}

function actedFor(c) {
  // Approvals or change requests made in a Claude session, recorded on the review by the pr-queue-sync skill.
  const ext = reviews.get(c.key)?.acted;
  if (ext && ext.sha === c.head_sha && !(snapshot && after(snapshot.generated_at, ext.at))) return { action: ext.action === 'changes' ? 'changes' : 'approve', at: ext.at };
  const a = appState.acted?.[c.key];
  if (!a || (snapshot && after(snapshot.generated_at, a.at))) return null; // the refresh has caught up since
  return a;
}

// Every action a card offers; the first is the recommended one, shown on the row.
function cardActions(c) {
  if (c.done) return [];
  const bucket = cardBucket(c);
  const acts = [];
  if (bucket === 'drop') acts.push('remove-me');
  if (bucket === 'quick' || reviewCurrent(c)) acts.push('approve');
  if (!reviewCurrent(c)) acts.push('review');
  if (c.bucket === 'drop' && bucket !== 'drop' && reviewSaysWait(c)) acts.push('remove-me'); // offered, not suggested
  if (c.bucket === 'drop' && !reviewSaysWait(c)) acts.push('override');
  // You added it yourself, so there's no review request to drop: it comes off your list instead.
  if (c.added) return [...new Set([...acts.map((a) => (a === 'remove-me' ? 'remove' : a)), 'remove'])];
  return [...new Set(acts)];
}

function primaryAction(c) {
  if (c.done) return null;
  const bucket = cardBucket(c);
  if (bucket === 'blocked') return null;
  if (reviewSaysWait(c) && bucket !== 'drop') return null;
  return cardActions(c)[0] ?? null;
}

function waitReason(c) {
  if (c.done) return '';
  if (cardBucket(c) === 'blocked') return 'Waiting on author';
  if (reviewSaysWait(c)) return c.review.recommend === 'changes' ? 'Fix needed' : 'Questions first';
  return '';
}

// Shown at the top of both columns, so a PR you've approved never looks like it's still waiting on you.
function approvedBanner(c) {
  const acted = actedFor(c);
  const at = acted?.action === 'approve' ? acted.at : c.done?.reason === 'approved' ? c.done.at : null;
  return at ? `<div class="approved">✓ Approved by you · ${esc(fmtAgo(at))}</div>` : '';
}

// ---- Queue
const ICONS = {
  bad: '<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>',
  warn: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M12 7v4M12 14h.01"/>',
  new: '<path d="M20 11A8 8 0 0 0 4.9 7.5M4 4v4h4"/><path d="M4 13a8 8 0 0 0 15.1 3.5M20 20v-4h-4"/>',
  ok: '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.5 2.5 2.5 4.5-5"/>',
  idle: '<circle cx="12" cy="12" r="8"/>',
  wait: '<path d="M6 3h12M6 21h12"/><path d="M7 3v2a5 5 0 0 0 10 0V3M7 21v-2a5 5 0 0 1 10 0v2"/>',
};

// ---- Completed
const REASON_LABEL = { merged: 'Merged', closed: 'Closed', approved: 'You approved', 'changes requested': 'You requested changes', dropped: 'You dropped it', removed: 'You removed it', 'no longer requested': 'No longer requested' };

const fmtAgo = (iso) => {
  const m = Math.max(0, Math.round((Date.now() - new Date(iso)) / 60_000));
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 48 * 60 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};

// Where a completed PR stands now: [icon kind, row state class, text].
function doneState(c) {
  const d = c.done;
  const s = c.signals || {};
  if (d.state === 'MERGED') return ['ok', 'ok', `Merged ${fmtAgo(d.merged_at || d.at)}`];
  if (d.state === 'CLOSED') return ['idle', '', 'Closed'];
  if (s.ci === 'failing') return ['bad', 'bad', 'CI failing'];
  if (s.conflicts) return ['bad', 'bad', 'Conflicts'];
  if ((s.changes_requested || []).length) return ['bad', 'bad', 'Changes requested'];
  if (s.ci === 'pending') return ['wait', '', 'CI running'];
  // GitHub's approvals other than yours, plus yours if your latest review approves; the base branch's rule says
  // how many it needs (repos differ), and GitHub's own decision wins when it has one.
  const approvals = (c.approvers || []).length + (c.my_last_review?.state === 'APPROVED' ? 1 : 0);
  const required = c.required_approvals ?? 2;
  if (c.review_decision === 'APPROVED' || (c.review_decision !== 'REVIEW_REQUIRED' && approvals >= required)) {
    return c.merge_state === 'BEHIND' ? ['ok', 'go', 'Approved · behind base'] : ['ok', 'go', 'Ready to merge'];
  }
  return ['wait', '', `${approvals} of ${required} approval${required === 1 ? '' : 's'}`];
}

function statusIcon(c) {
  if (c.done) { const [kind, , text] = doneState(c); return [kind, text]; }
  const s = c.signals || {};
  const problems = [];
  if (s.ci === 'failing') problems.push(`CI failing${(s.ci_failing || []).length ? `: ${s.ci_failing.join(', ')}` : ''}`);
  if ((s.changes_requested || []).length) problems.push(`Changes requested by ${s.changes_requested.join(', ')}`);
  if (s.destroy) problems.push('Terraform plan destroys resources');
  if (problems.length) return ['bad', problems.join(' · ')];
  if (reviewSaysWait(c)) return ['warn', c.review.recommend === 'changes' ? 'Your review found changes to make' : 'Your review has questions to settle'];
  if (s.rerequested) return ['new', 'Re-requested after your review'];
  if (cardBucket(c) === 'quick' || reviewCurrent(c)) return ['ok', reviewCurrent(c) ? 'Your review says approve' : 'Ready to approve'];
  if (s.ci === 'pending') return ['wait', 'CI still running'];
  return ['idle', 'Nothing flagged; needs a look'];
}

function iconHtml(c) {
  const [kind, why] = statusIcon(c);
  return `<span class="ico ${kind}" title="${esc(why)}" role="img" aria-label="${esc(why)}"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[kind]}</svg></span>`;
}

function tagClass(t) {
  if (/fail|changes requested|destroy/i.test(t)) return 'bad';
  if (/conflict|draft|stacked/i.test(t)) return 'mute';
  if (/2nd/i.test(t)) return 'ok';
  if (/re-requested/i.test(t)) return 'new';
  return '';
}

function metaLine(c, { top = false } = {}) {
  const bits = [`<span class="who">${esc(c.author)}</span>`, `<span class="ok">+${esc(c.adds)}</span>/<span class="bad">−${esc(c.dels)}</span>`];
  if (termLive(c.key)) bits.unshift('<span class="live" title="Claude session running">● Claude</span>');
  if ((c.approvers || []).length) bits.push(`<span class="ok">✓</span> ${c.approvers.map(esc).join(', ')}`);
  if (c.signals?.feature_approved) bits.push(`<span class="flag ok">${esc(typeof c.signals.feature_approved === 'string' ? c.signals.feature_approved : 'Feature review approved')}</span>`);
  for (const t of c.tags || []) bits.push(`<span class="flag ${tagClass(t)}">${esc(t)}</span>`);
  if (appState.overrides[c.key] && c.bucket === 'drop') bits.push('<span class="flag">moved from Already covered</span>');
  // The top panel shows the change note and the review in full below, so the line leaves them out.
  if (!top && isChanged(c) && c.change_note) bits.push(`<span class="flag new">${esc(c.change_note)}</span>`);
  if (!top && reviewCurrent(c)) bits.push('<span class="flag">reviewed</span>');
  return bits.join('<span class="sep">·</span>');
}

function lineTwo(c) {
  if (c.done) {
    // Merged or closed: the state on the right already says when, so don't repeat a second, different time here.
    const why = ['merged', 'closed'].includes(c.done.reason) ? '' : `<span class="mute">${esc(REASON_LABEL[c.done.reason] || 'Left the queue')} · ${esc(fmtAgo(c.done.at))}</span> `;
    return `${why}${esc(c.short || c.summary || '')}`;
  }
  if (reviewCurrent(c) && c.review.verdict) {
    const ok = (c.review.recommend ?? 'approve') === 'approve';
    return `<span class="vk ${ok ? 'ok' : 'warn'}">${ok ? 'Review: approve' : 'Review:'}</span> ${esc(c.review.verdict)}`;
  }
  if (c.summarizing && !c.short) return '<span class="mute">Summarizing…</span>';
  return esc(c.short || c.summary);
}

function renderRow(c) {
  const acted = actedFor(c);
  const res = results.get(c.key);
  const dot = isNew(c) ? '<span class="dot" title="New since your last visit"></span>' : isChanged(c) ? '<span class="dot chg" title="Changed since your last visit"></span>' : '';
  const primary = primaryAction(c);
  const p = pending.get(c.key);
  let right = '';
  if (c.done) { const [, cls, text] = doneState(c); right = `<span class="state ${cls}">${esc(text)}</span>`; } else if (acted) right = `<span class="state ok">${esc(DONE_LABEL[acted.action] || 'Done')} ✓</span>`;
  else if (running.has(c.key)) right = `<span class="state staged">${esc(DOING_LABEL[running.get(c.key)])}…</span>`;
  else if (p) right = `<span class="state staged">${esc(DOING_LABEL[p.act])} in ${countdown(c.key)}s</span>`;
  else if (primary && primary !== 'override') right = `<span class="state ${primary === 'approve' ? 'go' : 'rec'}" title="Suggested">→ ${esc(primary === 'review' ? (c.review ? 'Re-review' : 'Review') : ACT_LABEL[primary])}</span>`;
  else if (waitReason(c)) right = `<span class="state">${esc(waitReason(c))}</span>`;
  const resHtml = res ? `<div class="status">${res.map((r) => `<div class="${r.status === 'done' ? 'ok' : r.status === 'failed' ? 'bad' : 'mute'}">${r.status === 'done' ? '✓' : r.status === 'failed' ? '✗' : '–'} ${esc(r.detail)}</div>`).join('')}</div>` : '';
  return `<div class="row${c.key === selected ? ' sel' : ''}${acted ? ' acted' : ''}" data-row="${esc(c.key)}" tabindex="-1">
      ${dot}${iconHtml(c)}
      <span class="main"><span class="t"><span class="num">${esc(prLabel(c))}</span>${esc(c.title)}</span><span class="d">${lineTwo(c)}</span><span class="m">${metaLine(c)}</span></span>
      <span class="quick">${right}</span>${resHtml}
    </div>`;
}

function renderWhen() {
  const r = refreshStatus;
  const bits = [];
  if (r.running) bits.push('Refreshing…');
  else if (snapshot?.generated_at) bits.push(`Updated ${fmtWhen(snapshot.generated_at)}`);
  if (r.summarizing) bits.push(`summarizing ${r.summarizing}`);
  $('when').innerHTML = `${esc(bits.join(' · '))}${bits.length ? ' · ' : ''}<button class="linkbtn" type="button" id="refreshBtn" title="Refresh from GitHub (shift+r)" ${r.running ? 'disabled' : ''}>Refresh</button>`;
}

function refreshNow() {
  refreshStatus = { ...refreshStatus, running: true };
  renderWhen();
  api('POST', '/api/refresh').catch(() => {});
}

function renderQueue() {
  if (loadError) { $('sub').textContent = loadError; return; }
  renderWhen();
  if (!snapshot) { $('sub').textContent = refreshStatus.running ? 'Loading your queue from GitHub…' : 'No queue yet.'; $('list').innerHTML = ''; return; }
  const list = prs();
  const left = list.filter(waiting).length;
  $('sub').textContent = left ? `${left} waiting on you` : 'All caught up';
  $('railCount').textContent = list.length || '';
  const errors = [...(snapshot.errors || []), ...(refreshStatus.error ? [`Refresh failed: ${refreshStatus.error}`] : [])];
  $('notes').innerHTML = errors.map((e) => `<div class="note bad">${esc(e)}</div>`).join('');
  const scroll = $('queue').scrollTop;
  const groups = list.length ? GROUPS.map(([id, name, blurb]) => {
    const cards = list.filter((c) => groupOf(c) === id);
    if (!cards.length) return '';
    return `<div class="group"><div class="ghead"><h2>${esc(name)}</h2><span class="count">${cards.length}</span><span class="blurb">${esc(blurb)}</span></div>${cards.map(renderRow).join('')}</div>`;
  }).join('') : ''; // the subtitle says you're caught up
  // Completed stays collapsed until opened, and stays open after that. It also opens to show the selected PR, without
  // that counting as opening it (marked data-auto), so it folds again once the selection moves on.
  const auto = !keptOpen.has('completed') && completedShut !== selected && done.some((c) => c.key === selected);
  const completed = done.length
    ? `<details class="group completed" data-keep="completed"${keptOpen.has('completed') ? ' open' : auto ? ' open data-auto' : ''}><summary class="ghead"><h2>Completed</h2><span class="count">${done.length}</span><span class="blurb">Last 7 days</span></summary>${done.map(renderRow).join('')}</details>`
    : '';
  $('list').innerHTML = groups + completed;
  $('queue').scrollTop = scroll;
}

// Rows in a collapsed Completed section are skipped by the arrow keys.
const visibleKeys = () => [...document.querySelectorAll('[data-row]')].filter((el) => el.offsetParent).map((el) => el.dataset.row);

// ---- PR pane
const itemLoc = (it) => (it.file ? `<button class="loc" type="button" data-loc="${esc(it.id)}">${esc(it.file.split('/').pop())}${it.line ? `:${esc(it.line)}` : ''}</button>` : '');
const itemLi = (it) => `<li${it.dismissed ? ' class="gone"' : ''}><span class="iid">${esc(it.id)}</span>${esc(it.text)}${itemLoc(it)}</li>`;

function renderReview(c) {
  const r = c.review;
  if (!r) return '';
  if (!reviewCurrent(c)) return `<div class="review"><p class="mute">Reviewed at ${esc(String(r.sha).slice(0, 7))} (${esc(fmtTime(r.at))}); new commits since. Re-review to continue the same session.</p></div>`;
  const items = itemsOf(r);
  const concerns = items.filter((it) => it.kind === 'concern');
  const nits = items.filter((it) => it.kind === 'nit');
  const openNits = nits.filter((it) => !it.dismissed).length;
  const ac = (r.ac || []).map((a) => {
    const mark = { yes: '✓', no: '✗', partly: '◐' }[a.met] || '–';
    const cls = a.met === 'yes' ? 'ok' : a.met === 'no' ? 'bad' : 'mute';
    return `<li><span class="${cls}">${mark}</span> ${esc(a.text)}${a.note ? ` <span class="mute">— ${esc(a.note)}</span>` : ''}</li>`;
  }).join('');
  return `<div class="review">
    <h3>Review at ${esc(String(r.sha).slice(0, 7))} · ${esc(fmtTime(r.edited_at || r.at))}</h3>
    <p>${esc(r.verdict)}</p>
    ${concerns.length ? `<h3>Concerns</h3><ul>${concerns.map(itemLi).join('')}</ul>` : ''}
    ${ac ? `<h3>Acceptance criteria${r.story ? ` · ${esc(r.story)}` : ''}</h3><ul class="ac">${ac}</ul>` : r.ac_note ? `<p class="mute">${esc(r.ac_note)}</p>` : ''}
    ${nits.length ? `<details data-keep="nits:${esc(c.key)}"${keptOpen.has(`nits:${c.key}`) ? ' open' : ''}><summary>${openNits} nit${openNits === 1 ? '' : 's'}${openNits < nits.length ? ` · ${nits.length - openNits} dismissed` : ''}</summary><ul>${nits.map(itemLi).join('')}</ul></details>` : ''}
  </div>`;
}

const KEY_HINT = { approve: '⌘⇧A', 'remove-me': '⌘⇧D', remove: '⌘⇧D', review: '⌘↩', override: '⌘⇧M' };

function actionButton(c, a, primary, quiet = false) {
  const kbd = `<kbd>${KEY_HINT[a]}</kbd>`;
  if (a === 'review') {
    const live = termLive(c.key);
    return `<button class="abtn${primary ? ' primary' : ''}" type="button" data-review="${esc(c.key)}">${live ? 'Go to Claude' : c.review ? 'Re-review' : 'Review with Claude'} ${kbd}</button>`;
  }
  if (a === 'override') return `<button class="abtn quiet" type="button" data-override="${esc(c.key)}">${appState.overrides[c.key] ? 'Back to Already covered' : 'Move to needs review'} ${kbd}</button>`;
  const label = ACT_LABEL[a] + (a === 'approve' && c.completes_review && c.can_label ? ' + label' : '');
  const cls = `abtn${primary ? ' primary' : ''}${primary && a === 'approve' ? ' go' : ''}${quiet ? ' quiet' : ''}`;
  if (running.has(c.key)) return `<button class="${cls}" type="button" disabled>${running.get(c.key) === a ? `${esc(DOING_LABEL[a])}…` : esc(label)}</button>`;
  if (pending.get(c.key)?.act === a) {
    return `<button class="abtn undo" type="button" data-act="${a}" data-key="${esc(c.key)}" title="Click again (or ⌘Z) to cancel">${esc(DOING_LABEL[a])} in ${countdown(c.key)}s · Undo <kbd>⌘Z</kbd></button>`;
  }
  return `<button class="${cls}" type="button" data-act="${a}" data-key="${esc(c.key)}">${esc(label)} ${kbd}</button>`;
}

function renderPrTop(c) {
  const acted = actedFor(c);
  const primary = primaryAction(c);
  // When your review asks for changes or questions, Approve still works but goes last and quiet.
  const wait = reviewSaysWait(c);
  const order = [primary, ...cardActions(c).filter((a) => a !== primary)].filter(Boolean).sort((a, b) => wait && ((a === 'approve') - (b === 'approve')));
  const acts = acted ? [] : order.map((a) => actionButton(c, a, a === primary, wait && a === 'approve'));
  const res = results.get(c.key);
  const notes = [];
  if (c.done) {
    const [, cls, now] = doneState(c);
    const why = ['merged', 'closed', 'approved'].includes(c.done.reason) ? '' : `<span class="mute">${esc(REASON_LABEL[c.done.reason] || 'Left the queue')} ${esc(fmtAgo(c.done.at))} · now:</span> `;
    notes.push(`${why}<span class="${cls || 'mute'}">${esc(now)}</span>`);
  }
  else if (acted && acted.action !== 'approve') notes.push(`<span class="done">${esc(DONE_LABEL[acted.action] || 'Done')} ✓</span>`);
  else if (!primary && waitReason(c)) notes.push(`<span class="mute">${esc(waitReason(c))}</span>`);
  if (res) notes.push(res.map((r) => `<span class="${r.status === 'done' ? 'ok' : r.status === 'failed' ? 'bad' : 'mute'}">${r.status === 'done' ? '✓' : r.status === 'failed' ? '✗' : '–'} ${esc(r.detail)}</span>`).join(' · '));
  return `<div class="abar">
      ${approvedBanner(c)}<h2><a href="${esc(safeUrl(c.url))}" target="_blank" rel="noopener" title="Open on GitHub"><span class="num">${esc(prLabel(c))}</span>${esc(c.title)} <span class="ext">↗</span></a></h2>
      <div class="meta">${metaLine(c, { top: true })}</div>
      ${acts.length ? `<div class="abtns">${acts.join('')}</div>` : ''}
      ${notes.length ? `<div class="anote">${notes.join(' ')}</div>` : ''}
    </div>
    <div class="summary">
      ${isChanged(c) && c.change_note ? `<p class="change">${esc(c.change_note)}</p>` : ''}
      <p>${esc(c.summary)}</p>
      ${(c.bullets || []).length ? `<ul>${c.bullets.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>` : ''}
    </div>
    ${renderReview(c)}`;
}

let shownDiff = '';   // signature of the diff now in the DOM, so data refreshes don't rebuild it
let shownPr = null;
let shownTop = null;
const descOpen = new Set(); // PRs whose full description you expanded
const descs = new Map(); // `${key}@${sha}` -> {info} | {error} | {loading: true}

// The app icon's mark, flat and a shade off the background, for panes with nothing to show (as editors do).
const GHOST = '<div class="ghost" aria-hidden="true"><svg viewBox="195 325 600 375"><path d="M240 372 L392 512 L240 652" fill="none" stroke="currentColor" stroke-width="78" stroke-linecap="round" stroke-linejoin="round"/><rect x="474" y="372" width="316" height="96" rx="48" fill="currentColor"/><rect x="474" y="556" width="216" height="96" rx="48" fill="currentColor"/></svg></div>';
const caughtUp = () => !!snapshot && !prs().some(waiting);
const sameDay = (iso) => iso && new Date(iso).toDateString() === new Date().toDateString();
function todayTally() {
  const n = { approved: 0, dropped: 0, merged: 0 };
  for (const c of done) {
    if (c.done.state === 'MERGED' && sameDay(c.done.merged_at)) n.merged++;
    if (!sameDay(c.done.at)) continue;
    if (c.done.reason === 'approved') n.approved++;
    else if (c.done.reason === 'dropped' || c.done.reason === 'removed') n.dropped++;
  }
  // Acted on but not yet out of the queue: the next refresh moves these to Completed.
  for (const c of prs()) {
    const a = actedFor(c)?.action;
    if (a === 'approve') n.approved++; else if (a === 'remove-me' || a === 'remove') n.dropped++;
  }
  return Object.entries(n).filter(([, v]) => v).map(([k, v]) => `${v} ${k}`).join(' · ');
}
const keycap = (k) => `<kbd>${k}</kbd>`;
const INBOX = '<path d="M3 13h5l1.5 2.5h5L16 13h5"/><path d="M5.5 5h13L21 13v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5z"/>';
const emptyState = (icon, title, ...lines) => `<div class="emptystate"><span class="eicon ${icon}"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[icon] || INBOX}</svg></span><h2>${title}</h2>${lines.filter(Boolean).map((l) => `<p>${l}</p>`).join('')}</div>`;
function caughtUpHtml() {
  const tally = todayTally();
  const next = refreshStatus.next_at && new Date(refreshStatus.next_at) - Date.now();
  const when = refreshStatus.running ? 'Checking GitHub now' : next > 0 ? `Next check in ~${Math.max(1, Math.round(next / 60_000))}m` : 'Checking again soon';
  return emptyState('ok', 'You\u2019re all caught up', tally && `Today: ${esc(tally)}`, `${when} · ${keycap('⌘⇧R')} to check now`);
}
function pickHtml() {
  const list = prs().filter(waiting);
  const ready = list.filter((c) => primaryAction(c) === 'approve').length;
  const first = document.querySelector('.group:not(.completed) [data-row]')?.dataset.row;
  const c = cardOf(first);
  return emptyState('inbox', `${list.length} PR${list.length === 1 ? '' : 's'} waiting on you`, ready ? `${ready} ready to approve` : '',
    c ? `<button class="chip" type="button" data-pick="${esc(c.key)}">Start with ${esc(prLabel(c))} →</button> <span class="mute">or ${keycap('⌘↓')}</span>` : '');
}

// Claude column, top: the queue's view of the PR (actions, summary) and Claude's review of it.
function renderTop() {
  const c = cardOf(selected);
  const el = $('ctop');
  if (!c) { el.innerHTML = caughtUp() ? caughtUpHtml() : pickHtml(); shownTop = null; return; }
  const scroll = shownTop === c.key ? el.scrollTop : 0;
  el.innerHTML = renderPrTop(c);
  el.scrollTop = scroll;
  shownTop = c.key;
}

// PR column: the pull request itself, its description and diff.
function renderPr() {
  const c = cardOf(selected);
  const pane = $('pr');
  if (!c) { pane.innerHTML = GHOST; shownPr = null; shownDiff = ''; return; }
  if (shownPr !== c.key) {
    pane.innerHTML = '<div class="prinfo" id="prInfo"></div><div class="diff" id="diff"></div>';
    pane.scrollTop = 0;
    shownPr = c.key;
    shownDiff = '';
  }
  renderInfo(c);
  renderDiffFor(c);
}

function renderInfo(c) {
  const id = `${c.key}@${c.head_sha}`;
  const d = descs.get(id);
  if (!d) loadDesc(c);
  const info = d?.info;
  const meta = info
    ? `<a class="repo" href="https://github.com/${esc(slugOf(c))}" target="_blank" rel="noopener" title="Open the repo on GitHub">${esc(slugOf(c))}</a> · ${esc(info.author)} wants to merge <code>${esc(info.head)}</code> into <code>${esc(info.base)}</code> · opened ${esc(fmtTime(info.created_at))}${info.draft ? ' · <span class="mute">draft</span>' : ''}`
    : `<a class="repo" href="https://github.com/${esc(slugOf(c))}" target="_blank" rel="noopener">${esc(slugOf(c))}</a> · ${esc(c.author)}`;
  // body_html is GitHub's own rendering, already sanitized by GitHub; the page's CSP blocks any script regardless.
  const open = descOpen.has(c.key);
  const body = d?.error ? `<p class="bad">Couldn\u2019t load the description: ${esc(d.error)}</p>`
    : info ? `<div class="desc${open ? '' : ' clamp'}"><div class="md">${info.body_html}</div><button class="linkbtn more" type="button" data-desc-toggle hidden>${open ? 'Show less' : 'Show more'}</button></div>`
    : '<p class="mute">Loading description…</p>';
  const theme = localStorage.getItem('prq-theme') || 'system';
  // The title lives above, with the actions; this column starts with where the branch goes.
  const html = `${approvedBanner(c)}<div class="titlerow"><p class="meta">${meta}</p>${themeSwitch(theme)}</div>${body}`;
  const el = $('prInfo');
  const sig = `${id}|${d ? (info ? 'ok' : d.error || 'loading') : 'none'}|${open}|${theme}`;
  if (el.dataset.sig !== sig) {
    el.innerHTML = html;
    el.dataset.sig = sig;
    // Offer Show more only when the clamp actually hides something.
    const md = el.querySelector('.desc .md');
    const btn = el.querySelector('[data-desc-toggle]');
    if (md && btn) btn.hidden = !open && md.scrollHeight <= md.clientHeight + 4;
    if (md && btn?.hidden) el.querySelector('.desc').classList.remove('clamp');
    for (const a of el.querySelectorAll('.md a[href]')) { a.target = '_blank'; a.rel = 'noopener'; }
  }
}

async function loadDesc(c) {
  const id = `${c.key}@${c.head_sha}`;
  descs.set(id, { loading: true });
  try {
    descs.set(id, { info: await api('GET', `/api/pr?repo=${encodeURIComponent(slugOf(c))}&number=${c.number}`) });
  } catch (e) {
    descs.set(id, { error: e.message });
  }
  if (selected === c.key && shownPr === c.key) renderInfo(c);
}

function renderDiffFor(c) {
  const id = `${c.key}@${c.head_sha}`;
  const d = diffs.get(id);
  const items = reviewCurrent(c) ? itemsOf(c.review) : [];
  const sig = `${id}|${d ? (d.files ? 'files' : d.error || 'loading') : 'none'}|${JSON.stringify(items.map((it) => [it.id, it.file, it.line, it.dismissed, it.text]))}|${[...openedFiles].join(',')}`;
  if (sig === shownDiff) return;
  shownDiff = sig;
  const el = $('diff');
  if (!d) { loadDiff(c); el.innerHTML = '<p class="mute">Loading diff…</p>'; return; }
  if (d.loading) { el.innerHTML = '<p class="mute">Loading diff…</p>'; return; }
  if (d.error) { el.innerHTML = `<p class="bad">Couldn’t load the diff: ${esc(d.error)} <button class="linkbtn" type="button" data-retry-diff>Retry</button></p>`; return; }
  el.innerHTML = renderDiff(d.files, items, openedFiles, keptOpen.has('files'));
}

async function loadDiff(c) {
  const id = `${c.key}@${c.head_sha}`;
  diffs.set(id, { loading: true });
  try {
    const { diff } = await api('GET', `/api/diff?repo=${encodeURIComponent(slugOf(c))}&number=${c.number}`);
    const files = parseDiff(diff);
    await loadLanguages(files);
    diffs.set(id, { files });
  } catch (e) {
    diffs.set(id, { error: e.message });
  }
  if (selected === c.key) renderDiffFor(c);
}

function jumpToItem(c, itemId) {
  const it = itemsOf(c.review).find((x) => x.id === itemId);
  const d = diffs.get(`${c.key}@${c.head_sha}`);
  if (!it || !it.file || !d?.files) return;
  const fi = findFile(d.files, it.file);
  // A location outside the diff (a file the PR doesn't touch) opens on GitHub at the PR's head instead.
  if (fi < 0) {
    const base = String(c.url).replace(/\/pull\/\d+$/, '');
    window.open(safeUrl(`${base}/blob/${c.head_sha}/${String(it.file).replace(/^\.?\//, '')}${it.line ? `#L${it.line}` : ''}`), '_blank', 'noopener');
    return;
  }
  const file = document.getElementById(`f${fi}`);
  if (file && !file.open) file.open = true;
  const row = document.getElementById(lineId(fi, Number(it.line))) || file;
  row?.scrollIntoView({ block: 'center' });
  if (row?.tagName === 'TR') { row.classList.remove('flash'); void row.offsetWidth; row.classList.add('flash'); }
}

// ---- Terminal pane
const term = createTerminal($('xterm'), { token: TOKEN });

function renderTerm() {
  const c = cardOf(selected);
  const t = c && termOf(c.key);
  const note = c ? termNote.get(c.key) : '';
  const sid = c && sessionOf(c);
  if (!c) {
    $('tbar').innerHTML = '<span class="st">Claude</span>';
    term.detach();
    $('tempty').innerHTML = GHOST;
    $('tempty').classList.add('on');
    return;
  }
  const status = t ? (t.exited ? 'ended' : 'running') : 'no session open';
  const btns = [];
  if (t && !t.exited) btns.push('<button class="chip" type="button" data-term-stop>Stop</button>');
  if (t?.exited || (!t && sid)) btns.push(`<button class="chip" type="button" data-term="resume">Reopen session</button>`);
  if (!termLive(c.key) && !reviewCurrent(c) && isOpen(c)) btns.push(`<button class="chip" type="button" data-term="review">${c.review ? 'Re-review' : 'Review'}</button>`);
  if (sid) btns.push('<button class="chip" type="button" data-open-desktop title="Open the same session in the Claude desktop app">Claude app ↗</button>');
  $('tbar').innerHTML = `<span class="who">Claude · ${esc(prLabel(c))}</span><span class="st${t && !t.exited ? ' on' : ''}" title="${esc(note || status)}">${esc(note || status)}</span><span class="sp"></span>${btns.join('')}`;

  if (t) {
    $('tempty').classList.remove('on');
    term.attach(c.key);
  } else {
    term.detach();
    const start = reviewCurrent(c) && sid
      ? '<p>This PR was reviewed. Reopen the session to keep talking about it.</p><button class="chip" type="button" data-term="resume">Reopen session</button>'
      : sid && !isOpen(c)
        ? '<p>This PR is closed. Reopen its session to keep talking about it.</p><button class="chip" type="button" data-term="resume">Reopen session</button>'
      : !isOpen(c)
        ? '<p>This PR is closed and has no Claude session.</p>'
      : sid
        ? `<p>${c.review ? 'New commits since the last review.' : 'A session exists for this PR.'}</p><button class="chip" type="button" data-term="review">${c.review ? 'Re-review' : 'Review'}</button><button class="chip" type="button" data-term="resume">Reopen session</button>`
        : '<p>No Claude session for this PR yet.</p><button class="chip" type="button" data-term="review">Review with Claude</button>';
    $('tempty').innerHTML = `<div>${start}</div>`;
    $('tempty').classList.add('on');
  }
}

async function startTerm(key, mode, { focus = true } = {}) {
  const c = cardOf(key);
  if (!c) return;
  if (termLive(key)) { if (focus) term.focus(); return; }
  termNote.set(key, mode === 'review' ? 'starting review…' : 'opening…');
  renderTerm();
  try {
    const res = await api('POST', '/api/terminal', { key, mode, ...term.size() });
    terms.set(key, { sessionId: res.sessionId, kind: res.mode, exited: false });
    termNote.delete(key);
    render();
    if (focus && selected === key) term.focus();
  } catch (e) {
    if (!focus) autoFailed.add(key); // an automatic reopen that failed isn't retried on every visit
    termNote.set(key, e.message);
    renderTerm();
    setTimeout(() => { termNote.delete(key); renderTerm(); }, 8000);
  }
}

// Viewing a PR whose session exists reopens it, after a short pause so arrowing through the queue doesn't start
// a process per row. Nothing is sent, so it costs nothing until you type. The server closes idle extras.
const AUTO_OPEN_MS = 900;
const autoFailed = new Set();
let autoTimer = null;
let autoKey = null;
function scheduleAutoOpen(key) {
  clearTimeout(autoTimer);
  autoTimer = setTimeout(() => {
    const c = cardOf(key);
    // A merged or closed PR opens its session only on request: each live session counts toward the server's cap.
    if (!c || selected !== key || termOf(key) || autoFailed.has(key) || !sessionOf(c) || !isOpen(c)) return;
    startTerm(key, 'resume', { focus: false });
  }, AUTO_OPEN_MS);
}

// ---- Actions
const DOING_LABEL = { approve: 'Approving', 'remove-me': 'Dropping you', remove: 'Removing' };
const countdown = (key) => `<span data-count="${esc(key)}">${Math.max(1, Math.ceil((pending.get(key).until - Date.now()) / 1000))}</span>`;

const actionTexts = (c, act) => (act === 'approve'
  ? [`approve ${slugOf(c)}#${c.number} @${String(c.head_sha).slice(0, 7)}`, ...(c.completes_review && c.can_label ? [`label ${slugOf(c)}#${c.number}`] : [])]
  : [`remove-me ${slugOf(c)}#${c.number}`]);

// Click an action to start its countdown; click it again (or ⌘Z) to undo, or another action to switch.
function act(key, a) {
  const c = cardOf(key);
  if (c?.added && a === 'remove-me') a = 'remove';
  if (!c || running.has(key) || actedFor(c) || !cardActions(c).includes(a)) return;
  if (a === 'remove') { removeAdded(key); return; }
  const was = pending.get(key);
  if (was) { clearTimeout(was.timer); pending.delete(key); }
  if (was?.act !== a) {
    // The texts are fixed now, so an approval is for the commit you were looking at when you clicked.
    pending.set(key, { act: a, texts: actionTexts(c, a), until: Date.now() + UNDO_MS, timer: setTimeout(() => send(key), UNDO_MS) });
    results.delete(key);
    tick();
  }
  render();
}

function undoLatest() {
  const [key] = [...pending].sort((x, y) => y[1].until - x[1].until)[0] || [];
  if (key) act(key, pending.get(key).act);
  return !!key;
}

async function send(key) {
  const p = pending.get(key);
  if (!p) return;
  pending.delete(key);
  running.set(key, p.act);
  render();
  try {
    const { results: byKey } = await api('POST', '/api/actions', { items: [{ key, act: p.act, texts: p.texts }] });
    results.set(key, byKey[key] || []);
    if (byKey[key]?.[0]?.status === 'done') { appState.acted[key] = { action: p.act, at: new Date().toISOString() }; moveOn(key); }
  } catch (e) {
    results.set(key, [{ status: 'failed', detail: e.message }]);
  } finally {
    running.delete(key);
    render();
  }
}

// Once an action lands on GitHub, the PR is finished with, so the selection goes to the next one still waiting (or
// to the caught-up screen), unless you're typing in its session.
const waiting = (c) => !c.done && !actedFor(c) && !running.has(c.key);
function moveOn(key) {
  if (selected !== key || term.hasFocus()) return;
  const keys = [...document.querySelectorAll('.group:not(.completed) [data-row]')].map((el) => el.dataset.row);
  const i = keys.indexOf(key);
  const open = (k) => k !== key && waiting(cardOf(k) || { done: true });
  const next = keys.slice(i + 1).find(open) || keys.slice(0, Math.max(i, 0)).reverse().find(open) || null;
  selected = next;
  localStorage.setItem('prq-selected', next || '');
}

// Counts down on the buttons in place, without re-rendering the page every second.
let ticker = null;
function tick() {
  if (ticker) return;
  ticker = setInterval(() => {
    if (!pending.size) { clearInterval(ticker); ticker = null; return; }
    for (const el of document.querySelectorAll('[data-count]')) {
      const p = pending.get(el.dataset.count);
      if (p) el.textContent = Math.max(1, Math.ceil((p.until - Date.now()) / 1000));
    }
  }, 250);
}

// Removing a PR you added touches only the queue, and adding it again undoes it, so it runs at once.
async function removeAdded(key) {
  running.set(key, 'remove');
  render();
  try {
    await api('POST', '/api/state', { op: 'remove', key });
    appState.acted[key] = { action: 'remove', at: new Date().toISOString() };
    moveOn(key);
  } catch (e) {
    results.set(key, [{ status: 'failed', detail: e.message }]);
  } finally {
    running.delete(key);
    render();
  }
}

// ---- Adding a PR you aren't a reviewer on: the + Add PR box, or paste a PR link anywhere outside a text field.
const PR_LINK = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+/;
function toggleAdd(force) {
  const open = force ?? $('addForm').hidden;
  $('addForm').hidden = !open;
  $('addBtn').setAttribute('aria-expanded', String(open));
  $('addErr').hidden = true;
  if (open) $('addInput').focus(); else $('addInput').value = '';
}
async function addPr(ref) {
  $('addErr').hidden = true;
  $('addInput').disabled = true;
  $('sub').textContent = 'Adding…';
  try {
    const { key } = await api('POST', '/api/state', { op: 'add', ref });
    toggleAdd(false);
    await load();
    if (cardOf(key)) select(key);
  } catch (e) {
    toggleAdd(true);
    $('addInput').value = ref;
    $('addErr').textContent = e.message;
    $('addErr').hidden = false;
    render();
  } finally {
    $('addInput').disabled = false;
  }
}
$('addForm').addEventListener('submit', (e) => { e.preventDefault(); if ($('addInput').value.trim()) addPr($('addInput').value.trim()); });
$('addInput').addEventListener('keydown', (e) => { if (e.key === 'Escape') toggleAdd(false); });
document.addEventListener('paste', (e) => {
  if (term.hasFocus() || e.target.closest?.('input, textarea, select, [contenteditable]')) return;
  const text = e.clipboardData?.getData('text')?.trim() || '';
  if (PR_LINK.test(text)) { e.preventDefault(); addPr(text); }
});

async function toggleOverride(key) {
  const c = cardOf(key);
  if (!c || c.bucket !== 'drop') return;
  const on = !appState.overrides[key];
  if (on) appState.overrides[key] = true; else delete appState.overrides[key];
  const p = pending.get(key);
  if (p?.act === 'remove-me') { clearTimeout(p.timer); pending.delete(key); }
  render();
  await api('POST', '/api/state', { op: 'override', key, on }).catch(() => {});
}

// ---- Render + selection
function render() {
  for (const c of allCards()) {
    if (!('_snapReview' in c)) c._snapReview = c.review || null;
    c.review = bestReview(c);
  }
  if (selected && snapshot && !cardOf(selected)) selected = null; // not before the state loads
  renderQueue();
  renderTop();
  renderPr();
  renderTerm();
  if (selected !== autoKey) { autoKey = selected; if (selected) scheduleAutoOpen(selected); }
}

function select(key, { focusRow = true } = {}) {
  if (!cardOf(key)) return;
  selected = key;
  localStorage.setItem('prq-selected', key);
  render();
  const row = document.querySelector(`[data-row="${CSS.escape(key)}"]`);
  if (focusRow) row?.focus({ preventScroll: true });
  row?.scrollIntoView({ block: 'nearest' });
}

function focusQueue() {
  term.blur();
  const row = selected && document.querySelector(`[data-row="${CSS.escape(selected)}"]`);
  (row || document.querySelector('[data-row]'))?.focus();
}

// ---- Data
async function load() {
  try {
    const data = await api('GET', '/api/state');
    snapshot = data.snapshot ? structuredClone(data.snapshot) : null;
    done = Array.isArray(data.done) ? structuredClone(data.done) : [];
    findHomeRepo();
    reviews = new Map((data.reviews || []).map((r) => [r.key, r]));
    appState = { overrides: {}, acted: {}, sessions: {}, ...data.state };
    terms = new Map((data.terminals || []).map((t) => [t.key, t]));
    refreshStatus = data.refresh || refreshStatus;
    loadError = null;
  } catch (e) {
    loadError = /token/.test(e.message) ? 'Open the app with the link the server printed (it carries the access token).' : `Can’t reach the server: ${e.message}`;
  }
  // Only the first load picks a PR for you, and not if you'd cleared the selection: otherwise new requests wait.
  if (firstLoad && selected !== '' && !cardOf(selected) && prs().length) selected = prs()[0].key;
  firstLoad = false;
  render();
}

let firstLoad = true;
let reloadTimer = null;
function connectEvents(delay = 500) {
  const ws = new WebSocket(`ws://${location.host}/ws?token=${encodeURIComponent(TOKEN || '')}`);
  ws.onmessage = () => { clearTimeout(reloadTimer); reloadTimer = setTimeout(load, 100); };
  ws.onopen = () => { delay = 500; load(); };
  ws.onclose = () => setTimeout(() => connectEvents(Math.min(delay * 2, 10000)), delay);
}

// ---- Events
document.addEventListener('toggle', (e) => {
  const el = e.target;
  const k = el.dataset?.keep;
  if (k && el.dataset.auto !== undefined) {
    // An auto-opened Completed: opening came from the render; closing it is yours and keeps it shut for this PR.
    if (!el.open) { completedShut = selected; delete el.dataset.auto; }
  } else if (k) el.open ? keptOpen.add(k) : keptOpen.delete(k);
  // A collapsed (big or generated) file renders its lines the first time it's opened.
  if (el.classList?.contains('file') && el.open && el.dataset.lazy) {
    openedFiles.add(el.dataset.path);
    const c = cardOf(selected);
    if (c) renderDiffFor(c);
    document.querySelector(`.file[data-path="${CSS.escape(el.dataset.path)}"]`)?.scrollIntoView({ block: 'start' });
  }
}, true);

document.addEventListener('click', (e) => {
  if (e.target.closest('a[data-jump]')) {
    e.preventDefault();
    const f = document.getElementById(e.target.closest('a').dataset.jump);
    if (f) { f.open = true; f.scrollIntoView({ block: 'start' }); }
    return;
  }
  if (e.target.closest('a')) return;
  const b = e.target.closest('button');
  if (b) {
    const d = b.dataset;
    if (d.pick) select(d.pick);
    else if (d.act) act(d.key, d.act);
    else if (d.override) toggleOverride(d.override);
    else if (d.review) termLive(d.review) ? (select(d.review), term.focus()) : (select(d.review, { focusRow: false }), startTerm(d.review, 'review'));
    else if (d.loc) jumpToItem(cardOf(selected), d.loc);
    else if (d.term) startTerm(selected, d.term);
    else if ('termStop' in d) api('DELETE', `/api/terminal?key=${encodeURIComponent(selected)}`).then(() => { terms.delete(selected); render(); });
    else if ('openDesktop' in d) { const c = cardOf(selected); api('POST', '/api/open-desktop', { sessionId: sessionOf(c) }).catch((err) => { termNote.set(selected, err.message); renderTerm(); }); }
    else if ('descToggle' in d) { descOpen.has(selected) ? descOpen.delete(selected) : descOpen.add(selected); renderInfo(cardOf(selected)); }
    else if (d.themeSet) setTheme(d.themeSet);
    else if ('retryDiff' in d) { const c = cardOf(selected); diffs.delete(`${c.key}@${c.head_sha}`); shownDiff = ''; renderDiffFor(c); }
    else if (b.id === 'keysBtn') toggleKeys();
    else if (b.id === 'addBtn') toggleAdd();
    else if (b.id === 'refreshBtn') refreshNow();
    return;
  }
  const row = e.target.closest('[data-row]');
  if (row) select(row.dataset.row);
});

function deselect() {
  if (!selected) return;
  selected = null;
  localStorage.setItem('prq-selected', '');
  document.activeElement?.blur();
  render();
}

function toggleKeys(force) {
  const show = force ?? $('keys').hidden;
  $('keys').hidden = !show;
  $('keysBtn').setAttribute('aria-expanded', String(show));
}

// Shortcuts that act use ⌘, which the terminal never needs (Claude Code takes Ctrl and Option), so they work
// wherever focus is. Caught in the capture phase, before the terminal sees the key.
function move(down) {
  const keys = visibleKeys();
  if (!keys.length) return;
  const i = keys.indexOf(selected);
  select(keys[i < 0 ? 0 : down ? Math.min(i + 1, keys.length - 1) : Math.max(i - 1, 0)], { focusRow: !term.hasFocus() });
}

function toggleFocus() {
  if (term.hasFocus()) { focusQueue(); return; }
  if (selected && termLive(selected)) term.focus();
  else if (selected) startTerm(selected, sessionOf(cardOf(selected)) ? 'resume' : 'review');
}

function reviewKey() {
  const c = cardOf(selected);
  if (!c) return;
  if (termLive(selected)) term.focus();
  else startTerm(selected, reviewCurrent(c) && sessionOf(c) ? 'resume' : 'review');
}

let peekTimer = null;
function setPeek(on) {
  clearTimeout(peekTimer);
  peekTimer = null;
  $('app').classList.toggle('qpeek', on);
}
function setCollapsed(on) {
  setPeek(false);
  $('app').classList.toggle('qcollapsed', on);
  localStorage.setItem('prq-qcollapsed', on ? '1' : '');
  const label = on ? 'Keep the sidebar open' : 'Collapse the sidebar';
  $('collapseBtn').setAttribute('aria-label', label);
  $('collapseBtn').title = `${label} (⌘B)`;
}
const SIDEBAR_ANIM_MS = 180;
let animTimer = null;
// Animated only when you toggle it: a drag of the sidebar's edge or a reload should not move the columns slowly.
function toggleCollapsed() {
  const app = $('app');
  // Pinning a peeked queue isn't animated: it's already open, and sliding its column would shrink it first.
  if (!app.classList.contains('qpeek') && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    clearTimeout(animTimer);
    app.classList.add('qanim');
    term.holdFit(SIDEBAR_ANIM_MS);
    animTimer = setTimeout(() => app.classList.remove('qanim'), SIDEBAR_ANIM_MS + 20);
  }
  setCollapsed(!app.classList.contains('qcollapsed'));
}
setCollapsed(!!localStorage.getItem('prq-qcollapsed'));
$('collapseBtn').addEventListener('click', toggleCollapsed);
$('railExpand').addEventListener('click', toggleCollapsed);
// A collapsed queue opens over the Claude column while you hover it. The delays keep it shut when the mouse only
// passes over the rail on its way to the terminal. Hovering the expand button doesn't count: the peek would cover
// it just as you went to click it, and look as if the click had already worked.
const PEEK_OPEN_MS = 250;
const PEEK_CLOSE_MS = 300;
$('queue').addEventListener('mousemove', (e) => {
  if (!$('app').classList.contains('qcollapsed')) return;
  if ($('app').classList.contains('qpeek')) { clearTimeout(peekTimer); peekTimer = null; return; }
  if (e.target.closest('#railExpand')) { clearTimeout(peekTimer); peekTimer = null; return; }
  if (!peekTimer) peekTimer = setTimeout(() => { peekTimer = null; setPeek(true); }, PEEK_OPEN_MS);
});
$('queue').addEventListener('mouseleave', () => {
  clearTimeout(peekTimer);
  peekTimer = $('app').classList.contains('qpeek') ? setTimeout(() => { peekTimer = null; setPeek(false); }, PEEK_CLOSE_MS) : null;
});
// Picking a PR from the peeked queue gives the space back.
$('list').addEventListener('click', (e) => { if (e.target.closest('[data-row]') && $('app').classList.contains('qpeek')) setPeek(false); });

const META_KEYS = {
  KeyB: toggleCollapsed,
  ArrowUp: () => move(false),
  ArrowDown: () => move(true),
  KeyJ: toggleFocus,
  Enter: reviewKey,
  KeyZ: undoLatest,
};
const META_SHIFT_KEYS = {
  KeyA: () => selected && act(selected, 'approve'),
  KeyD: () => selected && act(selected, 'remove-me'),
  KeyM: () => selected && toggleOverride(selected),
  KeyG: () => { const c = cardOf(selected); if (c) window.open(safeUrl(c.url), '_blank', 'noopener'); },
  KeyR: refreshNow,
};

document.addEventListener('keydown', (e) => {
  if (!e.metaKey || e.ctrlKey || e.altKey) return;
  // ⌘Z with nothing pending stays the normal undo (in a text field) rather than doing nothing.
  if (e.code === 'KeyZ' && !e.shiftKey && !pending.size) return;
  // In the terminal, ⌘↩ adds a line to Claude's prompt (term.js), not this shortcut.
  if (e.code === 'Enter' && term.hasFocus()) return;
  const fn = (e.shiftKey ? META_SHIFT_KEYS : META_KEYS)[e.code];
  if (!fn) return;
  e.preventDefault();
  e.stopPropagation();
  fn();
}, true);

// Outside the terminal: arrows move through the queue, ? lists the shortcuts.
document.addEventListener('keydown', (e) => {
  if (term.hasFocus() || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target.closest?.('input, textarea, select')) return;
  if (e.key === '?') toggleKeys();
  else if (e.key === 'Escape') { if ($('keys').hidden) deselect(); else toggleKeys(false); }
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); move(e.key === 'ArrowDown'); }
});

// Drag the gutters to size the Claude column and its review/terminal split; remembered across reloads.
function dragGutter(id, cssVar, value) {
  const saved = localStorage.getItem(`prq-${cssVar}`);
  if (saved) document.documentElement.style.setProperty(`--${cssVar}`, saved);
  const g = $(id);
  g.addEventListener('pointerdown', (e) => {
    g.setPointerCapture(e.pointerId);
    g.classList.add('drag');
    const move = (ev) => document.documentElement.style.setProperty(`--${cssVar}`, `${value(ev)}px`);
    const up = () => {
      g.classList.remove('drag');
      g.removeEventListener('pointermove', move);
      localStorage.setItem(`prq-${cssVar}`, getComputedStyle(document.documentElement).getPropertyValue(`--${cssVar}`).trim());
      term.refit();
    };
    g.addEventListener('pointermove', move);
    g.addEventListener('pointerup', up, { once: true });
  });
}
dragGutter('qgutter', 'queue-w', (ev) => Math.max(220, Math.min(600, ev.clientX)));
dragGutter('gutter', 'claude-w', (ev) => Math.max(420, Math.min(window.innerWidth - 700, ev.clientX - $('queue').offsetWidth)));
dragGutter('hgutter', 'top-h', (ev) => {
  const box = $('claude').getBoundingClientRect();
  return Math.max(80, Math.min(box.height - 160, ev.clientY - box.top));
});

// Theme of the PR column (description and diff): follow the system, or force light or dark.
const THEMES = {
  system: ['Match the system', '<circle cx="8" cy="8" r="5.5"/><path d="M8 2.5a5.5 5.5 0 0 1 0 11z" fill="currentColor"/>'],
  light: ['Light', '<circle cx="8" cy="8" r="2.75"/><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.06 1.06M11.54 11.54l1.06 1.06M3.4 12.6l1.06-1.06M11.54 4.46l1.06-1.06"/>'],
  dark: ['Dark', '<path d="M13.2 9.6A5.5 5.5 0 0 1 6.4 2.8a5.5 5.5 0 1 0 6.8 6.8z"/>'],
};
const themeSwitch = (current) => `<div class="theme" role="radiogroup" aria-label="PR column theme">${Object.entries(THEMES).map(([t, [label, icon]]) =>
  `<button type="button" role="radio" aria-checked="${t === current}" aria-label="${label}" title="${label}" data-theme-set="${t}"><svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">${icon}</svg></button>`).join('')}</div>`;
function applyTheme(t) {
  if (t === 'system') delete $('pr').dataset.theme; else $('pr').dataset.theme = t;
  const c = cardOf(selected);
  if (c && shownPr === c.key) renderInfo(c);
}
function setTheme(t) {
  if (!THEMES[t]) return;
  localStorage.setItem('prq-theme', t);
  applyTheme(t);
}
applyTheme(localStorage.getItem('prq-theme') || 'system');

// ---- Start
if (!TOKEN) {
  $('sub').textContent = 'Open the app with the link the server printed (it carries the access token).';
} else {
  api('POST', '/api/state', { op: 'seen' }).then((r) => { baseline = r.previous; render(); }).catch(() => {});
  connectEvents();
}
// Keep "Updated" and "next ~" honest while the window stays open.
setInterval(() => { if (snapshot) renderQueue(); if (!selected) renderTop(); }, 60_000);
window.addEventListener('focus', () => {
  const last = refreshStatus.at || snapshot?.generated_at;
  if (TOKEN && !refreshStatus.running && (!last || Date.now() - new Date(last) > REFOCUS_REFRESH_MS)) refreshNow();
});
