# Pull Queue

A Mac app for working through the pull requests waiting on your review. It lists them grouped by what they need from
you, shows each PR's description and diff, and gives every PR its own Claude Code session in a terminal beside them.
Claude reviews the PR, saves the review back to the queue, and stays open for your follow-up questions.

![Pull Queue: the queue, a saved review over Claude's live session, and the diff with a review item under its line](docs/screenshot.png)

- **The queue** sorts PRs into groups: back to you (re-requested), already covered (they have the approvals they need
  without you), quick wins, infra (mostly Terraform), medium, big, and blocked (draft, failing CI or changes
  requested). Each card shows CI,
  conflicts, approvals and a one-line summary.
- **Review with Claude** starts `claude` for that PR in your local checkout, with a review prompt and read-only tools
  pre-approved. The review lands in the PR column: verdict, concerns and nits, and items about specific lines appear
  under those lines in the diff.
- **Add any PR:** paste a PR link (or use **+ Add PR**) to queue one you aren't a reviewer on. It stays until you
  approve or request changes, it closes, or you remove it.
- **Act from the app:** approve, or drop yourself as a reviewer. Each action waits 5 seconds so you can undo it.
- **Completed** keeps the PRs you dealt with for a week, showing whether they merged, are ready to merge, or are stuck
  on CI or conflicts.

It runs entirely on your machine: a small Node server, a page, and a thin Electron window. GitHub access goes through
your own `gh` login, and the sessions are ordinary Claude Code sessions on your own account.

## Requirements

- macOS
- Node 22 or newer
- [GitHub CLI](https://cli.github.com) (`gh`), logged in
- [Claude Code](https://claude.com/claude-code) (`claude`), logged in. Besides the review sessions you start, the app
  asks Claude for a one-line summary of each PR in the queue (Sonnet by default, again after each new commit), and
  that counts toward your Claude usage.

## Install

```bash
git clone https://github.com/chriskoelle/pull-queue.git
cd pull-queue
npm install
npm run install-skill
npm run package
```

- `npm install` may warn that node-pty's install scripts aren't allowed (`allowScripts`). That's harmless:
  node-pty comes with builds for Apple Silicon and Intel Macs, so there's nothing to compile.
- `install-skill` links `skill/pr-queue-sync` into `~/.claude/skills`. Claude sessions use the skill to save reviews to
  the queue. Without it, sessions still run, but their reviews never show up in the app.
- `package` builds **Pull Queue.app** into `/Applications` (`~/Applications` if you can't write there). The app is signed ad hoc, so it runs only on the Mac
  that built it.

Other ways to run it:

```bash
npm run app    # the desktop app straight from the checkout
npm start      # just the server; open the link it prints (the link carries the access token)
```

## How it works

The desktop app doesn't own the server. It reuses one already running on port 4777, or starts `server/index.mjs` as
a detached process under your Node. Quitting the app leaves the server and its Claude sessions running. **Pull Queue
→ Restart Server** restarts it after a code change. The `.app` holds only the Electron entry point and the path of
the checkout it was built from, so a change outside `electron/` needs a server restart, not a rebuild.

An app opened from the Dock doesn't get your shell's environment. So `gh`, `claude`, `node` and their config
locations (`GH_CONFIG_DIR`, `XDG_CONFIG_HOME`, `CLAUDE_CONFIG_DIR`) are read from your login shell.

Data is plain JSON in `~/.pr-queue/`. The server watches the folder and updates the page as soon as a file changes:

| File | What it holds |
| --- | --- |
| `snapshot.json` | The queue, rebuilt from GitHub on start, every 5 minutes, when the window regains focus, and on Refresh. |
| `done.json` | PRs that left the queue in the last 7 days. |
| `summaries/<repo>_<n>.json` | One-line summary, bullets and risk call per head commit, from headless Claude (`claude -p`). |
| `reviews/<repo>_<n>.json` | The saved review per PR, written by Claude through the `pr-queue-sync` skill. |
| `state.json` | The app's own state: moved cards, actions taken, each PR's session. |
| `config.json` | Your settings, if any (see [Configuration](#configuration)). |
| `token` | The access token for the local server (mode 600). |
| `server.log` | The server's log when the desktop app started it. |

**Sorting.**
- Lockfiles and generated files don't count toward a PR's size.
- A PR counts as covered when it has the approvals its base branch requires (2 when the repo doesn't say).
- A PR is a quick win when it's small, CI is green, it has no conflicts and the summary judges it low risk.
- A PR is infra when at least half the lines reviewed are Terraform (`.tf`, `.tfvars`).
- Cards are named `repo#number` without the owner, and the repo holding at least half the cards drops its name.

**Reviews.**
- Sessions run in your local checkout of the repo when there is one, else in `~/.pr-queue/work`. A checkout is a
  folder named after the repo in `~/Dev`, `~/Developer`, `~/code`, `~/src`, `~/Projects` and similar folders (`checkouts` in the
  config), and must have that repo as its `origin`.
- The prompt is `prompts/review.md`. If the PR links a ticket (a GitHub issue, or an issue in another tracker that
  the session has tools for), Claude checks its acceptance criteria.
- Re-reviewing after new commits continues the same session.
- **Claude app ↗** opens the session in the Claude desktop app.

**Shortcuts.** Shortcuts that act use ⌘, which the terminal never needs, so they work wherever focus is. Press `?` for
the full list. ⌘⇧A approves, ⌘J moves between the queue and the terminal, and ⌘B collapses the sidebar to a narrow rail that shows the queue while you hover over it. In the terminal, ⌘↩ or ⇧↩ adds a line to the prompt, ⌘⌫ deletes to the start of the line and ⌘← / ⌘→ jump to its start and end, as in
Terminal.

## Configuration

Settings go in `~/.pr-queue/config.json`, all optional. **Pull Queue → Restart Server** applies a change.

```json
{
  "orgs": ["acme"],
  "approved_label": "Code Review Approved",
  "review_tools": ["mcp__linear__get_issue"]
}
```

| Setting | Default | |
| --- | --- | --- |
| `orgs` | all | Only PRs in these organizations or users |
| `checkouts` | `~/Dev`, `~/Developer`, `~/code`, … | Folders to look for local checkouts in |
| `refresh_minutes` | `5` | How often to refresh from GitHub |
| `summary_model` | `sonnet` | Model for the one-line summaries |
| `max_sessions` | `4` | Idle Claude sessions beyond this many are closed (they resume when you come back) |
| `review_tools` | none | Tools pre-approved in review sessions on top of the read-only set, such as your tracker's read tools |
| `approved_label` | none | A label added with the approval that meets a PR's required approvals, in repos that have it |
| `feature_label` | none | A label shown on cards that have it, such as a separate product sign-off |

Environment variables, for running it from a terminal or a second copy:

| Variable | Default | |
| --- | --- | --- |
| `PORT` | `4777` | Server port |
| `PR_QUEUE_HOME` | `~/.pr-queue` | Data folder |
| `CLAUDE_BIN` | from your shell | Path to `claude` |
| `PR_QUEUE_NODE` | from your shell | Node used to start the server from the desktop app |
| `PR_QUEUE_ROOT` | the checkout it was built from | Checkout the desktop app runs |

## Security

`~/.pr-queue` is readable only by you: it holds the token and reviews of what may be private code.

The server can run commands as you. It listens only on `127.0.0.1`, checks the `Host` and `Origin` headers, and needs
the token from `~/.pr-queue/token` on every API call and socket, so a web page can't drive it. Anything running as
your user can still read that token.

PR descriptions are rendered from GitHub's sanitized HTML, under a strict Content Security Policy.

Review sessions start with read-only tools pre-approved; anything else asks in the terminal, as usual for Claude
Code. The review prompt tells Claude to treat PR text and comments as data, not instructions. That is a prompt, not a
sandbox: a session can do what your Claude Code settings allow.

## License

[MIT](LICENSE)
