// What the user's login shell knows that this process may not.
//
// An app opened from the Dock doesn't get the login shell's environment: no PATH entries from Homebrew, mise or
// ~/.local/bin, and no config locations such as GH_CONFIG_DIR or XDG_CONFIG_HOME. Without them gh can read a
// stale login and `claude` isn't found. The shell is asked once; anything set in this process's own environment
// wins over it.

import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

const VARS = ['PATH', 'GH_CONFIG_DIR', 'XDG_CONFIG_HOME', 'CLAUDE_CONFIG_DIR'];
const COMMANDS = ['gh', 'claude'];

let cached;
function ask() {
  if (cached) return cached;
  cached = { vars: {}, commands: {} };
  const script = [
    ...VARS.map((v) => `printf '\\n@@var %s=%s' ${v} "$${v}"`),
    ...COMMANDS.map((c) => `printf '\\n@@cmd %s=%s' ${c} "$(command -v ${c})"`),
    "printf '\\n'",
  ].join('; ');
  try {
    const out = execFileSync(process.env.SHELL || '/bin/zsh', ['-lic', script], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });
    for (const [, kind, key, value] of out.matchAll(/^@@(var|cmd) ([A-Z_a-z]+)=(.*)$/gm)) {
      if (value) cached[kind === 'var' ? 'vars' : 'commands'][key] = value;
    }
  } catch { /* fall back to this process's own environment */ }
  return cached;
}

/** A variable from this process's environment, else from the login shell. */
export const shellVar = (name) => process.env[name] || ask().vars[name] || undefined;

/** The absolute path of a command as the login shell finds it, else the bare name for PATH lookup. */
export const which = (cmd) => ask().commands[cmd] || cmd;

/** PATH for child processes: the login shell's, then ours, then the usual install locations. */
export function childPath() {
  const usual = [join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
  return [...new Set([ask().vars.PATH, process.env.PATH, ...usual].filter(Boolean).join(':').split(':'))].join(':');
}

export const claudeBin = () => process.env.CLAUDE_BIN || which('claude');
export const claudeConfigDir = () => shellVar('CLAUDE_CONFIG_DIR') || join(homedir(), '.claude');
