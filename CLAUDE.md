# CLAUDE.md

Pull Queue is a local Mac app for reviewing GitHub pull requests with Claude Code. See README.md for what it does and
how it fits together; this file covers working on the code.

## Layout

- `server/`: Node 22 ESM, no framework and no build step.
  - `index.mjs`: the HTTP API, the WebSocket endpoints, and the auth checks (token, Host, Origin).
  - `refresh.mjs`: builds the queue from GitHub with one GraphQL search, and keeps the Completed list.
  - `github.mjs`: `gh` calls and the actions (approve, drop me, label).
  - `terminals.mjs`: the per-PR Claude Code sessions in node-pty.
  - `summarize.mjs`: headless `claude -p` summaries, one per head commit.
  - `store.mjs`: the JSON files in `~/.pr-queue`, with atomic writes and a folder watcher.
  - `config.mjs`: `~/.pr-queue/config.json`, read once at start. Settings live there rather than in environment
    variables, which an app opened from the Dock never sees.
  - `shell.mjs`: reads `PATH` and other variables from the user's login shell.
- `public/`: the page, plain ES modules served as is: `app.js` (queue and PR column), `diff.js`, `term.js` (xterm),
  `util.js`, `app.css`.
- `electron/main.mjs`: a thin window that reuses or starts the server. `scripts/package.mjs` builds the `.app`.
- `prompts/review.md`: the review session's appended system prompt.
- `skill/pr-queue-sync/SKILL.md`: the Claude Code skill that writes reviews into `~/.pr-queue/reviews`. Its JSON
  format is a contract with `public/app.js` and older review files, so keep the two in step.

## Running it

- `npm start` runs the server. Use `npm run dev` to restart it on file changes.
- The server and page run from the checkout. A page change needs a reload (⌘R). A server change needs **Pull Queue
  → Restart Server…**. Only a change in `electron/`, or to the icon, needs `npm run package`.
- Restarting the server ends any open Claude sessions; they resume next time the PR is opened.
- To try changes without touching the real queue, run a second server with `PORT=4778 PR_QUEUE_HOME=<scratch dir>`.
  It still refreshes from GitHub. Copy `config.json` (and the other files, for the same queue) into the scratch dir.

## Data

- Cards are keyed `repo#number` and carry `slug` (`owner/name`); every GitHub call takes the slug. Older cards in
  `done.json` may lack it and fall back to their URL.
- Nothing about a particular organization, tracker or label belongs in the code: put it behind a setting in
  `config.mjs` with an off-by-default value.

## Conventions

- No dependencies beyond the few in package.json, and no bundler, transpiler or TypeScript. Keep it that way unless
  there's a strong reason.
- Escape everything that reaches HTML with `esc()` from `public/util.js`. The CSP forbids inline scripts.
- Anything that acts on GitHub runs only from an explicit click in the app, through the user's own `gh` login.
- Comments explain why, not what, in a line or two.
- There is no test suite. Check changes in the running app; the in-app browser at `http://127.0.0.1:<port>/?t=<token>`
  works for the page.
