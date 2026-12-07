// Links the pr-queue-sync skill into Claude Code's skills folder, so every Claude session (the app's review
// sessions included) saves reviews to the queue. A link, not a copy: the skill updates with this checkout.
// A skill already installed there that isn't this link is moved to ~/.pr-queue/skill-backups first.

import { lstatSync, mkdirSync, readlinkSync, renameSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = resolve(dirname(fileURLToPath(import.meta.url)), '../skill/pr-queue-sync');
const skills = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'skills');
const target = join(skills, 'pr-queue-sync');
const dataDir = process.env.PR_QUEUE_HOME || join(homedir(), '.pr-queue');

let existing = null;
try { existing = lstatSync(target); } catch { /* not installed */ }

if (existing?.isSymbolicLink() && resolve(skills, readlinkSync(target)) === source) {
  console.log(`Already installed: ${target} -> ${source}`);
  process.exit(0);
}
if (existing) {
  const backups = join(dataDir, 'skill-backups');
  mkdirSync(backups, { recursive: true });
  const backup = join(backups, `pr-queue-sync-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  renameSync(target, backup);
  console.log(`Moved the old skill to ${backup}`);
}
mkdirSync(skills, { recursive: true });
symlinkSync(source, target);
console.log(`Installed: ${target} -> ${source}`);
