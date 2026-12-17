// Builds "Pull Queue.app" and installs it in /Applications (~/Applications without write access there).
//
// The bundle holds only electron/main.mjs and this checkout's path; the server and page run from the checkout (see
// main.mjs), so rebuild only after changing electron/ or the icon, or moving the checkout. Not signed for
// distribution: an ad-hoc signature is enough on the Mac that built it.

import { packager } from '@electron/packager';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const NAME = 'Pull Queue';
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' });

// macOS wants an .icns with every size from 16 to 1024.
const work = mkdtempSync(join(tmpdir(), 'pull-queue-'));
const iconset = join(work, 'icon.iconset');
mkdirSync(iconset);
for (const size of [16, 32, 128, 256, 512]) {
  for (const [scale, suffix] of [[1, ''], [2, '@2x']]) {
    const px = String(size * scale);
    run('/usr/bin/sips', ['-z', px, px, join(ROOT, 'electron/icon.png'), '--out', join(iconset, `icon_${size}x${size}${suffix}.png`)]);
  }
}
run('/usr/bin/iconutil', ['-c', 'icns', iconset, '-o', join(work, 'icon.icns')]);

const [out] = await packager({
  dir: ROOT,
  name: NAME,
  appBundleId: process.env.PR_QUEUE_BUNDLE_ID || 'local.pull-queue',
  icon: join(work, 'icon.icns'),
  out: join(ROOT, 'dist'),
  overwrite: true,
  asar: false,
  prune: false,
  // Only the Electron entry point and package.json go in the bundle, plus where this checkout is.
  ignore: (path) => path !== '' && !/^\/(package\.json|electron(\/main\.mjs)?)$/.test(path),
  afterCopy: [async ({ buildPath }) => {
    writeFileSync(join(buildPath, 'electron/build.json'), `${JSON.stringify({ root: ROOT })}\n`);
  }],
});

const built = join(out, `${NAME}.app`);
run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', built]);

// /Applications is where Finder and the Dock look; a non-admin account can't write there, so fall back to ~/Applications.
const install = (dir) => {
  const dest = join(dir, `${NAME}.app`);
  mkdirSync(dir, { recursive: true });
  rmSync(dest, { recursive: true, force: true });
  cpSync(built, dest, { recursive: true, verbatimSymlinks: true });
  return dest;
};
const userCopy = join(homedir(), 'Applications', `${NAME}.app`);
let dest;
try {
  dest = install('/Applications');
  rmSync(userCopy, { recursive: true, force: true }); // from earlier builds, which installed there
} catch (e) {
  if (e.code !== 'EACCES' && e.code !== 'EPERM') throw e;
  dest = install(dirname(userCopy));
}
rmSync(work, { recursive: true, force: true });
console.log(`Installed ${dest}`);
