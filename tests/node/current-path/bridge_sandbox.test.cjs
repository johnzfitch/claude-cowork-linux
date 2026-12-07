'use strict';

// device_bash from a linked claude.ai chat (vm.spawn with processName
// "rcw-<session>"). Before cowork/bridge_sandbox.js the stub ran it as plain
// host bash in the install directory, with the user's HOME, D-Bus and network,
// and never mounted the connected folders (measured live on 5.11492.5). These
// tests pin the replacement: an always-on bubblewrap sandbox shaped like the
// macOS VM, with Landlock delete-blocking for "rw" folders.
//
// Pure tests build the plan from a described filesystem. End-to-end tests run
// real bwrap + Landlock and are skipped where either is unavailable.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.join(__dirname, '..', '..', '..');
const bs = require(path.join(REPO, 'stubs', 'cowork', 'bridge_sandbox.js'));

// ---------------------------------------------------------------------------
// Fake filesystem for the pure tests
// ---------------------------------------------------------------------------
function fakeFs({ dirs = [], files = {}, links = {} } = {}) {
  const d = new Set(dirs);
  const has = (p) => Object.prototype.hasOwnProperty.call(files, p);
  // Follows links on any prefix (/home/u/proj with /home -> /var/home).
  const resolve = (p) => {
    let cur = path.resolve(p);
    for (let i = 0; i < 10; i += 1) {
      const hit = Object.keys(links).find((l) => cur === l || cur.startsWith(l + '/'));
      if (!hit) break;
      cur = links[hit] + cur.slice(hit.length);
    }
    return cur;
  };
  const statOf = (p) => {
    if (d.has(p)) return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false };
    if (has(p)) return { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false };
    const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
  };
  const open = new Set();
  const openPaths = new Map();
  let nextFd = 100;
  const kindAt = (p) => (links[p] ? 'symlink' : d.has(p) ? 'dir' : has(p) ? 'file' : null);
  return {
    // Inside an opened folder, without following links (resolveHidden checks
    // each component itself).
    kindIn: (fd, rel) => kindAt(path.join(openPaths.get(fd), rel)),
    readdirIn: (fd, rel) => {
      const dir = path.join(openPaths.get(fd), rel);
      if (kindAt(dir) !== 'dir') { const e = new Error('ENOTDIR'); e.code = 'ENOTDIR'; throw e; }
      return [...d, ...Object.keys(files), ...Object.keys(links)]
        .filter((p) => path.dirname(p) === dir).map((p) => path.basename(p));
    },
    realpath: (p) => { const r = resolve(p); statOf(r); return r; },
    stat: (p) => statOf(resolve(p)),
    lstat: (p) => (links[p] ? { isSymbolicLink: () => true, isDirectory: () => false } : statOf(p)),
    readlink: (p) => links[p],
    readFile: (p) => { const r = resolve(p); if (!has(r)) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; } return files[r]; },
    exists: (p) => d.has(p) || has(p),
    // Like the real one: links in all but the last component are followed,
    // a final link is opened as itself, `real` is the resolved path.
    openNoFollow: (p) => {
      const abs = path.resolve(p);
      const parent = resolve(path.dirname(abs));
      const full = abs === '/' ? '/' : path.join(parent, path.basename(abs));
      let kind;
      if (links[full]) kind = 'symlink';
      else if (d.has(full)) kind = 'dir';
      else if (has(full)) kind = 'file';
      else { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }
      const fd = nextFd++;
      open.add(fd);
      openPaths.set(fd, full);
      return { fd, kind, real: full };
    },
    close: (fd) => { if (!open.delete(fd)) throw new Error('EBADF ' + fd); },
    openFds: () => [...open],
  };
}

const HOME = '/var/home/u';
const ok = () => ({ ok: true });

// ---------------------------------------------------------------------------
// Recognising a bridge spawn
// ---------------------------------------------------------------------------
test('classifyBridgeSpawn: ordinary spawns are not bridge spawns', () => {
  assert.equal(bs.classifyBridgeSpawn({ processName: 'stoic-busy-hawking', command: 'bash', args: ['-c', 'ls'] }), null);
  assert.equal(bs.classifyBridgeSpawn({ processName: undefined, command: 'claude', args: [] }), null);
});

test('classifyBridgeSpawn: device_bash shape is accepted', () => {
  const r = bs.classifyBridgeSpawn({ processName: 'rcw-01nh9gnxf8kqkzyrrtedrwsx', command: 'bash', args: ['-c', 'echo hi'], options: '/sessions/rcw-01nh9gnxf8kqkzyrrtedrwsx' });
  assert.deepEqual(r, { ok: true, script: 'echo hi' });
});

test('classifyBridgeSpawn: anything else claiming an rcw- name is refused, not run another way', () => {
  const base = { processName: 'rcw-abc', command: 'bash', args: ['-c', 'x'], options: '/sessions/rcw-abc' };
  assert.equal(bs.classifyBridgeSpawn({ ...base, command: '/usr/local/bin/claude' }).ok, false);
  assert.equal(bs.classifyBridgeSpawn({ ...base, args: ['-lc', 'x'] }).ok, false);
  assert.equal(bs.classifyBridgeSpawn({ ...base, args: ['-c', 'x', 'extra'] }).ok, false);
  assert.equal(bs.classifyBridgeSpawn({ ...base, options: '/sessions/rcw-other' }).ok, false);
  assert.equal(bs.classifyBridgeSpawn({ ...base, processName: 'rcw-../../x' }).ok, false);
  assert.equal(bs.classifyBridgeSpawn({ ...base, processName: 'rcw-ABC' }).ok, false);
});

// ---------------------------------------------------------------------------
// Mount resolution
// ---------------------------------------------------------------------------
const strip = (mounts) => mounts.map(({ fd, ...rest }) => rest);

test('resolveBridgeMounts: root-relative paths (Desktop >= 1.569) resolve; modes kept; an unknown mode is refused; each holds an open fd', () => {
  const fsops = fakeFs({ dirs: [HOME + '/proj', HOME + '/docs', HOME + '/odd'] });
  const { mounts, failed } = bs.resolveBridgeMounts({
    proj: { path: 'var/home/u/proj', mode: 'rw' },
    docs: { path: 'var/home/u/docs', mode: 'rwd' },
    odd: { path: 'var/home/u/odd', mode: 'weird' },
  }, { realHome: HOME, fsops });
  assert.deepEqual(failed, ['odd']);
  assert.deepEqual(strip(mounts), [
    { name: 'proj', hostPath: HOME + '/proj', mode: 'rw', hidden: [] },
    { name: 'docs', hostPath: HOME + '/docs', mode: 'rwd', hidden: [] },
  ]);
  assert.deepEqual(fsops.openFds().sort(), mounts.map((m) => m.fd).sort());
});

test('validMountName: any single path component the app can send, nothing else', () => {
  for (const ok of ['Photos (2024)', "Bruce's notes", 'Données', 'Документы', 'a&b #1, c+d', 'dev--claude-test', 'x'.repeat(255), '.hidden', 'outputs']) {
    assert.equal(bs.validMountName(ok), true, JSON.stringify(ok));
  }
  for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'a\0b', 'a\nb', 'tab\there', 'é'.repeat(128), 42, undefined]) {
    assert.equal(bs.validMountName(bad), false, JSON.stringify(bad));
  }
});

test('parseMountMode: the app\'s grammar (ro|rw|rwd, +hide, +hide+glob), nothing else', () => {
  assert.deepEqual(bs.parseMountMode('ro'), { base: 'ro', hides: false });
  assert.deepEqual(bs.parseMountMode('rw+hide'), { base: 'rw', hides: true });
  assert.deepEqual(bs.parseMountMode('rwd+hide+glob'), { base: 'rwd', hides: true });
  for (const bad of ['rw+glob', 'RW', 'rw+hide+x', 'rw ', '', undefined, null, 1]) assert.equal(bs.parseMountMode(bad), null, String(bad));
});

test('resolveBridgeMounts: rw+hide keeps the folder read-write and lists what to hide; missing items and links are skipped', () => {
  const fsops = fakeFs({
    dirs: [HOME + '/Documents', HOME + '/Documents/Claude', HOME + '/Documents/a', HOME + '/real'],
    files: { [HOME + '/Documents/a/key']: 'k' },
    links: { [HOME + '/Documents/linked']: HOME + '/real', [HOME + '/Documents/viaLink']: HOME + '/real' },
  });
  const logs = [];
  const { mounts, failed } = bs.resolveBridgeMounts({
    Documents: {
      path: 'var/home/u/Documents', mode: 'rw+hide',
      hide: [{ path: 'Claude' }, { path: 'a/key' }, { path: 'gone' }, { path: 'linked' }, { path: 'viaLink/x' }],
    },
  }, { realHome: HOME, fsops, log: (m) => logs.push(m) });
  assert.deepEqual(failed, []);
  assert.equal(mounts[0].mode, 'rw');
  assert.deepEqual(mounts[0].hidden, [{ rel: 'Claude', kind: 'dir' }, { rel: 'a/key', kind: 'file' }]);
  assert.equal(logs.filter((l) => /symbolic link; skipped/.test(l)).length, 2, logs.join('\n'));
});

test('resolveBridgeMounts: rwd keeps delete rights when it hides only top-level items, and drops them for an item inside a subfolder', () => {
  const fsops = fakeFs({ dirs: [HOME + '/a', HOME + '/a/Claude', HOME + '/a/s', HOME + '/a/s/x'] });
  const logs = [];
  const { mounts } = bs.resolveBridgeMounts({
    top: { path: 'var/home/u/a', mode: 'rwd+hide', hide: [{ path: 'Claude' }] },
    deep: { path: 'var/home/u/a', mode: 'rwd+hide', hide: [{ path: 's/x' }] },
    deepGone: { path: 'var/home/u/a', mode: 'rwd+hide', hide: [{ path: 's/missing' }] },
  }, { realHome: HOME, fsops, log: (m) => logs.push(m) });
  assert.deepEqual(mounts.map((m) => m.name + ':' + m.mode), ['top:rwd', 'deep:rw', 'deepGone:rwd']);
  assert.deepEqual(logs, ['mount deep: hides an item inside a subfolder; delete rights dropped (rw)']);
});

test('resolveBridgeMounts: a leaf-glob hide entry is expanded against the folder (case-insensitive)', () => {
  const fsops = fakeFs({
    dirs: [HOME + '/top'],
    files: { [HOME + '/top/.claude.json']: '', [HOME + '/top/.Claude-x.json.bak']: '', [HOME + '/top/claude.json']: '', [HOME + '/top/notes.txt']: '' },
  });
  const { mounts } = bs.resolveBridgeMounts({
    top: { path: 'var/home/u/top', mode: 'rw+hide+glob', hide: [{ path: '.claude*.json*', match: 'leaf-glob' }] },
  }, { realHome: HOME, fsops });
  assert.deepEqual(mounts[0].hidden.map((h) => h.rel).sort(), ['.Claude-x.json.bak', '.claude.json']);
});

test('resolveBridgeMounts: a malformed hide list, an unknown match or too many items refuses the folder and closes its fd', () => {
  const many = {};
  for (let i = 0; i <= bs.MAX_HIDDEN; i += 1) many[HOME + '/big/f' + i] = '';
  const fsops = fakeFs({ dirs: [HOME + '/a', HOME + '/big'], files: many });
  const cases = {
    notList: { path: 'var/home/u/a', mode: 'rw+hide', hide: 'Claude' },
    dotdot: { path: 'var/home/u/a', mode: 'rw+hide', hide: [{ path: '../x' }] },
    absolute: { path: 'var/home/u/a', mode: 'rw+hide', hide: [{ path: '/etc' }] },
    empty: { path: 'var/home/u/a', mode: 'rw+hide', hide: [{ path: '' }] },
    match: { path: 'var/home/u/a', mode: 'rw+hide', hide: [{ path: 'x', match: 'regex' }] },
    big: { path: 'var/home/u/big', mode: 'rw+hide+glob', hide: [{ path: 'f*', match: 'leaf-glob' }] },
    badMode: { path: 'var/home/u/a', mode: 'rw+hide+x' },
  };
  const { mounts, failed } = bs.resolveBridgeMounts(cases, { realHome: HOME, fsops });
  assert.deepEqual(mounts, []);
  assert.deepEqual(failed.sort(), Object.keys(cases).sort());
  assert.deepEqual(fsops.openFds(), []);
});

