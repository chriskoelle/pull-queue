// Unified diff (from `gh pr diff`) to HTML, with review items shown under the lines they're about.

import { esc } from './util.js';
import { highlightFile } from './highlight.js';

const COLLAPSE_LINES = 1500;
const NOISE = /(^|\/)(package-lock\.json|yarn\.lock|Gemfile\.lock|pnpm-lock\.yaml|structure\.sql|schema\.rb)$|\.(min\.js|map|snap)$/;

export function parseDiff(text) {
  const files = [];
  let file = null, hunk = null, oldN = 0, newN = 0;
  for (const line of String(text).split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git a\/(.*) b\/(.*)$/);
      file = { oldPath: m?.[1] || '', path: m?.[2] || '', hunks: [], adds: 0, dels: 0, status: 'modified', binary: false };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;
    if (!hunk) {
      if (line.startsWith('new file')) file.status = 'added';
      else if (line.startsWith('deleted file')) file.status = 'deleted';
      else if (line.startsWith('rename from ')) file.status = 'renamed';
      else if (line.startsWith('Binary files')) file.binary = true;
      else if (line.startsWith('+++ ') && line !== '+++ /dev/null') file.path = line.slice(6);
    }
    const h = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (h) {
      oldN = Number(h[1]); newN = Number(h[2]);
      hunk = { header: line, lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    const kind = line[0];
    if (kind === '+') { hunk.lines.push({ t: 'add', n: newN++, text: line.slice(1) }); file.adds++; }
    else if (kind === '-') { hunk.lines.push({ t: 'del', o: oldN++, text: line.slice(1) }); file.dels++; }
    else if (kind === ' ') hunk.lines.push({ t: 'ctx', o: oldN++, n: newN++, text: line.slice(1) });
    else if (kind === '\\') hunk.lines.push({ t: 'meta', text: line });
  }
  return files;
}

const fileId = (i) => `f${i}`;
export const lineId = (fi, n) => `f${fi}-L${n}`;

// Which file an item's path means: exact, else the one it's a suffix of (Claude may drop a leading dir).
export function findFile(files, path) {
  if (!path) return -1;
  const p = String(path).replace(/^\.?\//, '');
  const exact = files.findIndex((f) => f.path === p);
  if (exact >= 0) return exact;
  return files.findIndex((f) => f.path.endsWith(`/${p}`) || p.endsWith(`/${f.path}`));
}

function annoRow(it) {
  // A dismissed finding folds to one muted line, so it stays findable without crowding the code.
  if (it.dismissed) return `<tr class="anno gone"><td colspan="3"><details><summary><span class="kind">${esc(it.id)}</span><span class="txt">${esc(it.text)}</span></summary></details></td></tr>`;
  return `<tr class="anno"><td colspan="3"><span class="kind">${esc(it.id)}</span><span>${esc(it.text)}</span></td></tr>`;
}

function renderFile(f, fi, notes, opened) {
  const lines = f.hunks.reduce((n, h) => n + h.lines.length, 0);
  const collapsed = !opened.has(f.path) && (NOISE.test(f.path) || lines > COLLAPSE_LINES) && !notes.size;
  const head = `<summary><span class="path" title="${esc(f.path)}">${esc(f.status === 'renamed' ? `${f.oldPath} → ${f.path}` : f.path)}</span>${f.status === 'added' ? '<span class="ok">new</span>' : f.status === 'deleted' ? '<span class="bad">deleted</span>' : ''}<span class="n"><span class="ok">+${f.adds}</span> <span class="bad">−${f.dels}</span></span></summary>`;
  if (f.binary) return `<details class="file" id="${fileId(fi)}" open data-path="${esc(f.path)}">${head}<div class="big">Binary file</div></details>`;
  if (collapsed) return `<details class="file" id="${fileId(fi)}" data-path="${esc(f.path)}" data-lazy="1">${head}<div class="big">${lines} lines, collapsed. Open to show.</div></details>`;
  highlightFile(f);
  const rows = [];
  const placed = new Set();
  for (const h of f.hunks) {
    rows.push(`<tr class="hunk"><td class="ln"></td><td class="ln"></td><td class="c">${esc(h.header)}</td></tr>`);
    for (const l of h.lines) {
      if (l.t === 'meta') { rows.push(`<tr><td class="ln"></td><td class="ln"></td><td class="c mute">${esc(l.text)}</td></tr>`); continue; }
      const cls = l.t === 'add' ? 'add' : l.t === 'del' ? 'del' : '';
      const id = l.n ? ` id="${lineId(fi, l.n)}"` : '';
      rows.push(`<tr class="${cls}"${id}><td class="ln">${l.o ?? ''}</td><td class="ln">${l.n ?? ''}</td><td class="c">${l.h ?? (esc(l.text) || ' ')}</td></tr>`);
      if (l.n && notes.has(l.n)) { for (const it of notes.get(l.n)) rows.push(annoRow(it)); placed.add(l.n); }
    }
  }
  // Items on lines outside the diff's hunks go at the top of the file.
  const stray = [...notes.entries()].filter(([n]) => !placed.has(n)).flatMap(([n, its]) => its.map((it) => ({ ...it, text: `line ${n}: ${it.text}` })));
  return `<details class="file" id="${fileId(fi)}" open data-path="${esc(f.path)}">${head}<table class="code"><colgroup><col class="lnc"><col class="lnc"><col></colgroup>${stray.map(annoRow).join('')}${rows.join('')}</table></details>`;
}

/** Render the diff; items are review items with optional file/line. `opened` holds paths you expanded. */
export function renderDiff(files, items, opened, listOpen = false) {
  if (!files.length) return '<p class="mute">No changes in the diff.</p>';
  const byFile = new Map();
  for (const it of items) {
    const fi = findFile(files, it.file);
    const n = Number(it.line);
    if (fi < 0 || !Number.isInteger(n)) continue;
    if (!byFile.has(fi)) byFile.set(fi, new Map());
    const m = byFile.get(fi);
    if (!m.has(n)) m.set(n, []);
    m.get(n).push(it);
  }
  const list = files.map((f, i) => `<li><a href="#${fileId(i)}" data-jump="${fileId(i)}">${esc(f.path)}</a> <span class="ok">+${f.adds}</span> <span class="bad">−${f.dels}</span></li>`).join('');
  const adds = files.reduce((n, f) => n + f.adds, 0), dels = files.reduce((n, f) => n + f.dels, 0);
  return `<details class="dlist" data-keep="files"${listOpen ? ' open' : ''}><summary class="dhead"><h3>${files.length} file${files.length === 1 ? '' : 's'}</h3><span><span class="ok">+${adds}</span> <span class="bad">−${dels}</span></span></summary>
    <ul class="dfiles">${list}</ul></details>
    ${files.map((f, i) => renderFile(f, i, byFile.get(i) || new Map(), opened)).join('')}`;
}

export { renderFile };
