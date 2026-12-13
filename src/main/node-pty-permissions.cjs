// src/main/node-pty-permissions.cjs
// node-pty 1.x ships darwin prebuilds whose spawn-helper is archived without
// the executable bit. posix_spawnp then fails before any shell can start.
// The helper is a small executable (not a library), so restore the bit on the
// copies Project Mixer controls: development installs and unpacked app files.

const fs = require('fs');
const path = require('path');

function defaultNodePtyRoots(projectRoot = path.resolve(__dirname, '..', '..')) {
  if (projectRoot.includes('app.asar.unpacked')) {
    return [path.join(projectRoot, 'node_modules', 'node-pty')];
  }
  if (projectRoot.includes('app.asar')) {
    return [path.join(projectRoot.replace('app.asar', 'app.asar.unpacked'), 'node_modules', 'node-pty')];
  }
  return [path.join(projectRoot, 'node_modules', 'node-pty')];
}

function existingFile(candidate, fsModule) {
  try {
    return fsModule.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function unique(values) {
  return [...new Set(values)];
}

function findSpawnHelpers(nodePtyRoot, fsModule = fs) {
  const helpers = [
    path.join(nodePtyRoot, 'build', 'Release', 'spawn-helper'),
    path.join(nodePtyRoot, 'build', 'Debug', 'spawn-helper'),
  ];
  const prebuilds = path.join(nodePtyRoot, 'prebuilds');
  let entries = [];
  try {
    entries = fsModule.readdirSync(prebuilds, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    helpers.push(path.join(prebuilds, entry.name, 'spawn-helper'));
  }
  return unique(helpers).filter((candidate) => existingFile(candidate, fsModule));
}

function ensureExecutable(file, fsModule = fs) {
  const stat = fsModule.statSync(file);
  // Normalize incomplete archived modes such as 0444 or 0344 to a normal
  // executable mode instead of trusting only the owner-execute bit.
  if ((stat.mode & 0o555) === 0o555) return false;
  fsModule.chmodSync(file, (stat.mode & 0o7777) | 0o755);
  return true;
}

function ensureNodePtySpawnHelpersExecutable({ nodePtyRoots = defaultNodePtyRoots(), fsModule = fs } = {}) {
  const result = { checked: 0, fixed: [], failed: [] };
  for (const root of nodePtyRoots) {
    for (const helper of findSpawnHelpers(root, fsModule)) {
      result.checked++;
      try {
        if (ensureExecutable(helper, fsModule)) result.fixed.push(helper);
      } catch (error) {
        result.failed.push({ path: helper, error: error.message });
      }
    }
  }
  return result;
}

module.exports = {
  defaultNodePtyRoots,
  ensureNodePtySpawnHelpersExecutable,
  findSpawnHelpers,
};

if (require.main === module) {
  const result = ensureNodePtySpawnHelpersExecutable();
  if (result.fixed.length > 0) {
    console.log(`[node-pty] restored executable permission on ${result.fixed.length} spawn-helper file(s)`);
  }
  for (const failure of result.failed) {
    console.error(`[node-pty] could not make spawn-helper executable: ${failure.path}: ${failure.error}`);
  }
  if (result.failed.length > 0) process.exitCode = 1;
}