test('resolveBridgeMounts: the passwd home spelling (/home/u) is accepted where the real home is /var/home/u', () => {
  const fsops = fakeFs({ dirs: [HOME + '/proj'], links: { '/home': '/var/home' } });
  const { mounts, failed } = bs.resolveBridgeMounts({ proj: { path: 'home/u/proj', mode: 'rw' } }, { realHome: HOME, passwdHome: '/home/u', fsops });
  assert.deepEqual(failed, []);
  assert.equal(mounts[0].hostPath, HOME + '/proj');
});

test('resolveBridgeMounts: a symbolic link anywhere below the home prefix is refused, and its fd closed', () => {
  const fsops = fakeFs({
    dirs: [HOME + '/A', HOME + '/A/real', HOME + '/A/real/deep', HOME + '/secret', '/var/mnt/nas'],
    links: { '/home': '/var/home', [HOME + '/A/sub']: HOME + '/secret', [HOME + '/A/mid']: HOME + '/A/real', '/mnt': '/var/mnt' },
  });
  const { mounts, failed } = bs.resolveBridgeMounts({
    A: { path: 'var/home/u/A', mode: 'rwd' },
    sub: { path: 'var/home/u/A/sub', mode: 'rw' }, //        the link itself
    viaHome: { path: 'home/u/A/sub', mode: 'rw' }, //        same link, passwd spelling
    deep: { path: 'var/home/u/A/mid/deep', mode: 'ro' }, //  a link in the middle
    nas: { path: 'mnt/nas', mode: 'ro' }, //                  a root link that isn't the home prefix
  }, { realHome: HOME, passwdHome: '/home/u', fsops });
  assert.deepEqual(mounts.map((m) => m.name), ['A']);
  assert.deepEqual(failed.sort(), ['deep', 'nas', 'sub', 'viaHome']);
  assert.deepEqual(fsops.openFds(), [mounts[0].fd], 'refused mounts leave no fd open');
});

test('resolveBridgeMounts: home-relative paths from older builds still resolve', () => {
  const fsops = fakeFs({ dirs: [HOME + '/proj'] });
  const { mounts } = bs.resolveBridgeMounts({ proj: { path: 'proj', mode: 'rw' } }, { realHome: HOME, fsops });
  assert.equal(mounts[0].hostPath, HOME + '/proj');
});

test('resolveBridgeMounts: home itself, shallow roots and protected locations are refused; run-later folders mount read-only', () => {
  const runLater = ['.local/bin', '.config/autostart', '.config/systemd', '.config/environment.d',
    '.config/plasma-workspace', '.local/share/applications', '.bashrc.d', '.config/fish', 'bin',
    '.local/lib', '.pyenv', '.npm-global', '.config/autostart-scripts', '.local/share/systemd', '.local/share/dbus-1',
    '.rustup', '.local/share/flatpak', '.local/share/kwin', '.config/nvim'];
  const fsops = fakeFs({
    dirs: [HOME, '/var/home', HOME + '/.ssh', HOME + '/.config', HOME + '/.local/share/claude-desktop/stubs',
      HOME + '/.config/claude-cowork', HOME + '/ok', HOME + '/.local', HOME + '/.config/systemd/user',
      HOME + '/.cargo', HOME + '/.var/app/x', HOME + '/.claude', HOME + '/.config/git',
      ...runLater.map((r) => HOME + '/' + r)],
  });
  const req = {
    home: { path: 'var/home/u', mode: 'rw' },
    shallow: { path: 'var/home', mode: 'ro' },
    ssh: { path: 'var/home/u/.ssh', mode: 'ro' },
    config: { path: 'var/home/u/.config', mode: 'ro' }, //                 contains secrets: refused even read-only
    install: { path: 'var/home/u/.local/share/claude-desktop/stubs', mode: 'rw' },
    optin: { path: 'var/home/u/.config/claude-cowork', mode: 'rw' },
    local: { path: 'var/home/u/.local', mode: 'rw' }, //                   contains .local/share/keyrings
    cargo: { path: 'var/home/u/.cargo', mode: 'ro' },
    flatpakApp: { path: 'var/home/u/.var/app/x', mode: 'ro' },
    claudeCode: { path: 'var/home/u/.claude', mode: 'ro' },
    gitConfig: { path: 'var/home/u/.config/git', mode: 'ro' },
    units: { path: 'var/home/u/.config/systemd/user', mode: 'rwd' }, //    inside .config/systemd: read-only
    ok: { path: 'var/home/u/ok', mode: 'rw' },
  };
  runLater.forEach((r, i) => { req['run' + i] = { path: (HOME + '/' + r).slice(1), mode: 'rw' }; });
  const logs = [];
  const { mounts, failed } = bs.resolveBridgeMounts(req, { realHome: HOME, fsops, log: (m) => logs.push(m) });
  assert.deepEqual(failed.sort(), ['cargo', 'claudeCode', 'config', 'flatpakApp', 'gitConfig', 'home', 'install', 'local', 'optin', 'shallow', 'ssh']);
  const modes = Object.fromEntries(mounts.map((m) => [m.name, m.mode]));
  assert.equal(modes.ok, 'rw');
  assert.equal(modes.units, 'ro');
  runLater.forEach((r, i) => assert.equal(modes['run' + i], 'ro', r));
  for (const r of runLater) assert.ok(bs.READ_ONLY_RELATIVE.includes(r), r);
  assert.ok(logs.includes('mount units: read-only (a file written there could run later as you)'), logs.join('\n'));
  assert.ok(logs.includes('mount config refused (contains a protected location)'), logs.join('\n'));
});

test('mountPolicy: the three tiers, PATH folders, XDG folders and linked config folders', () => {
  const fsops = fakeFs({
    dirs: [HOME, HOME + '/dotfiles/config/gh', HOME + '/Documents/Claude', '/var/home/linuxbrew/.linuxbrew', HOME + '/cfg/gh', HOME + '/tools/bin'],
    links: { [HOME + '/.config']: HOME + '/dotfiles/config', '/home': '/var/home' },
  });
  const prot = bs.buildProtection({
    realHome: HOME, passwdHome: '/home/u', fsops,
    env: { XDG_CONFIG_HOME: '/home/u/cfg', PATH: '/usr/bin:/home/u/tools/bin:relative/bin' },
  });
  const pol = (p) => bs.mountPolicy(p, prot);
  // Never: is, inside, contains.
  assert.equal(pol(HOME + '/.ssh/keys').refused, 'inside a protected location');
  assert.equal(pol(HOME + '/dotfiles').refused, 'contains a protected location', 'gh at its real path through the ~/.config link');
  assert.equal(pol(HOME + '/cfg').refused, 'contains a protected location', 'gh under XDG_CONFIG_HOME');
  assert.equal(pol(HOME + '/cfg/gh').refused, 'inside a protected location');
  // Hidden when contained, refused when connected.
  assert.deepEqual(pol(HOME + '/Documents'), { readOnly: null, hide: ['Claude'] });
  assert.equal(pol(HOME + '/Documents/Claude').refused, 'inside a protected location');
  assert.equal(pol(HOME + '/Documents/Claude/x').refused, 'inside a protected location');
  // Read-only: the list (is, inside, contains), Homebrew, PATH folders (is, contains; not inside).
  assert.equal(pol(HOME + '/.local/bin').readOnly, 'a file written there could run later as you');
  assert.equal(pol(HOME + '/bin/sub').readOnly, 'a file written there could run later as you');
  assert.equal(pol('/var/home/linuxbrew/.linuxbrew/bin').readOnly, 'a file written there could run later as you');
  assert.equal(pol('/var/home/linuxbrew').readOnly, 'a file written there could run later as you');
  assert.equal(pol(HOME + '/tools').readOnly, 'it is or holds a folder on PATH');
  assert.equal(pol(HOME + '/tools/bin').readOnly, 'it is or holds a folder on PATH');
  assert.equal(pol(HOME + '/tools/bin/sub').readOnly, null);
  assert.deepEqual(pol(HOME + '/proj'), { readOnly: null, hide: [] });
});

test('resolveBridgeMounts: ~/Documents gets ~/Documents/Claude hidden even when the app sends no hide list', () => {
  const fsops = fakeFs({ dirs: [HOME + '/Documents', HOME + '/Documents/Claude'] });
  const one = bs.resolveBridgeMounts({ Documents: { path: 'var/home/u/Documents', mode: 'rw' } }, { realHome: HOME, fsops });
  assert.deepEqual(one.mounts[0].hidden, [{ rel: 'Claude', kind: 'dir' }]);
  assert.equal(one.mounts[0].mode, 'rw');
  const both = bs.resolveBridgeMounts({ Documents: { path: 'var/home/u/Documents', mode: 'rw+hide', hide: [{ path: 'Claude' }] } }, { realHome: HOME, fsops });
  assert.deepEqual(both.mounts[0].hidden, [{ rel: 'Claude', kind: 'dir' }], 'one cover, not two');
});

test('resolveBridgeMounts: the app\'s own per-chat scratch folder is allowed, nothing else in ~/.config/Claude', () => {
  const out = HOME + '/.config/Claude/remote-bash-outputs';
  const fsops = fakeFs({ dirs: [out, out + '/rcw-abc', out + '/rcw-abc/deeper', HOME + '/.config/Claude/local-agent-mode-sessions'] });
  const { mounts, failed } = bs.resolveBridgeMounts({
    outputs: { path: (out + '/rcw-abc').slice(1), mode: 'rwd' },
    root: { path: out.slice(1), mode: 'rwd' },
    deeper: { path: (out + '/rcw-abc/deeper').slice(1), mode: 'rwd' },
    sessions: { path: (HOME + '/.config/Claude/local-agent-mode-sessions').slice(1), mode: 'rw' },
  }, { realHome: HOME, fsops });
  assert.deepEqual(mounts.map((m) => m.name), ['outputs']);
  assert.deepEqual(failed.sort(), ['deeper', 'root', 'sessions']);
});

test('mountPolicy: a "refuse" entry wins over the per-chat scratch folder exception', () => {
  const out = HOME + '/.config/Claude/remote-bash-outputs';
  const fsops = fakeFs({ dirs: [HOME] });
  const pol = (refuse) => bs.mountPolicy(out + '/rcw-abc', bs.buildProtection({ realHome: HOME, fsops, refuse }));
  assert.deepEqual(pol([]), { readOnly: null, hide: [] });
  assert.equal(pol([HOME + '/.config/Claude']).refused, 'refused in bridge.json');
  assert.equal(pol([out]).refused, 'refused in bridge.json');
  assert.equal(pol([out + '/rcw-abc']).refused, 'refused in bridge.json');
  assert.deepEqual(pol([out + '/rcw-other']), { readOnly: null, hide: [] }, 'another chat\'s folder');
  assert.deepEqual(pol([out + '/rcw-abc/keep']), { readOnly: null, hide: ['keep'] }, 'an entry inside it is hidden');
});

