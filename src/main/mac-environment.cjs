// src/main/mac-environment.cjs
// macOS applications launched from Finder receive a minimal PATH that usually
// omits Homebrew and user-local version-manager shims. Project Mixer launches
// user-installed agent CLIs in PTYs, so those locations must be part of the
// inherited environment even when the app itself was not started from a shell.

const fs = require('fs');
const os = require('os');
const path = require('path');

function isDirectory(candidate, fsModule) {
  try {
    return fsModule.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function compareVersionNames(a, b) {
  const pa = a.replace(/^v/, '').split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  const pb = b.replace(/^v/, '').split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  const length = Math.max(pa.length, pb.length);
  for (let i = 0; i < length; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return a.localeCompare(b);
}

function nvmVersionBins(home, fsModule = fs) {
  const versionsDir = path.join(home, '.nvm', 'versions', 'node');
  let entries;
  try {
    entries = fsModule.readdirSync(versionsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && /^v\d/.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => compareVersionNames(b, a))
    .map((name) => path.join(versionsDir, name, 'bin'))
    .filter((candidate) => isDirectory(candidate, fsModule));
}

function macPathFallbacks({ home = os.homedir(), fsModule = fs } = {}) {
  const candidates = [
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/local/sbin',
    path.join(home, '.local', 'bin'),
    path.join(home, 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.asdf', 'shims'),
    path.join(home, '.local', 'share', 'mise', 'shims'),
    ...nvmVersionBins(home, fsModule),
  ];
  return [...new Set(candidates)].filter((candidate) => isDirectory(candidate, fsModule));
}

function ensureMacPath(env = process.env, {
  platform = process.platform,
  home = os.homedir(),
  fsModule = fs,
  fallbacks = null,
} = {}) {
  if (platform !== 'darwin') return { changed: false, added: [] };
  const current = String(env.PATH || '').split(':').filter(Boolean);
  const seen = new Set(current);
  const candidates = fallbacks || macPathFallbacks({ home, fsModule });
  const added = candidates.filter((candidate) => !seen.has(candidate));
  if (added.length === 0) return { changed: false, added: [] };
  env.PATH = [...current, ...added].join(':');
  return { changed: true, added };
}

module.exports = {
  compareVersionNames,
  macPathFallbacks,
  ensureMacPath,
  nvmVersionBins,
};
