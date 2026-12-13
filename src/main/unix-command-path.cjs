// src/main/unix-command-path.cjs
// posix_spawnp does not use a shell's PATH lookup rules in every launch
// context. Resolve bare Unix command names before spawning so agent CLIs
// installed by Homebrew or user-local version managers work when the app is
// launched from Finder.

const fs = require('fs');
const path = require('path');

function resolveUnixCommandPath(command, { env = process.env, fsModule = fs, pathModule = path } = {}) {
  if (typeof command !== 'string' || command.includes('/')) return command;
  const dirs = String(env.PATH || '').split(':').filter(Boolean);
  for (const dir of dirs) {
    const candidate = pathModule.resolve(dir, command);
    try {
      fsModule.accessSync(candidate, fsModule.constants.X_OK);
      if (!fsModule.statSync(candidate).isDirectory()) return candidate;
    } catch { /* ignore unreadable entries */ }
  }
  return command;
}

module.exports = { resolveUnixCommandPath };