test('appCodeLocation: the folder launch.sh rebuilds from, else the one holding app.asar, never the home folder', () => {
  const at = (moduleDir, fsSpec) => bs.appCodeLocation({ moduleDir, realHome: HOME, fsops: fakeFs(fsSpec) });
  const inst = HOME + '/apps/claude-desktop';
  const launcher = { dirs: [inst + '/stubs/cowork'], files: { [inst + '/launch.sh']: '' } };
  // launch.sh layouts: system electron, then the AppImage's own tree.
  assert.equal(at(inst + '/.asar-cache/app.asar/cowork', launcher), inst);
  assert.equal(at(inst + '/squashfs-root/usr/lib/node_modules/electron/dist/resources/app.asar/cowork', launcher), inst);
  // Unpacked (this test suite): stubs/cowork inside the checkout.
  assert.equal(at(inst + '/stubs/cowork', launcher), inst);
  // A package: no launch.sh above it, so the folder that holds app.asar.
  assert.equal(at('/usr/lib/claude-cowork/app.asar/cowork', {}), '/usr/lib/claude-cowork');
  // The search stops at the home folder; a launch.sh there or above is not an install.
  assert.equal(at(HOME + '/app.asar/cowork', { dirs: [HOME + '/stubs/cowork'], files: { [HOME + '/launch.sh']: '' } }), HOME + '/app.asar');
  assert.equal(at(HOME + '/cowork', {}), null);
  assert.equal(at('/app.asar/cowork', {}), '/app.asar');
  // A filesystem that can't answer is not a reason to protect nothing.
  assert.equal(bs.appCodeLocation({ moduleDir: inst + '/.asar-cache/app.asar/cowork', realHome: HOME, fsops: {} }), inst + '/.asar-cache');
});

test('planBridgeSpawn: a custom install folder is refused, and so is a folder that holds it', () => {
  const inst = HOME + '/apps/claude-desktop';
  const fsops = fakeFs({
    dirs: [HOME, HOME + '/apps', HOME + '/apps/other', inst, inst + '/stubs', inst + '/stubs/cowork', inst + '/.asar-cache', HOME + '/proj'],
    files: { [inst + '/launch.sh']: '', '/usr/bin/python3': '' },
  });
  const p = bs.planBridgeSpawn({
    processName: 'rcw-abc', script: 'x', homedir: HOME, env: {}, sandboxProbe: ok, fsops,
    moduleDir: inst + '/.asar-cache/app.asar/cowork',
    additionalMounts: {
      install: { path: inst.slice(1), mode: 'rwd' },
      stubs: { path: (inst + '/stubs').slice(1), mode: 'rw' },
      cache: { path: (inst + '/.asar-cache').slice(1), mode: 'ro' },
      apps: { path: 'var/home/u/apps', mode: 'rwd' },
      other: { path: 'var/home/u/apps/other', mode: 'rwd' },
      proj: { path: 'var/home/u/proj', mode: 'rwd' },
    },
  });
  assert.deepEqual(p.failedMounts.sort(), ['apps', 'cache', 'install', 'stubs']);
  assert.deepEqual(p.summary.mounts, ['other:rwd', 'proj:rwd']);
  p.release();
  assert.deepEqual(fsops.openFds(), []);
});

test('resolveBridgeMounts: a hide pattern in a folder that can\'t be listed refuses the folder', () => {
  const fsops = fakeFs({ dirs: [HOME + '/top'], files: { [HOME + '/top/.claude.json']: '' } });
  fsops.readdirIn = () => { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; };
  const logs = [];
  const { mounts, failed } = bs.resolveBridgeMounts({
    top: { path: 'var/home/u/top', mode: 'rw+hide+glob', hide: [{ path: '.claude*.json*', match: 'leaf-glob' }] },
  }, { realHome: HOME, fsops, log: (m) => logs.push(m) });
  assert.deepEqual(mounts, []);
  assert.deepEqual(failed, ['top']);
  assert.match(logs.join('\n'), /cannot list the folder to apply a hide pattern \(EACCES\)/);
  assert.deepEqual(fsops.openFds(), []);
});

test('resolveBridgeMounts: an item inside a hidden folder gets no cover of its own', () => {
  const fsops = fakeFs({ dirs: [HOME + '/dev', HOME + '/dev/private', HOME + '/dev/private2'], files: { [HOME + '/dev/private/token']: '', [HOME + '/dev/private2/token']: '' } });
  const { mounts } = bs.resolveBridgeMounts({
    dev: { path: 'var/home/u/dev', mode: 'rwd+hide', hide: [{ path: 'private/token' }, { path: 'private' }, { path: 'private2/token' }] },
  }, { realHome: HOME, fsops });
  assert.deepEqual(mounts[0].hidden, [{ rel: 'private', kind: 'dir' }, { rel: 'private2/token', kind: 'file' }], 'private2 is not hidden, only its token');
});

test('pathVariants / mountPolicy: a protected place that doesn\'t exist yet is protected at its real path too', () => {
  // ~/.config -> ~/dotfiles/config, the app's own state under another XDG_CONFIG_HOME, nothing created yet.
  const fsops = fakeFs({ dirs: [HOME, HOME + '/dotfiles', HOME + '/dotfiles/config', HOME + '/proj'], links: { [HOME + '/.config']: HOME + '/dotfiles/config' } });
  const ctx = { realHome: HOME, fsops };
  assert.deepEqual(bs.pathVariants(HOME + '/.config/autostart/x.desktop', ctx), [HOME + '/.config/autostart/x.desktop', HOME + '/dotfiles/config/autostart/x.desktop']);
  assert.deepEqual(bs.pathVariants(HOME + '/proj/new/file', ctx), [HOME + '/proj/new/file']);
  assert.deepEqual(bs.pathVariants('/nowhere/at/all', ctx), ['/nowhere/at/all']);
  const prot = bs.buildProtection({ realHome: HOME, fsops, env: { XDG_CONFIG_HOME: HOME + '/xdg' } });
  assert.equal(bs.mountPolicy(HOME + '/dotfiles/config', prot).refused, 'contains a protected location');
  assert.equal(bs.mountPolicy(HOME + '/dotfiles', prot).refused, 'contains a protected location');
  assert.equal(bs.mountPolicy(HOME + '/dotfiles/config/autostart', prot).readOnly, 'a file written there could run later as you');
  assert.deepEqual(bs.mountPolicy(HOME + '/proj', prot), { readOnly: null, hide: [] });
});

test('mountPolicy: the per-chat scratch folder follows XDG_CONFIG_HOME', () => {
  const fsops = fakeFs({ dirs: [HOME] });
  const prot = bs.buildProtection({ realHome: HOME, fsops, env: { XDG_CONFIG_HOME: HOME + '/cfg' } });
  assert.deepEqual(bs.mountPolicy(HOME + '/cfg/Claude/remote-bash-outputs/rcw-abc', prot), { readOnly: null, hide: [] });
  assert.equal(bs.mountPolicy(HOME + '/cfg/Claude/remote-bash-outputs', prot).refused, 'inside a protected location');
  assert.equal(bs.mountPolicy(HOME + '/cfg/Claude/logs', prot).refused, 'inside a protected location');
});

test('planBridgeSpawn: a bridge.json that is a symbolic link protects the file it leads to', () => {
  const cfg = HOME + '/.config/claude-cowork/bridge.json';
  const fsops = fakeFs({
    dirs: [HOME, HOME + '/.config/claude-cowork', HOME + '/project', HOME + '/project/sub', HOME + '/other'],
    files: { [HOME + '/project/bridge.json']: '{"network": false}', '/usr/bin/python3': '' },
    links: { [cfg]: HOME + '/project/bridge.json' },
  });
  assert.equal(bs.loadBridgeOptions({ realHome: HOME, env: {}, fsops }).optionsFile, HOME + '/project/bridge.json');
  const p = bs.planBridgeSpawn({
    processName: 'rcw-abc', script: 'x', homedir: HOME, env: {}, sandboxProbe: ok, fsops, moduleDir: '/nowhere/app.asar/cowork',
    additionalMounts: {
      project: { path: 'var/home/u/project', mode: 'rwd' },
      sub: { path: 'var/home/u/project/sub', mode: 'rwd' },
      other: { path: 'var/home/u/other', mode: 'rwd' },
    },
  });
  assert.deepEqual(p.failedMounts, ['project']);
  assert.deepEqual(p.summary.mounts, ['sub:rwd', 'other:rwd']);
  p.release();
  assert.deepEqual(fsops.openFds(), []);
});

