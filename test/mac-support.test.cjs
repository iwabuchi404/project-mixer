const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ensureMacPath, nvmVersionBins } = require('../src/main/mac-environment.cjs');
const { defaultNodePtyRoots, ensureNodePtySpawnHelpersExecutable, findSpawnHelpers } = require('../src/main/node-pty-permissions.cjs');
const { resolveUnixCommandPath } = require('../src/main/unix-command-path.cjs');

test('ensureMacPath appends existing user-local command directories once', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-mac-path-'));
  const localBin = path.join(home, '.local', 'bin');
  fs.mkdirSync(localBin, { recursive: true });
  const env = { PATH: `/usr/bin:/bin:${localBin}` };
  const first = ensureMacPath(env, { platform: 'darwin', home, fallbacks: [localBin] });
  assert.equal(first.changed, false, 'already-present directories are not duplicated');
  assert.equal(env.PATH.split(':').filter((entry) => entry === localBin).length, 1);

  delete env.PATH;
  const missing = ensureMacPath(env, { platform: 'darwin', home, fallbacks: [localBin] });
  assert.equal(missing.changed, true);
  assert.ok(env.PATH.split(':').includes(localBin));

  const before = env.PATH;
  const second = ensureMacPath(env, { platform: 'darwin', home, fallbacks: [localBin] });
  assert.equal(second.changed, false);
  assert.equal(env.PATH, before);
});

test('ensureMacPath does nothing outside macOS', () => {
  const env = { PATH: '/usr/bin:/bin' };
  const result = ensureMacPath(env, { platform: 'linux', home: '/home/u' });
  assert.deepEqual(result, { changed: false, added: [] });
  assert.equal(env.PATH, '/usr/bin:/bin');
});

test('nvmVersionBins returns installed node bin directories newest first', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-nvm-'));
  for (const version of ['v18.20.8', 'v20.19.0', 'v20.10.0']) {
    fs.mkdirSync(path.join(home, '.nvm', 'versions', 'node', version, 'bin'), { recursive: true });
  }
  const bins = nvmVersionBins(home);
  assert.deepEqual(bins.map((bin) => path.basename(path.dirname(bin))), ['v20.19.0', 'v20.10.0', 'v18.20.8']);
});

test('resolveUnixCommandPath resolves executable bare names through PATH only', { skip: process.platform === 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-command-path-'));
  const bin = path.join(root, 'bin');
  const notExecutable = path.join(root, 'not-executable');
  fs.mkdirSync(bin);
  fs.mkdirSync(notExecutable);
  fs.writeFileSync(path.join(bin, 'agentcli'), '#!/bin/sh\n');
  fs.chmodSync(path.join(bin, 'agentcli'), 0o755);
  fs.writeFileSync(path.join(notExecutable, 'othercli'), '#!/bin/sh\n');
  fs.chmodSync(path.join(notExecutable, 'othercli'), 0o644);

  const env = { PATH: `${notExecutable}:${bin}` };
  assert.equal(resolveUnixCommandPath('agentcli', { env }), path.join(bin, 'agentcli'));
  assert.equal(resolveUnixCommandPath('othercli', { env }), 'othercli');
  assert.equal(resolveUnixCommandPath('/opt/tools/agentcli', { env }), '/opt/tools/agentcli');
});

test('resolveUnixCommandPath absolutizes relative PATH entries for PTY cwd changes', { skip: process.platform === 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-relative-path-'));
  fs.mkdirSync(path.join(root, 'bin'));
  fs.writeFileSync(path.join(root, 'bin', 'agentcli'), '#!/bin/sh\n');
  fs.chmodSync(path.join(root, 'bin', 'agentcli'), 0o755);

  const previousCwd = process.cwd();
  process.chdir(root);
  try {
    const resolved = resolveUnixCommandPath('agentcli', { env: { PATH: 'bin' } });
    assert.equal(resolved, path.join(process.cwd(), 'bin', 'agentcli'));
    assert.ok(path.isAbsolute(resolved), 'PTYs must not receive paths relative to the project cwd');
  } finally {
    process.chdir(previousCwd);
  }
});

test('mac packaging excludes machine-local node-pty build output', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.ok(pkg.build.mac.files.includes('!node_modules/node-pty/build/**'));
  assert.ok(pkg.build.mac.files.includes('!node_modules/node-pty/prebuilds/win32-*/**'));
  assert.equal(pkg.build.afterPack, './scripts/mac-after-pack.cjs');
});

test('packaged node-pty permission repair targets only app.asar.unpacked', () => {
  const root = path.join('/Applications/Project Mixer.app/Contents/Resources/app.asar');
  assert.deepEqual(defaultNodePtyRoots(root), [path.join('/Applications/Project Mixer.app/Contents/Resources/app.asar.unpacked', 'node_modules', 'node-pty')]);
});

test('node-pty spawn-helper executable permission is restored', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-node-pty-'));
  const helper = path.join(root, 'prebuilds', 'darwin-arm64', 'spawn-helper');
  fs.mkdirSync(path.dirname(helper), { recursive: true });
  fs.writeFileSync(helper, '#!/bin/sh\n', { mode: 0o344 });
  fs.chmodSync(helper, 0o344);

  assert.deepEqual(findSpawnHelpers(root), [helper]);
  const result = ensureNodePtySpawnHelpersExecutable({ nodePtyRoots: [root] });
  assert.equal(result.checked, 1);
  assert.deepEqual(result.fixed, [helper]);
  assert.deepEqual(result.failed, []);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(helper).mode & 0o777, 0o755, 'spawn-helper must use normal executable permissions');
  }

  const second = ensureNodePtySpawnHelpersExecutable({ nodePtyRoots: [root] });
  assert.equal(second.checked, 1);
  assert.deepEqual(second.fixed, []);
});
