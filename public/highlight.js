// Syntax highlighting for diff lines, with highlight.js grammars loaded on demand by file type.

import hljs from '/vendor/hljs/es/core.min.js';

const BY_EXT = {
  rb: 'ruby', rake: 'ruby', gemspec: 'ruby', ru: 'ruby', erb: 'erb',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript',
  json: 'json', yml: 'yaml', yaml: 'yaml', toml: 'ini', ini: 'ini',
  css: 'css', scss: 'scss', less: 'less', html: 'xml', htm: 'xml', xml: 'xml', svg: 'xml',
  sql: 'sql', sh: 'bash', bash: 'bash', zsh: 'bash', md: 'markdown', py: 'python', go: 'go', rs: 'rust',
  java: 'java', kt: 'kotlin', swift: 'swift', php: 'php', graphql: 'graphql', gql: 'graphql',
};
const BY_NAME = { Gemfile: 'ruby', Rakefile: 'ruby', Brewfile: 'ruby', Dockerfile: 'dockerfile', Makefile: 'makefile' };
// Grammars that embed others (ERB holds HTML and Ruby; HTML holds CSS and JS).
const NEEDS = { erb: ['xml', 'ruby'], xml: ['css', 'javascript'], markdown: ['xml'] };
// Highlighting cost grows with input; past this a file stays plain.
const MAX_CHARS = 200_000;

const loading = new Map();

export function langFor(path) {
  const base = String(path).split('/').pop();
  if (BY_NAME[base]) return BY_NAME[base];
  const ext = base.includes('.') ? base.split('.').pop().toLowerCase() : '';
  return BY_EXT[ext] || null;
}

function load(name) {
  if (!loading.has(name)) {
    loading.set(name, Promise.all([
      import(`/vendor/hljs/es/languages/${name}.min.js`).then((m) => hljs.registerLanguage(name, m.default)),
      ...(NEEDS[name] || []).map(load),
    ]).catch(() => {}));
  }
  return loading.get(name);
}

/** Load the grammars a diff's files need. Never rejects: a missing grammar just leaves that file plain. */
export function loadLanguages(files) {
  return Promise.all([...new Set(files.map((f) => langFor(f.path)).filter(Boolean))].map(load));
}

// hljs output is text plus <span class=…> and </span>; split it into lines, closing and reopening
// the spans that cross each line break so every line is balanced on its own.
function splitLines(html) {
  const lines = [];
  const open = [];
  let cur = '';
  for (const part of html.split(/(<span [^>]*>|<\/span>|\n)/)) {
    if (part === '\n') { lines.push(cur + '</span>'.repeat(open.length)); cur = open.join(''); }
    else if (part.startsWith('<span ')) { open.push(part); cur += part; }
    else if (part === '</span>') { open.pop(); cur += part; }
    else cur += part;
  }
  lines.push(cur + '</span>'.repeat(open.length));
  return lines;
}

/**
 * Give each line of `f` an `h` with its highlighted HTML. Each hunk's old side (context and removed
 * lines) and new side (context and added lines) are highlighted as whole blocks, so strings and
 * comments that span lines come out right.
 */
export function highlightFile(f) {
  if (f.highlighted) return;
  f.highlighted = true;
  const lang = langFor(f.path);
  if (!lang || !hljs.getLanguage(lang)) return;
  if (f.hunks.reduce((n, h) => n + h.lines.reduce((m, l) => m + l.text.length + 1, 0), 0) > MAX_CHARS) return;
  for (const h of f.hunks) {
    for (const side of ['del', 'add']) {
      const lines = h.lines.filter((l) => l.t === 'ctx' || l.t === side);
      if (!lines.length) continue;
      let out;
      try { out = splitLines(hljs.highlight(lines.map((l) => l.text).join('\n'), { language: lang, ignoreIllegals: true }).value); }
      catch { continue; }
      // Context lines take the new side's colors.
      lines.forEach((l, i) => { if (l.t === side || side === 'add') l.h = out[i]; });
    }
  }
}