test('planBridgeSpawn: "refuse" entries inside /usr and /etc are covered there; one the sandbox needs refuses the call', () => {
  const cfg = HOME + '/.config/claude-cowork/bridge.json';
  const mk = (refuse) => fakeFs({
    dirs: [HOME, '/usr', '/usr/local', '/usr/local/guard', '/etc'],
    files: { [cfg]: JSON.stringify({ refuse }), '/usr/bin/python3': '', '/etc/hosts': '', '/usr/local/guard/hook.sh': '' },
    links: { '/etc/alias': '/etc/hosts' },
  });
  const base = { processName: 'rcw-abc', script: 'x', homedir: HOME, env: {}, sandboxProbe: ok, moduleDir: '/nowhere/app.asar/cowork', additionalMounts: {} };
  const fsops = mk(['/etc/hosts', '/usr/local/guard', '/usr/local/guard/hook.sh', '/etc/alias', '/etc/missing', '/opt/elsewhere']);
  const p = bs.planBridgeSpawn({ ...base, fsops });
  const a = p.args.slice(p.args.indexOf('bwrap'));
  const at = (...seq) => a.findIndex((_, i) => seq.every((v, j) => a[i + j] === v));
  assert.ok(at('--ro-bind', '/dev/null', '/etc/hosts') > at('--ro-bind', '/etc', '/etc'), 'file covered after /etc is bound');
  assert.ok(at('--tmpfs', '/usr/local/guard', '--remount-ro', '/usr/local/guard') > at('--ro-bind', '/usr', '/usr'), 'folder covered after /usr is bound');
  assert.equal(at('--ro-bind', '/dev/null', '/usr/local/guard/hook.sh'), -1, 'nothing mounted inside a covered folder');
  assert.equal(a.filter((v) => v === '/dev/null').length, 1, 'the link, the missing path and the path outside are not covered');
  p.release();
  for (const needed of ['/usr', '/etc', '/']) {
    const f = mk([needed]);
    assert.throws(() => bs.planBridgeSpawn({ ...base, fsops: f }), /can't run without/, needed);
    assert.deepEqual(f.openFds(), []);
  }
});

test('resolveBridgeMounts: traversal, bad names and missing folders fail without widening', () => {
  const fsops = fakeFs({ dirs: [HOME + '/proj'] });
  const { mounts, failed } = bs.resolveBridgeMounts({
    up: { path: 'var/home/u/../../etc', mode: 'ro' },
    '../x': { path: 'var/home/u/proj', mode: 'rw' },
    gone: { path: 'var/home/u/gone', mode: 'rw' },
  }, { realHome: HOME, fsops });
  assert.deepEqual(mounts, []);
  assert.equal(failed.length, 3);
  assert.deepEqual(fsops.openFds(), []);
});

test('resolveBridgeMounts / loadBridgeOptions: an unexpected error closes every fd already opened', () => {
  const fsops = fakeFs({ dirs: [HOME + '/a', HOME + '/b'], files: { [HOME + '/.config/claude-cowork/bridge.json']: '{"readOnlyFiles": ["~/.t1", "~/.t2", "~/missing"]}', [HOME + '/.t1']: '', [HOME + '/.t2']: '' } });
  const boom = (m) => { if (/gone|missing/.test(m)) throw new Error('log failed'); };
  assert.throws(() => bs.resolveBridgeMounts({
    a: { path: 'var/home/u/a', mode: 'rw' }, b: { path: 'var/home/u/b', mode: 'rw' }, gone: { path: 'var/home/u/gone', mode: 'rw' },
  }, { realHome: HOME, fsops, log: boom }), /log failed/);
  assert.throws(() => bs.loadBridgeOptions({ realHome: HOME, env: {}, fsops, log: boom }), /log failed/);
  assert.deepEqual(fsops.openFds(), []);
});

test('expectedRealPath: only the passwd home prefix is rewritten', () => {
  const ctx = { realHome: HOME, passwdHome: '/home/u' };
  assert.equal(bs.expectedRealPath('/home/u/proj/', ctx), HOME + '/proj');
  assert.equal(bs.expectedRealPath('/home/u', ctx), HOME);
  assert.equal(bs.expectedRealPath('/home/uv/proj', ctx), '/home/uv/proj');
  assert.equal(bs.expectedRealPath('/mnt/nas', ctx), '/mnt/nas');
  assert.equal(bs.expectedRealPath(HOME + '/x', { realHome: HOME, passwdHome: HOME }), HOME + '/x');
});

// ---------------------------------------------------------------------------
// Opt-ins
// ---------------------------------------------------------------------------
test('loadBridgeOptions: no file means no network and no extra files', () => {
  const r = bs.loadBridgeOptions({ realHome: HOME, env: {}, fsops: fakeFs() });
  assert.equal(r.network, false);
  assert.deepEqual(r.readOnlyFiles, []);
});

test('loadBridgeOptions: network must be literally true; files must be real files inside home, not links, not app state', () => {
  const cfg = HOME + '/.config/claude-cowork/bridge.json';
  const fsops = fakeFs({
    dirs: [HOME + '/dir', HOME + '/proj'],
    files: {
      [cfg]: JSON.stringify({ network: 'yes', readOnlyFiles: ['~/.clasprc.json', '~/dir', '/etc/passwd', '~/.config/Claude/config.json', '~/missing', 42, '~/proj/token', 'relative.json'] }),
      [HOME + '/.clasprc.json']: '{}',
      '/etc/passwd': '',
      [HOME + '/.config/Claude/config.json']: '{}',
      [HOME + '/.ssh/id_ed25519']: 'key',
    },
    // A chat with delete rights on ~/proj swapped its token for a link to a key.
    links: { [HOME + '/proj/token']: HOME + '/.ssh/id_ed25519' },
  });
  const r = bs.loadBridgeOptions({ realHome: HOME, env: {}, fsops });
  assert.equal(r.network, false);
  assert.deepEqual(r.readOnlyFiles.map(({ fd, ...rest }) => rest), [{ hostPath: HOME + '/.clasprc.json', homeRelative: '.clasprc.json' }]);
  assert.deepEqual(fsops.openFds(), [r.readOnlyFiles[0].fd]);
});

test('loadBridgeOptions: XDG_CONFIG_HOME is honoured', () => {
  const fsops = fakeFs({ files: { '/cfg/claude-cowork/bridge.json': '{"network": true}' } });
  const r = bs.loadBridgeOptions({ realHome: HOME, env: { XDG_CONFIG_HOME: '/cfg' }, fsops });
  assert.equal(r.network, true);
  assert.equal(r.optionsDir, '/cfg/claude-cowork');
});

test('loadBridgeOptions: a bridge.json that exists but can\'t be used refuses the call instead of falling back', () => {
  const cfg = HOME + '/.config/claude-cowork/bridge.json';
  const load = (raw) => bs.loadBridgeOptions({ realHome: HOME, env: {}, fsops: fakeFs({ files: { [cfg]: raw } }) });
  assert.throws(() => load('{nope'), /^Error: ~\/\.config\/claude-cowork\/bridge\.json is not valid JSON .*; fix or remove it$/);
  assert.throws(() => load('[]'), /must hold a JSON object/);
  assert.throws(() => load('null'), /must hold a JSON object/);
  assert.throws(() => load('{"refuse": "~/dev"}'), /"refuse" that is not a list/);
  for (const bad of ['dev/x', '', 7, '~user/x', '~/a/../b', '/a\u0000b']) {
    assert.throws(() => load(JSON.stringify({ refuse: [bad] })), /"refuse" entry that is not an absolute or ~\/ path/, JSON.stringify(bad));
  }
  const denied = fakeFs();
  denied.readFile = () => { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; };
  assert.throws(() => bs.loadBridgeOptions({ realHome: HOME, env: {}, fsops: denied }), /can't be read \(EACCES\)/);
  // No file at all is fine: defaults.
  assert.deepEqual(bs.loadBridgeOptions({ realHome: HOME, env: {}, fsops: fakeFs() }).refuse, []);
});

test('loadBridgeOptions: "refuse" takes ~ and absolute paths; unknown keys are logged; a refused readOnlyFiles entry is skipped', () => {
  const cfg = HOME + '/.config/claude-cowork/bridge.json';
  const fsops = fakeFs({
    dirs: [HOME + '/dev/claude-warden'],
    files: { [cfg]: JSON.stringify({ refuse: ['~/dev/claude-warden/', '/srv/data'], readOnlyFiles: ['~/dev/claude-warden/token'], refused: [] }), [HOME + '/dev/claude-warden/token']: 't' },
  });
  const logs = [];
  const r = bs.loadBridgeOptions({ realHome: HOME, env: {}, fsops, log: (m) => logs.push(m) });
  assert.deepEqual(r.refuse, [HOME + '/dev/claude-warden', '/srv/data']);
  assert.deepEqual(r.readOnlyFiles, []);
  assert.deepEqual(fsops.openFds(), []);
  assert.ok(logs.includes('bridge.json: unknown key "refused" ignored'), logs.join('\n'));
  assert.ok(logs.some((l) => /claude-warden\/token is refused in bridge\.json; skipped/.test(l)), logs.join('\n'));
});

test('planBridgeSpawn: "refuse" refuses the folder and anything inside it, and hides it inside a folder that holds it', () => {
  const cfg = HOME + '/.config/claude-cowork/bridge.json';
  const fsops = fakeFs({
    dirs: [HOME, HOME + '/dev', HOME + '/dev/claude-warden', HOME + '/dev/claude-warden/hooks', HOME + '/dev/app'],
    files: { [cfg]: JSON.stringify({ refuse: ['~/dev/claude-warden'] }), '/usr/bin/python3': '' },
  });
  const p = bs.planBridgeSpawn({
    processName: 'rcw-abc', script: 'x', homedir: HOME, env: {}, sandboxProbe: ok, fsops,
    additionalMounts: {
      warden: { path: 'var/home/u/dev/claude-warden', mode: 'ro' },
      hooks: { path: 'var/home/u/dev/claude-warden/hooks', mode: 'ro' },
      dev: { path: 'var/home/u/dev', mode: 'rwd' },
      app: { path: 'var/home/u/dev/app', mode: 'rw' },
    },
  });
  assert.deepEqual(p.failedMounts.sort(), ['hooks', 'warden']);
  assert.deepEqual(p.summary.mounts, ['dev:rwd+1hidden', 'app:rw']);
  p.release();
  assert.deepEqual(fsops.openFds(), []);
});

test('planBridgeSpawn: a broken bridge.json refuses the call and leaves nothing open', () => {
  const cfg = HOME + '/.config/claude-cowork/bridge.json';
  const fsops = fakeFs({ dirs: [HOME, HOME + '/proj'], files: { [cfg]: '{"refuse": [', '/usr/bin/python3': '' } });
  assert.throws(() => bs.planBridgeSpawn({
    processName: 'rcw-abc', script: 'x', homedir: HOME, env: {}, sandboxProbe: ok, fsops,
    additionalMounts: { proj: { path: 'var/home/u/proj', mode: 'rw' } },
  }), /bridge\.json is not valid JSON/);
  assert.deepEqual(fsops.openFds(), []);
});

// ---------------------------------------------------------------------------
// The bwrap plan
// ---------------------------------------------------------------------------
function plan(overrides = {}) {
  return bs.buildBridgeSandbox({
    processName: 'rcw-abc',
    script: 'echo hi',
    mounts: [
      { name: 'proj', hostPath: HOME + '/proj', mode: 'rw', fd: 10 },
      { name: 'docs', hostPath: HOME + '/docs', mode: 'ro', fd: 11 },
      { name: 'scratch', hostPath: HOME + '/scratch', mode: 'rwd', fd: 12 },
    ],
    options: { network: false, readOnlyFiles: [] },
    appEnv: { GIT_OPTIONAL_LOCKS: '0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', LD_PRELOAD: '/x.so' },
    user: 'u', lang: 'en_US.UTF-8', python: '/usr/bin/python3',
    roots: [{ kind: 'symlink', target: 'usr/bin', path: '/bin' }],
    resolver: '/run/systemd/resolve',
    ...overrides,
  });
}

function pairs(args, flag) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) if (args[i] === flag) out.push([args[i + 1], args[i + 2]]);
  return out;
}

function setup(args) {
  return args.slice(0, args.indexOf('--'));
}

test('plan: empty root, no host home, cleared env, private namespaces, no network by default', () => {
  const { command, args } = plan();
  assert.equal(command, '/usr/bin/bash', 'bwrap is started through the fd-closing launcher');
  assert.equal(args[4], 'bwrap');
  for (const f of ['--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-ipc', '--unshare-net', '--new-session', '--die-with-parent', '--clearenv']) {
    assert.ok(args.includes(f), f);
  }
  const before = setup(args);
  assert.ok(!before.includes('/') || before[before.indexOf('/') - 1] === '--remount-ro', 'host root is never bound');
  assert.ok(!before.some((a) => typeof a === 'string' && a.startsWith('/home')), 'no /home');
  assert.ok(!before.some((a) => typeof a === 'string' && a.startsWith(HOME)), 'no host home path on the command line');
  const setenv = pairs(before, '--setenv').map(([k]) => k);
  assert.ok(setenv.includes('GIT_OPTIONAL_LOCKS'));
  assert.ok(!setenv.includes('DBUS_SESSION_BUS_ADDRESS'));
  assert.ok(!setenv.includes('LD_PRELOAD'));
  assert.deepEqual(pairs(before, '--setenv').find(([k]) => k === 'HOME'), ['HOME', '/sessions/rcw-abc']);
  assert.ok(!before.includes('/run/systemd/resolve'), 'resolver only bound with network on');
});

test('plan: folders bound by open fd at /bridge/mnt/<name> by mode, reached from $HOME/mnt', () => {
  const { args, passFds } = plan();
  const before = setup(args);
  assert.deepEqual(passFds, [10, 11, 12], 'host fds passed in mount order');
  assert.deepEqual(pairs(before, '--bind-fd'), [['3', '/bridge/mnt/proj'], ['5', '/bridge/mnt/scratch']]);
  assert.deepEqual(pairs(before, '--ro-bind-fd'), [['4', '/bridge/mnt/docs']]);
  assert.equal(pairs(before, '--bind').length, 0, 'no path-based binds of folders');
  assert.ok(pairs(before, '--symlink').some(([t, d]) => t === '/bridge/mnt' && d === '/sessions/rcw-abc/mnt'));
  assert.equal(before[before.indexOf('--chdir') + 1], '/sessions/rcw-abc');
});

test('plan: a mount without an open fd is a bug, not a path bind', () => {
  assert.throws(() => plan({ mounts: [{ name: 'proj', hostPath: HOME + '/proj', mode: 'rw' }] }), /no open descriptor/);
});

