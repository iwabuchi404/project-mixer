// scripts/mac-after-pack.cjs
// Electron's unpacked darwin binary is linker-adhoc-signed. That exact
// unsigned-runtime cdhash is treated as revoked by recent macOS systems, so a
// locally opened unsigned app can be moved to Trash before it ever starts.
// Re-sign the bundle with a normal local ad-hoc signature before electron-
// builder attempts real signing. A Developer ID signature, when configured,
// replaces this later in the build; otherwise the app remains unsigned for
// Gatekeeper purposes but is no longer mistaken for the revoked runtime.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

async function macAfterPack(context) {
  if (context.electronPlatformName !== 'darwin' || process.platform !== 'darwin') return;
  const appName = fs.readdirSync(context.appOutDir).find((entry) => entry.endsWith('.app'));
  if (!appName) return;
  const appPath = path.join(context.appOutDir, appName);
  execFileSync('codesign', ['--deep', '--force', '--sign', '-', appPath], { stdio: 'inherit' });
}

module.exports = macAfterPack;