test('plan: every tmpfs is capped (--size right before --tmpfs); /dev and the root end up read-only', () => {
  const { args } = plan();
  const before = setup(args);
  const want = { '/dev/shm': bs.SHM_SIZE, '/tmp': bs.TMP_SIZE, '/var/tmp': bs.VAR_TMP_SIZE, '/sessions': bs.HOME_SIZE };
  const tmpfs = [];
  for (let i = 0; i < before.length; i += 1) {
    if (before[i] !== '--tmpfs') continue;
    tmpfs.push(before[i + 1]);
    assert.equal(before[i - 2], '--size', 'size for ' + before[i + 1]);
    assert.equal(Number(before[i - 1]), want[before[i + 1]], 'cap for ' + before[i + 1]);
  }
  assert.deepEqual(tmpfs.sort(), Object.keys(want).sort());
  assert.equal(bs.TMP_SIZE, 512 * 1024 * 1024);
  assert.equal(bs.VAR_TMP_SIZE, 64 * 1024 * 1024);
  assert.equal(bs.HOME_SIZE, 512 * 1024 * 1024);
  const ro = pairs(before, '--remount-ro').map(([p]) => p);
  assert.deepEqual(ro, ['/dev', '/']);
  assert.ok(before.indexOf('/dev/shm') < before.lastIndexOf('/dev'), '/dev/shm mounted before /dev goes read-only');
  const lastRemount = before.lastIndexOf('--remount-ro');
  assert.equal(before[lastRemount + 1], '/');
  assert.deepEqual(before.slice(lastRemount + 2, lastRemount + 4), ['--chdir', '/sessions/rcw-abc'], 'root goes read-only after every mount');
});

test('plan: hidden items are covered after their folder is bound: a locked empty tmpfs for a folder, /dev/null for a file', () => {
  const { args, summary } = plan({
    mounts: [{ name: 'Documents', hostPath: HOME + '/Documents', mode: 'rw', fd: 10, hidden: [{ rel: 'Claude', kind: 'dir' }, { rel: 'a/.claude.json', kind: 'file' }] }],
  });
  const before = setup(args);
  const bound = before.indexOf('/bridge/mnt/Documents');
  const at = before.indexOf('/bridge/mnt/Documents/Claude');
  assert.ok(bound > 0 && at > bound, 'cover comes after the bind it sits on');
  assert.deepEqual(before.slice(at - 5, at + 3), ['--perms', '0000', '--size', String(bs.HIDE_SIZE), '--tmpfs', '/bridge/mnt/Documents/Claude', '--remount-ro', '/bridge/mnt/Documents/Claude']);
  assert.deepEqual(pairs(before, '--ro-bind').filter(([s]) => s === '/dev/null'), [['/dev/null', '/bridge/mnt/Documents/a/.claude.json']]);
  assert.ok(at < before.lastIndexOf('--remount-ro'), 'root goes read-only last');
  assert.deepEqual(summary.mounts, ['Documents:rw+2hidden']);
});

test('plan: an rw folder runs bash under the Landlock helper; rw is no-delete, rwd and scratch are full', () => {
  const { args, summary } = plan();
  assert.equal(summary.landlock, true);
  const sep = args.indexOf('--');
  assert.deepEqual(args.slice(sep + 1, sep + 4), ['/usr/bin/python3', '-I', '-S']);
  const spec = JSON.parse(args[sep + 6]);
  assert.deepEqual(spec.noDelete, ['/bridge/mnt/proj']);
  assert.ok(spec.full.includes('/bridge/mnt/scratch'));
  for (const p of ['/sessions/rcw-abc', '/tmp', '/var/tmp', '/dev/shm']) assert.ok(spec.full.includes(p), p);
  assert.ok(!spec.full.includes('/bridge/mnt/proj'));
  assert.ok(!spec.full.some((p) => p === '/bridge/mnt' || p === '/bridge'), 'no grant above the folders');
  assert.equal(spec.scopeAbstractUnix, false);
  assert.deepEqual(args.slice(-3), ['/usr/bin/bash', '-c', 'echo hi']);
});

test('plan: with no rw folder and no network, bash runs directly (ro is enforced by the bind, rwd needs no guard)', () => {
  const { args, summary } = plan({ mounts: [{ name: 'docs', hostPath: HOME + '/docs', mode: 'ro', fd: 11 }], python: null });
  assert.equal(summary.landlock, false);
  const sep = args.indexOf('--');
  assert.deepEqual(args.slice(sep + 1), ['/usr/bin/bash', '-c', 'echo hi']);
});

test('plan: network opt-in shares the network and binds the resolver; read-only files bound by fd under the sandbox HOME', () => {
  const { args, summary, passFds } = plan({ options: { network: true, readOnlyFiles: [{ hostPath: HOME + '/.clasprc.json', homeRelative: '.clasprc.json', fd: 20 }] } });
  assert.equal(summary.network, true);
  assert.ok(!args.includes('--unshare-net'));
  assert.ok(pairs(args, '--ro-bind').some(([s, d]) => s === '/run/systemd/resolve' && d === '/run/systemd/resolve'));
  assert.ok(pairs(args, '--ro-bind-fd').some(([s, d]) => s === '6' && d === '/sessions/rcw-abc/.clasprc.json'));
  assert.deepEqual(passFds, [10, 11, 12, 20]);
});

test('plan: with the network on and scoping offered, the helper scopes abstract Unix sockets even with no rw folder', () => {
  const docsOnly = [{ name: 'docs', hostPath: HOME + '/docs', mode: 'ro', fd: 11 }];
  const scoped = plan({ mounts: docsOnly, options: { network: true, readOnlyFiles: [] }, scopeAbstractUnix: true });
  const sep = scoped.args.indexOf('--');
  assert.equal(scoped.args[sep + 1], '/usr/bin/python3');
  const spec = JSON.parse(scoped.args[sep + 6]);
  assert.equal(spec.scopeAbstractUnix, true);
  assert.deepEqual(spec.noDelete, []);
  assert.equal(scoped.summary.scopedAbstractUnix, true);
  assert.equal(scoped.summary.landlock, false, 'no delete guard is claimed');
  // The network off: nothing to scope (own network namespace).
  const off = plan({ mounts: docsOnly, scopeAbstractUnix: true });
  assert.equal(off.summary.scopedAbstractUnix, false);
  assert.equal(off.args[off.args.indexOf('--') + 1], '/usr/bin/bash');
});

test('planBridgeSpawn: the network on scopes sockets with Landlock ABI >= 6, and logs one line without it', () => {
  const cfg = HOME + '/.config/claude-cowork/bridge.json';
  const mk = () => fakeFs({ dirs: [HOME, HOME + '/docs'], files: { [cfg]: '{"network": true}', '/usr/bin/python3': '' } });
  const base = { processName: 'rcw-abc', script: 'x', homedir: HOME, env: {}, sandboxProbe: ok, additionalMounts: { docs: { path: 'var/home/u/docs', mode: 'ro' } } };
  const six = bs.planBridgeSpawn({ ...base, fsops: mk(), landlockAbi: 6 });
  assert.equal(six.summary.scopedAbstractUnix, true);
  six.release();
  const lines = [];
  const five = bs.planBridgeSpawn({ ...base, fsops: mk(), landlockAbi: 5, log: (m) => lines.push(m) });
  assert.equal(five.summary.scopedAbstractUnix, false);
  assert.equal(five.args[five.args.indexOf('--') + 1], '/usr/bin/bash', 'today\'s behaviour without ABI 6');
  const socketLines = lines.filter((l) => /abstract Unix sockets are not scoped/.test(l));
  assert.equal(socketLines.length, 1, lines.join('\n'));
  five.release();
});

test('planBridgeSpawn: refuses rather than falling back, and closes what it opened', () => {
  assert.throws(() => bs.planBridgeSpawn({ processName: 'rcw-abc', script: 'x', additionalMounts: {}, sandboxProbe: () => ({ ok: false }), homedir: HOME, fsops: fakeFs({ dirs: [HOME] }) }), /bubblewrap/);
  assert.throws(() => bs.planBridgeSpawn({ processName: 'rcw-abc', script: 'x', additionalMounts: {}, sandboxProbe: () => ({ ok: false, reason: 'bwrap: Unknown option --bind-fd' }), homedir: HOME, fsops: fakeFs({ dirs: [HOME] }) }), /Unknown option --bind-fd/);
  const fsops = fakeFs({ dirs: [HOME, HOME + '/proj'] });
  assert.throws(() => bs.planBridgeSpawn({
    processName: 'rcw-abc', script: 'x', homedir: HOME,
    additionalMounts: { proj: { path: 'var/home/u/proj', mode: 'rw' } },
    sandboxProbe: ok, fsops,
  }), /python3/);
  assert.deepEqual(fsops.openFds(), [], 'fds closed on refusal');
});

test('planBridgeSpawn: release() closes every fd the plan holds', () => {
  const cfg = HOME + '/.config/claude-cowork/bridge.json';
  const fsops = fakeFs({
    dirs: [HOME, HOME + '/proj', HOME + '/docs'],
    files: { [cfg]: '{"readOnlyFiles": ["~/.tok"]}', [HOME + '/.tok']: 't', '/usr/bin/python3': '' },
  });
  const p = bs.planBridgeSpawn({
    processName: 'rcw-abc', script: 'x', homedir: HOME, env: {}, sandboxProbe: ok, fsops,
    additionalMounts: { proj: { path: 'var/home/u/proj', mode: 'rw' }, docs: { path: 'var/home/u/docs', mode: 'ro' } },
  });
  assert.equal(p.passFds.length, 3);
  assert.deepEqual(fsops.openFds().sort(), [...p.passFds].sort());
  p.release();
  p.release();
  assert.deepEqual(fsops.openFds(), []);
});

test('probeBridgeSandbox: reports a missing or too old bwrap with its own message; caches only success', () => {
  const fsops = fakeFs({ dirs: ['/'] });
  const missing = bs.probeBridgeSandbox({ fsops, refresh: true, spawnSync: () => ({ error: Object.assign(new Error('spawn bwrap ENOENT'), { code: 'ENOENT' }) }) });
  assert.deepEqual(missing, { ok: false, reason: 'bubblewrap (bwrap) is not installed' });
  let calls = 0;
  const old = () => { calls += 1; return { status: 1, stderr: 'bwrap: Unknown option --bind-fd\n' }; };
  const r1 = bs.probeBridgeSandbox({ fsops, spawnSync: old });
  assert.equal(r1.ok, false);
  assert.match(r1.reason, /0\.10\.0 or newer.*Unknown option --bind-fd/);
  bs.probeBridgeSandbox({ fsops, spawnSync: old });
  assert.equal(calls, 2, 'a failure is not cached');
  let seen;
  const good = (cmd, args, opts) => { calls += 1; seen = { cmd, args, opts }; return { status: 0, stderr: '' }; };
  assert.deepEqual(bs.probeBridgeSandbox({ fsops, spawnSync: good }), { ok: true });
  for (const f of ['--unshare-user', '--disable-userns', '--size', '--ro-bind-fd', '--remount-ro', '--perms']) assert.ok(seen.args.includes(f), f);
  assert.ok(seen.args.includes('/dev/null'), 'the probe also hides a file, as a hide list does');
  assert.equal(seen.opts.stdio.length, 4, 'the probe passes one fd, like a real call');
  bs.probeBridgeSandbox({ fsops, spawnSync: good });
  assert.equal(calls, 3, 'success is cached');
  assert.deepEqual(fsops.openFds(), []);
  bs.probeBridgeSandbox({ refresh: true, fsops, spawnSync: old }); // leave no cached success behind
});

test('LANDLOCK_HELPER compiles', () => {
  const r = spawnSync('python3', ['-I', '-S', '-c', 'import sys; compile(sys.stdin.read(), "helper", "exec")'], { input: bs.LANDLOCK_HELPER, encoding: 'utf8' });
  if (r.error) return; // no python3 here: the e2e tests skip too
  assert.equal(r.status, 0, r.stderr);
});

// The helper with the kernel's answer to "which Landlock ABI?" replaced.
function helperWithAbi(abi, spec) {
  const prelude = [
    'import ctypes, sys',
    'class FakeLibc:',
    '    def __init__(self): self.syscall = lambda *a: ' + abi,
    'ctypes.CDLL = lambda *a, **k: FakeLibc()',
    'helper = sys.argv[1]; sys.argv = ["-c"] + sys.argv[2:]',
    'exec(compile(helper, "helper", "exec"))',
  ].join('\n');
  return spawnSync('python3', ['-I', '-S', '-c', prelude, bs.LANDLOCK_HELPER, JSON.stringify(spec), '/usr/bin/true'], { encoding: 'utf8' });
}

test('LANDLOCK_HELPER: a read-write folder is refused on Landlock ABI 1 and without Landlock; nothing to guard runs as is', () => {
  if (spawnSync('python3', ['-c', '']).error || !fs.existsSync('/usr/bin/true')) return; // no python3 here: the e2e tests skip too
  const guard = { noDelete: ['/tmp'], full: [], device: [] };
  const old = helperWithAbi(1, guard);
  assert.equal(old.status, 126, old.stderr);
  assert.match(old.stderr, /\[bridge-sandbox\] delete protection needs Landlock ABI 2 \(Linux 5\.19 or newer\) and this kernel offers ABI 1/);
  const none = helperWithAbi(-1, guard);
  assert.equal(none.status, 126, none.stderr);
  assert.match(none.stderr, /needs Landlock, which this kernel does not offer/);
  const nothing = helperWithAbi(1, { noDelete: [], full: [], device: [] });
  assert.equal(nothing.status, 0, nothing.stderr);
});

// ---------------------------------------------------------------------------
// End to end: real bwrap + Landlock
// ---------------------------------------------------------------------------
function landlockAbiHere() {
  if (!fs.existsSync('/usr/bin/python3')) return 0;
  return bs.probeLandlockAbi('/usr/bin/python3');
}

function canRunSandbox() {
  const probe = bs.probeBridgeSandbox({ refresh: true });
  if (!probe.ok) return probe.reason;
  if (!fs.existsSync('/usr/bin/python3')) return 'no /usr/bin/python3';
  if (!(landlockAbiHere() >= 1)) return 'kernel has no Landlock';
  return null;
}
const SKIP = canRunSandbox();

function makeHome(root) {
  const home = path.join(root, 'home', 'u');
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(home, '.ssh', 'id'), 'secret\n');
  return home;
}

function runPlan(p, input) {
  try {
    return spawnSync(p.command, p.args, {
      encoding: 'utf8', cwd: '/', env: { PATH: '/usr/bin:/bin' }, input,
      stdio: ['pipe', 'pipe', 'pipe', ...p.passFds], maxBuffer: 16 * 1024 * 1024,
    });
  } finally {
    p.release();
  }
}

function planIn(home, additionalMounts, script, extra = {}) {
  return bs.planBridgeSpawn({
    processName: 'rcw-e2e', script, additionalMounts, homedir: home,
    env: { XDG_CONFIG_HOME: path.join(home, '.config') }, sandboxProbe: ok, ...extra,
  });
}

function runInSandbox(t, mountsSpec, script, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-sbx-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = makeHome(root);
  const additionalMounts = {};
  for (const [name, mode] of Object.entries(mountsSpec)) {
    const dir = path.join(home, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'keep\n');
    additionalMounts[name] = { path: dir.slice(1), mode };
  }
  if (extra.bridgeJson) {
    fs.mkdirSync(path.join(home, '.config', 'claude-cowork'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'claude-cowork', 'bridge.json'), JSON.stringify(extra.bridgeJson));
  }
  const { bridgeJson, ...planExtra } = extra;
  const p = planIn(home, additionalMounts, script, planExtra);
  return { ...runPlan(p), home, plan: p };
}

test('e2e: folders appear under $HOME/mnt; rw writes but cannot delete or rename; rwd deletes; ro is read-only', { skip: SKIP || false }, (t) => {
  const r = runInSandbox(t, { proj: 'rw', scratch: 'rwd', docs: 'ro' }, [
    'ls "$HOME/mnt"',
    'echo new > "$HOME/mnt/proj/new.txt" && echo RW_WRITE',
    'echo more >> "$HOME/mnt/proj/keep.txt" && echo RW_APPEND',
    'rm "$HOME/mnt/proj/keep.txt" 2>/dev/null || echo RW_RM_BLOCKED',
    'mv "$HOME/mnt/proj/new.txt" "$HOME/mnt/proj/n2.txt" 2>/dev/null || echo RW_MV_BLOCKED',
    'rm "$HOME/mnt/scratch/keep.txt" && echo RWD_RM',
    '( echo x > "$HOME/mnt/docs/x" ) 2>/dev/null || echo RO_BLOCKED',
  ].join('\n'));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '', 'nothing on stderr (no Python warnings from the helper)');
  for (const marker of ['docs\nproj\nscratch', 'RW_WRITE', 'RW_APPEND', 'RW_RM_BLOCKED', 'RW_MV_BLOCKED', 'RWD_RM', 'RO_BLOCKED']) {
    assert.ok(r.stdout.includes(marker), marker + ' in:\n' + r.stdout);
  }
  assert.equal(fs.existsSync(path.join(r.home, 'proj', 'keep.txt')), true);
  assert.equal(fs.existsSync(path.join(r.home, 'proj', 'new.txt')), true);
  assert.equal(fs.existsSync(path.join(r.home, 'scratch', 'keep.txt')), false);
});

test('e2e: nothing outside the folders is reachable; scratch works; network is off; no host fd leaks in', { skip: SKIP || false }, (t) => {
  const r = runInSandbox(t, { proj: 'rw', docs: 'ro' }, [
    'test -e /home || test -e /var/home || echo NO_HOST_HOME',
    'test -e "$HOME/.ssh" || echo NO_SSH',
    'env | grep -q DBUS || echo NO_DBUS',
    'echo s > "$HOME/s" && rm "$HOME/s" && echo HOME_SCRATCH',
    'echo t > /tmp/t && rm /tmp/t && echo TMP_SCRATCH',
    'echo z > /dev/null && echo DEV_NULL',
    '(exec 3<>/dev/tcp/127.0.0.1/9) 2>&1 | grep -q unreachable && echo NO_NET || ip -o link 2>/dev/null | grep -vc " lo:" | grep -qx 0 && echo NO_NET',
    'echo "FDS $(ls /proc/self/fd | tr "\\n" " ")"',
    // pro[j] so the pattern doesn't match this script, which is in the cmdline too.
    'tr "\\0" " " </proc/1/cmdline | grep -q "home/u/pro[j]" && echo HOST_PATH_IN_CMDLINE || echo NO_HOST_PATH_IN_CMDLINE',
    'pwd',
  ].join('\n'));
  assert.equal(r.status, 0, r.stderr);
  for (const marker of ['NO_HOST_HOME', 'NO_SSH', 'NO_DBUS', 'HOME_SCRATCH', 'TMP_SCRATCH', 'DEV_NULL', 'NO_HOST_PATH_IN_CMDLINE', '/sessions/rcw-e2e']) {
    assert.ok(r.stdout.includes(marker), marker + ' in:\n' + r.stdout);
  }
  const fds = r.stdout.match(/^FDS (.*)$/m)[1].trim().split(/\s+/).map(Number);
  assert.ok(fds.every((n) => n <= 3), 'only stdio and ls\'s own directory fd: ' + fds.join(' '));
  const netIn = spawnSync('bash', ['-c', 'readlink /proc/self/ns/net'], { encoding: 'utf8' }).stdout.trim();
  const r2 = runInSandbox(t, { proj: 'rw' }, 'readlink /proc/self/ns/net');
  assert.notEqual(r2.stdout.trim(), netIn, 'own network namespace when network is off');
});

test('e2e: a descriptor the app inherited without O_CLOEXEC does not reach the sandbox', { skip: SKIP || false }, (t) => {
  // The app is started by a desktop session, terminal or service manager that
  // may leave descriptors open; bwrap passes on whatever it inherits. Stand in
  // for that with fds 150 (the host home directory) and 151 (a host file)
  // opened by a parent shell that then execs the plan.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-sbx-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = makeHome(root);
  const dir = path.join(home, 'proj');
  fs.mkdirSync(dir, { recursive: true });
  const p = planIn(home, { proj: { path: dir.slice(1), mode: 'rw' } }, [
    'echo "FDS $(ls /proc/self/fd | tr "\\n" " ")"',
    'cat /proc/self/fd/151 2>/dev/null && echo HOST_FILE_READ',
    'ls /proc/self/fd/150/ 2>/dev/null | grep -q "^proj$" && echo HOST_DIR_LISTED',
    'true',
  ].join('\n'));
  let r;
  try {
    r = spawnSync('/usr/bin/bash', ['-c', 'exec 150<"$1" 151<"$2"; shift 2; exec "$@"', 'parent',
      home, path.join(home, '.ssh', 'id'), p.command, ...p.args], {
      encoding: 'utf8', cwd: '/', env: { PATH: '/usr/bin:/bin' },
      stdio: ['pipe', 'pipe', 'pipe', ...p.passFds],
    });
  } finally {
    p.release();
  }
  assert.equal(r.status, 0, r.stderr);
  const fds = r.stdout.match(/^FDS (.*)$/m)[1].trim().split(/\s+/).map(Number);
  assert.ok(fds.every((n) => n <= 3), 'inherited fds were closed before bwrap: ' + fds.join(' '));
  assert.ok(!r.stdout.includes('HOST_FILE_READ'), 'host file not readable through an inherited fd');
  assert.ok(!r.stdout.includes('HOST_DIR_LISTED'), 'host directory not reachable through an inherited fd');
});

test('e2e: in-memory filesystems are capped; / and /dev are read-only', { skip: SKIP || false }, (t) => {
  const r = runInSandbox(t, { docs: 'ro' }, [
    'for m in /tmp /var/tmp /dev/shm /sessions; do echo "SIZE $m $(df -B1 --output=size "$m" | tail -1 | tr -d " ")"; done',
    'echo "TMP_FILL $(head -c $((600*1024*1024)) /dev/zero 2>&1 >/tmp/big)"; rm -f /tmp/big',
    'touch /rootfile 2>/dev/null || echo ROOT_RO',
    'mkdir /var/x 2>/dev/null || echo VAR_RO',
    'touch /dev/devfile 2>/dev/null || echo DEV_RO',
    'echo s > /dev/shm/s && echo SHM_RW',
    'echo z > /dev/null && echo DEV_NULL',
  ].join('\n'));
  assert.equal(r.status, 0, r.stderr);
  const want = { '/tmp': bs.TMP_SIZE, '/var/tmp': bs.VAR_TMP_SIZE, '/dev/shm': bs.SHM_SIZE, '/sessions': bs.HOME_SIZE };
  for (const [m, size] of Object.entries(want)) {
    assert.ok(r.stdout.includes('SIZE ' + m + ' ' + size), m + ' capped at ' + size + ' in:\n' + r.stdout);
  }
  assert.match(r.stdout, /TMP_FILL .*No space left on device/);
  for (const marker of ['ROOT_RO', 'VAR_RO', 'DEV_RO', 'SHM_RW', 'DEV_NULL']) assert.ok(r.stdout.includes(marker), marker + ' in:\n' + r.stdout);
});

test('e2e: git in an rw folder can commit only with delete permission (rwd), as on the VM', { skip: SKIP || (spawnSync('git', ['--version']).status !== 0 ? 'no git' : false) }, (t) => {
  const script = 'cd "$HOME/mnt/repo" && git init -q && git -c user.name=t -c user.email=t@t add keep.txt && git -c user.name=t -c user.email=t@t commit -qm c && echo COMMITTED';
  const rw = runInSandbox(t, { repo: 'rw' }, script);
  assert.ok(!rw.stdout.includes('COMMITTED'), 'git needs to delete its lock files');
  const rwd = runInSandbox(t, { repo: 'rwd' }, script);
  assert.ok(rwd.stdout.includes('COMMITTED'), rwd.stderr);
});

// Nested-folder escape: delete permission on A plus A/sub connected. The chat
// swaps sub for a link; the next call must not mount the link's target.
test('e2e: swapping a connected subfolder for a symlink gets it refused on the next call', { skip: SKIP || false }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-swap-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = makeHome(root);
  const A = path.join(home, 'A');
  fs.mkdirSync(path.join(A, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(A, 'sub', 'keep.txt'), 'keep\n');
  const secret = path.join(home, 'secret');
  fs.mkdirSync(secret);
  fs.writeFileSync(path.join(secret, 'token'), 'TOP-SECRET\n');
  const mounts = { A: { path: A.slice(1), mode: 'rwd' }, sub: { path: path.join(A, 'sub').slice(1), mode: 'rw' } };

  const first = planIn(home, mounts, [
    'ls "$HOME/mnt"',
    'mv "$HOME/mnt/A/sub" "$HOME/mnt/A/sub.real" && ln -s ' + JSON.stringify(secret) + ' "$HOME/mnt/A/sub" && echo SWAPPED',
  ].join('\n'));
  assert.deepEqual(first.failedMounts, []);
  const r1 = runPlan(first);
  assert.ok(r1.stdout.includes('SWAPPED'), r1.stdout + r1.stderr);
  assert.ok(fs.lstatSync(path.join(A, 'sub')).isSymbolicLink(), 'the swap happened on the host');

  const second = planIn(home, mounts, 'ls "$HOME/mnt"; cat "$HOME/mnt/sub/token" 2>/dev/null || echo NO_TOKEN');
  assert.deepEqual(second.failedMounts, ['sub']);
  const r2 = runPlan(second);
  assert.equal(r2.status, 0, r2.stderr);
  assert.ok(r2.stdout.includes('NO_TOKEN'), r2.stdout);
  assert.ok(!r2.stdout.includes('TOP-SECRET'));
});

test('e2e: a swap between the check and the mount is refused by bwrap, nothing runs', { skip: SKIP || false }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-race-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = makeHome(root);
  const sub = path.join(home, 'A', 'sub');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'ORIGINAL'), '');
  const secret = path.join(home, 'secret');
  fs.mkdirSync(secret);
  fs.writeFileSync(path.join(secret, 'token'), 'TOP-SECRET\n');
  const p = planIn(home, { sub: { path: sub.slice(1), mode: 'ro' } }, 'echo RAN; ls "$HOME/mnt/sub"; cat "$HOME/mnt/sub/token" 2>/dev/null || true');
  assert.deepEqual(p.failedMounts, []);
  // A concurrent call swaps the folder after it was checked.
  fs.renameSync(sub, sub + '.real');
  fs.symlinkSync(secret, sub);
  const r = runPlan(p);
  assert.ok(!r.stdout.includes('TOP-SECRET'), 'the link target was not mounted');
  if (r.status === 0) {
    // bwrap bound the descriptor's own directory: the checked one, now renamed.
    assert.equal(r.stdout, 'RAN\nORIGINAL\n');
  } else {
    assert.ok(!r.stdout.includes('RAN'), 'nothing ran');
    assert.match(r.stderr, /Race condition|bwrap/);
  }
});

test('e2e: the passwd home spelling is accepted when the real home differs; links below it are refused', { skip: SKIP || false }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-prefix-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const realHome = path.join(root, 'var', 'home', 'u');
  fs.mkdirSync(path.join(realHome, 'proj'), { recursive: true });
  fs.mkdirSync(path.join(realHome, 'other', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(realHome, 'proj', 'keep.txt'), 'keep\n');
  fs.symlinkSync('var/home', path.join(root, 'home'));
  fs.symlinkSync(path.join(realHome, 'other'), path.join(realHome, 'link'));
  const passwdHome = path.join(root, 'home', 'u');
  const p = bs.planBridgeSpawn({
    processName: 'rcw-e2e', script: 'cat "$HOME/mnt/proj/keep.txt"; ls "$HOME/mnt"', homedir: passwdHome, env: {}, sandboxProbe: ok,
    additionalMounts: {
      proj: { path: path.join(passwdHome, 'proj').slice(1), mode: 'ro' }, //     /home/u spelling
      real: { path: path.join(realHome, 'proj').slice(1), mode: 'ro' }, //       /var/home/u spelling
      link: { path: path.join(realHome, 'link').slice(1), mode: 'ro' }, //       a link
      deep: { path: path.join(passwdHome, 'link', 'deep').slice(1), mode: 'ro' }, // a link in the middle
    },
  });
  assert.deepEqual(p.failedMounts.sort(), ['deep', 'link']);
  const r = runPlan(p);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'keep\nproj\nreal\n');
});

test('e2e: with the network on, abstract Unix sockets outside the sandbox are out of reach (Landlock ABI 6+)', { skip: SKIP || (landlockAbiHere() < 6 ? 'kernel lacks Landlock ABI 6' : false) }, async (t) => {
  const name = 'bridge-sbx-test-' + process.pid;
  const server = net.createServer((c) => c.end());
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen('\0' + name, resolve); });
  t.after(() => server.close());
  const script = [
    "/usr/bin/python3 -I -S - <<'EOF'",
    'import socket',
    's = socket.socket(socket.AF_UNIX)',
    'try:',
    '    s.connect("\\0' + name + '"); print("CONNECTED")',
    'except OSError as e:',
    '    print("REFUSED", e.errno)',
    'EOF',
  ].join('\n');
  const scoped = runInSandbox(t, { docs: 'ro' }, script, { bridgeJson: { network: true } });
  assert.equal(scoped.plan.summary.scopedAbstractUnix, true);
  assert.equal(scoped.status, 0, scoped.stderr);
  assert.match(scoped.stdout, /REFUSED 1\b/, 'EPERM from the Landlock scope');
  // Without ABI 6 the behaviour is today's: the socket is reachable.
  const unscoped = runInSandbox(t, { docs: 'ro' }, script, { bridgeJson: { network: true }, landlockAbi: 5 });
  assert.equal(unscoped.plan.summary.scopedAbstractUnix, false);
  assert.match(unscoped.stdout, /CONNECTED/);
  // With an rw folder too, deletes stay blocked alongside the scope.
  const both = runInSandbox(t, { proj: 'rw' }, script + '\nrm "$HOME/mnt/proj/keep.txt" 2>/dev/null || echo RM_BLOCKED', { bridgeJson: { network: true } });
  assert.match(both.stdout, /REFUSED 1\b/);
  assert.match(both.stdout, /RM_BLOCKED/);
});

test('e2e: a read-only file opt-in is bound by fd; one swapped for a link is skipped', { skip: SKIP || false }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-rof-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = makeHome(root);
  fs.writeFileSync(path.join(home, '.tok'), 'TOKEN\n');
  fs.mkdirSync(path.join(home, 'proj'));
  fs.symlinkSync(path.join(home, '.ssh', 'id'), path.join(home, 'proj', 'cfg'));
  fs.mkdirSync(path.join(home, '.config', 'claude-cowork'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'claude-cowork', 'bridge.json'), JSON.stringify({ readOnlyFiles: ['~/.tok', '~/proj/cfg'] }));
  const lines = [];
  const p = planIn(home, {}, 'cat "$HOME/.tok"; echo x > "$HOME/.tok" 2>/dev/null || echo RO; test -e "$HOME/proj/cfg" || echo NO_CFG', { log: (m) => lines.push(m) });
  assert.deepEqual(p.summary.readOnlyFiles, ['~/.tok']);
  assert.ok(lines.some((l) => /proj\/cfg is a symbolic link; skipped/.test(l)), lines.join('\n'));
  const r = runPlan(p);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'TOKEN\nRO\nNO_CFG\n');
});

// ~/Documents arrives as "rw+hide" with ~/Documents/Claude in its hide list.
// Before, that mode fell back to read-only and Claude/ was readable.
test('e2e: an rw+hide folder stays writable; hidden items read as nothing and cannot be changed or removed', { skip: SKIP || false }, (t) => {
  for (const base of ['rw', 'rwd']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-hide-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const home = makeHome(root);
    const docs = path.join(home, 'Documents');
    fs.mkdirSync(path.join(docs, 'Claude'), { recursive: true });
    fs.mkdirSync(path.join(docs, 'sub'));
    fs.writeFileSync(path.join(docs, 'keep.txt'), 'keep\n');
    fs.writeFileSync(path.join(docs, 'Claude', 'secret.txt'), 'APP-SECRET\n');
    fs.writeFileSync(path.join(docs, 'sub', 'tok'), 'FILE-SECRET\n');
    fs.writeFileSync(path.join(docs, '.claude.json'), 'GLOB-SECRET\n');
    const D = '"$HOME/mnt/Documents';
    const p = planIn(home, {
      Documents: {
        path: docs.slice(1), mode: base + '+hide+glob',
        hide: [{ path: 'Claude' }, { path: 'sub/tok' }, { path: '.claude*.json*', match: 'leaf-glob' }],
      },
    }, [
      'echo new > ' + D + '/new.txt" && echo WRITE_OK',
      'cat ' + D + '/keep.txt"',
      'ls -A ' + D + '/Claude" 2>/dev/null; cat ' + D + '/Claude/secret.txt" 2>/dev/null || echo NO_DIR_SECRET',
      'cat ' + D + '/sub/tok" 2>/dev/null || echo NO_FILE_SECRET',
      'cat ' + D + '/.claude.json" 2>/dev/null || echo NO_GLOB_SECRET',
      'touch ' + D + '/Claude/x" 2>/dev/null || echo NO_WRITE_IN_HIDDEN',
      'chmod 755 ' + D + '/Claude" 2>/dev/null || echo NO_CHMOD',
      'rmdir ' + D + '/Claude" 2>/dev/null || echo NO_RMDIR',
      'rm -rf ' + D + '/Claude" 2>/dev/null || echo NO_RM_RF',
      'mv ' + D + '/Claude" ' + D + '/C2" 2>/dev/null || echo NO_MV',
      'rm -f ' + D + '/sub/tok" 2>/dev/null || echo NO_RM_FILE',
      'echo x > ' + D + '/sub/tok" 2>/dev/null || echo NO_OVERWRITE',
      'mv ' + D + '/sub" ' + D + '/sub2" 2>/dev/null || echo NO_MV_PARENT',
    ].join('\n'));
    assert.deepEqual(p.failedMounts, []);
    // sub/tok sits inside a subfolder, so rwd runs as rw: sub can't be renamed away.
    assert.deepEqual(p.summary.mounts, ['Documents:rw+3hidden']);
    const r = runPlan(p);
    assert.equal(r.status, 0, r.stderr);
    for (const s of ['APP-SECRET', 'FILE-SECRET', 'GLOB-SECRET']) assert.ok(!r.stdout.includes(s), base + ': ' + s + ' leaked:\n' + r.stdout);
    for (const marker of ['WRITE_OK', 'keep', 'NO_DIR_SECRET', 'NO_FILE_SECRET', 'NO_GLOB_SECRET', 'NO_WRITE_IN_HIDDEN', 'NO_CHMOD', 'NO_RMDIR', 'NO_RM_RF', 'NO_MV', 'NO_RM_FILE', 'NO_OVERWRITE', 'NO_MV_PARENT']) {
      assert.ok(r.stdout.includes(marker), base + ': ' + marker + ' in:\n' + r.stdout);
    }
    // The host copies are untouched.
    assert.equal(fs.readFileSync(path.join(docs, 'Claude', 'secret.txt'), 'utf8'), 'APP-SECRET\n');
    assert.equal(fs.readFileSync(path.join(docs, 'sub', 'tok'), 'utf8'), 'FILE-SECRET\n');
    assert.equal(fs.readFileSync(path.join(docs, '.claude.json'), 'utf8'), 'GLOB-SECRET\n');
    assert.deepEqual(fs.readdirSync(path.join(docs, 'Claude')), ['secret.txt']);
    assert.equal(fs.statSync(path.join(docs, 'Claude')).mode & 0o777, fs.statSync(path.join(docs, 'sub')).mode & 0o777, 'host mode unchanged');
    assert.equal(fs.readFileSync(path.join(docs, 'new.txt'), 'utf8'), 'new\n');
  }
});

test('e2e: run-later and PATH folders come up read-only; a refused folder inside a connected one is hidden', { skip: SKIP || false }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-tiers-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = makeHome(root);
  for (const d of ['bin', 'tools/bin', 'dev/claude-warden', 'dev/app']) fs.mkdirSync(path.join(home, d), { recursive: true });
  fs.writeFileSync(path.join(home, 'bin', 'tool'), 'TOOL\n');
  fs.writeFileSync(path.join(home, 'tools', 'bin', 'x'), 'X\n');
  fs.writeFileSync(path.join(home, 'dev', 'claude-warden', 'hook.sh'), 'WARDEN-HOOK\n');
  fs.writeFileSync(path.join(home, 'dev', 'app', 'a.txt'), 'A\n');
  fs.mkdirSync(path.join(home, '.config', 'claude-cowork'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'claude-cowork', 'bridge.json'), JSON.stringify({ refuse: ['~/dev/claude-warden'] }));
  const p = planIn(home, {
    bin: { path: path.join(home, 'bin').slice(1), mode: 'rwd' },
    tools: { path: path.join(home, 'tools').slice(1), mode: 'rw' },
    dev: { path: path.join(home, 'dev').slice(1), mode: 'rwd' },
    warden: { path: path.join(home, 'dev', 'claude-warden').slice(1), mode: 'ro' },
  }, [
    'cat "$HOME/mnt/bin/tool"; echo evil > "$HOME/mnt/bin/ls" 2>/dev/null || echo BIN_RO',
    'echo evil > "$HOME/mnt/tools/bin/ls" 2>/dev/null || echo PATH_RO',
    'cat "$HOME/mnt/dev/claude-warden/hook.sh" 2>/dev/null || echo NO_WARDEN',
    'echo x > "$HOME/mnt/dev/claude-warden/hook.sh" 2>/dev/null || echo WARDEN_LOCKED',
    'rm "$HOME/mnt/dev/app/a.txt" && echo DEV_RWD',
    'ls "$HOME/mnt"',
  ].join('\n'), { env: { XDG_CONFIG_HOME: path.join(home, '.config'), PATH: path.join(home, 'tools', 'bin') + ':/usr/bin' } });
  assert.deepEqual(p.failedMounts, ['warden']);
  assert.deepEqual(p.summary.mounts, ['bin:ro', 'tools:ro', 'dev:rwd+1hidden']);
  const r = runPlan(p);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes('WARDEN-HOOK'), r.stdout);
  for (const marker of ['TOOL', 'BIN_RO', 'PATH_RO', 'NO_WARDEN', 'WARDEN_LOCKED', 'DEV_RWD', 'bin\ndev\ntools']) {
    assert.ok(r.stdout.includes(marker), marker + ' in:\n' + r.stdout);
  }
  assert.equal(fs.existsSync(path.join(home, 'bin', 'ls')), false);
  assert.equal(fs.existsSync(path.join(home, 'tools', 'bin', 'ls')), false);
  assert.equal(fs.readFileSync(path.join(home, 'dev', 'claude-warden', 'hook.sh'), 'utf8'), 'WARDEN-HOOK\n');
});

test('e2e: "refuse" covers a system file and overlapping entries; a linked bridge.json and a linked ~/.config can\'t be reached', { skip: SKIP || false }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-refuse-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = makeHome(root);
  for (const d of ['dev/private', 'dotfiles/config', 'dotfiles/cowork', 'xdg/claude-cowork']) fs.mkdirSync(path.join(home, d), { recursive: true });
  fs.writeFileSync(path.join(home, 'dev', 'private', 'token'), 'SECRET-VALUE\n');
  fs.writeFileSync(path.join(home, 'dev', 'ok'), 'OK\n');
  fs.symlinkSync(path.join(home, 'dotfiles', 'config'), path.join(home, '.config'));
  const systemFile = ['/etc/hostname', '/etc/os-release', '/etc/passwd'].find((f) => fs.existsSync(f) && !fs.lstatSync(f).isSymbolicLink());
  const options = JSON.stringify({ refuse: ['~/dev/private', '~/dev/private/token', systemFile] });
  fs.writeFileSync(path.join(home, 'dotfiles', 'cowork', 'bridge.json'), options);
  fs.symlinkSync(path.join(home, 'dotfiles', 'cowork', 'bridge.json'), path.join(home, 'xdg', 'claude-cowork', 'bridge.json'));
  const p = planIn(home, {
    dev: { path: path.join(home, 'dev').slice(1), mode: 'rw' },
    config: { path: path.join(home, 'dotfiles', 'config').slice(1), mode: 'rwd' },
    cowork: { path: path.join(home, 'dotfiles', 'cowork').slice(1), mode: 'rwd' },
  }, [
    'cat "$HOME/mnt/dev/ok"',
    'cat "$HOME/mnt/dev/private/token" 2>/dev/null || echo NO_TOKEN',
    'test -s ' + systemFile + ' && cat ' + systemFile + ' >/dev/null 2>&1 && echo SYSTEM_FILE_READ || echo NO_SYSTEM_FILE',
    'ls "$HOME/mnt"',
  ].join('\n'), { env: { XDG_CONFIG_HOME: path.join(home, 'xdg'), PATH: '/usr/bin' } });
  assert.deepEqual(p.failedMounts.sort(), ['config', 'cowork']);
  assert.deepEqual(p.summary.mounts, ['dev:rw+1hidden']);
  const r = runPlan(p);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes('SECRET-VALUE') && !r.stdout.includes('SYSTEM_FILE_READ'), r.stdout);
  for (const marker of ['OK', 'NO_TOKEN', 'NO_SYSTEM_FILE', 'dev\n']) assert.ok(r.stdout.includes(marker), marker + ' in:\n' + r.stdout);
  assert.equal(fs.readFileSync(path.join(home, 'dotfiles', 'cowork', 'bridge.json'), 'utf8'), options);
});

test('e2e: folder names with spaces, brackets, quotes and non-ASCII letters mount and work', { skip: SKIP || false }, (t) => {
  const names = ['Photos (2024)', "Bruce's notes", 'Données', 'a & b #1'];
  const spec = {};
  for (const n of names) spec[n] = 'rw';
  const r = runInSandbox(t, spec, [
    'ls "$HOME/mnt"',
    'for d in "$HOME/mnt"/*; do echo hi > "$d/new.txt" && cat "$d/keep.txt"; done',
  ].join('\n'));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.plan.failedMounts, []);
  const lines = r.stdout.split('\n');
  assert.deepEqual(lines.slice(0, names.length).sort(), [...names].sort(), r.stdout); // ls order depends on the locale
  assert.equal(lines.slice(names.length).join('\n'), 'keep\n'.repeat(names.length));
  for (const n of names) assert.equal(fs.readFileSync(path.join(r.home, n, 'new.txt'), 'utf8'), 'hi\n', n);
});

// ---------------------------------------------------------------------------
// Through the swift stub, the way Claude Desktop calls it
// ---------------------------------------------------------------------------
function runStub(t, makeBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-stub-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const packed = path.join(root, 'packed-app');
  const stubDir = path.join(packed, 'stubs', '@ant', 'claude-swift', 'js');
  fs.mkdirSync(stubDir, { recursive: true });
  fs.cpSync(path.join(REPO, 'stubs', 'cowork'), path.join(packed, 'cowork'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'stubs', '@ant', 'claude-swift', 'js', 'index.js'), path.join(stubDir, 'index.js'));
  const proj = path.join(root, 'work', 'proj');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'keep.txt'), 'keep\n');
  const script = `
    const addon = require(${JSON.stringify(path.join(stubDir, 'index.js'))});
    let out = '', err = '';
    const heldFolderFds = () => require('fs').readdirSync('/proc/self/fd').filter((fd) => {
      try { return require('fs').readlinkSync('/proc/self/fd/' + fd).startsWith(${JSON.stringify(proj)}); } catch (_) { return false; }
    }).length;
    addon.vm.setEventCallbacks((id, d) => { out += d; }, (id, d) => { err += d; },
      (id, code) => {
        process.stdout.write('\\nRESULT ' + JSON.stringify({ code, out, err, heldFolderFds: heldFolderFds() }));
        process.exit(0);
      },
      (id, msg) => { err += 'ONERROR ' + msg; });
    ${makeBody(proj)}
  `;
  const r = spawnSync(process.execPath, ['-e', script], {
    cwd: packed, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, HOME: root, XDG_CONFIG_HOME: path.join(root, '.config'), CLAUDE_LOG_DIR: path.join(root, 'logs') },
  });
  const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT '));
  assert.ok(line, 'no exit event; stderr:\n' + r.stderr);
  return { ...JSON.parse(line.slice(7)), proj };
}

test('stub: device_bash runs in the bridge sandbox, sees its folder at $HOME/mnt, cannot delete in rw', { skip: SKIP || false }, (t) => {
  const r = runStub(t, (proj) => `
    addon.vm.spawn('oneshot-1', 'rcw-stubtest', 'bash',
      ['-c', 'pwd; ls "$HOME/mnt"; echo hi > "$HOME/mnt/proj/hi.txt" && echo WROTE; rm "$HOME/mnt/proj/keep.txt" 2>/dev/null || echo RM_BLOCKED; test -e /home || echo NO_HOME'],
      '/sessions/rcw-stubtest', undefined,
      { proj: { path: ${JSON.stringify(proj.slice(1))}, mode: 'rw', optional: true } }, false, [], false)
      .then((res) => { if (!res || !Array.isArray(res.failedMounts)) { console.error('bad resolve'); process.exit(3); } });
  `);
  assert.equal(r.code, 0, r.err);
  for (const m of ['/sessions/rcw-stubtest', 'proj', 'WROTE', 'RM_BLOCKED', 'NO_HOME']) assert.ok(r.out.includes(m), m + ' in ' + r.out);
  assert.equal(fs.readFileSync(path.join(r.proj, 'hi.txt'), 'utf8'), 'hi\n');
  assert.equal(fs.existsSync(path.join(r.proj, 'keep.txt')), true);
  assert.equal(r.heldFolderFds, 0, 'the app process released the folder fd after the spawn');
});

test('stub: a malformed rcw- spawn is refused with exit 126 and runs nothing', (t) => {
  const r = runStub(t, (proj) => `
    addon.vm.spawn('oneshot-2', 'rcw-stubtest', '/usr/bin/env',
      ['touch', ${JSON.stringify(path.join(proj, 'pwned'))}],
      '/sessions/rcw-stubtest', undefined, {}, false, [], false);
  `);
  assert.equal(r.code, 126);
  assert.match(r.err, /bridge-sandbox.*not bash/);
  assert.match(r.err, /Nothing was run/);
  assert.equal(fs.existsSync(path.join(r.proj, 'pwned')), false);
});
