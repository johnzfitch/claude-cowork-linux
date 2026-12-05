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
    if (Object.prototype.hasOwnProperty.call(files, p)) return { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false };
    const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
  };
  return {
    realpath: (p) => { const r = resolve(p); statOf(r); return r; },
    stat: (p) => statOf(resolve(p)),
    lstat: (p) => (links[p] ? { isSymbolicLink: () => true, isDirectory: () => false } : statOf(p)),
    readlink: (p) => links[p],
    readFile: (p) => { if (!Object.prototype.hasOwnProperty.call(files, p)) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; } return files[p]; },
    exists: (p) => d.has(p) || Object.prototype.hasOwnProperty.call(files, p),
  };
}

const HOME = '/var/home/u';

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
test('resolveBridgeMounts: root-relative paths (Desktop >= 1.569) resolve; modes kept; unknown mode -> ro', () => {
  const fsops = fakeFs({ dirs: [HOME + '/proj', HOME + '/docs', HOME + '/odd'] });
  const { mounts, failed } = bs.resolveBridgeMounts({
    proj: { path: 'var/home/u/proj', mode: 'rw' },
    docs: { path: 'var/home/u/docs', mode: 'rwd' },
    odd: { path: 'var/home/u/odd', mode: 'weird' },
  }, { realHome: HOME, fsops });
  assert.deepEqual(failed, []);
  assert.deepEqual(mounts, [
    { name: 'proj', hostPath: HOME + '/proj', mode: 'rw' },
    { name: 'docs', hostPath: HOME + '/docs', mode: 'rwd' },
    { name: 'odd', hostPath: HOME + '/odd', mode: 'ro' },
  ]);
});

test('resolveBridgeMounts: /home -> /var/home symlink resolves to the real path', () => {
  const fsops = fakeFs({ dirs: [HOME + '/proj'], links: { '/home': '/var/home' } });
  const { mounts } = bs.resolveBridgeMounts({ proj: { path: 'home/u/proj', mode: 'rw' } }, { realHome: HOME, fsops });
  assert.equal(mounts[0].hostPath, HOME + '/proj');
});

test('resolveBridgeMounts: home-relative paths from older builds still resolve', () => {
  const fsops = fakeFs({ dirs: [HOME + '/proj'] });
  const { mounts } = bs.resolveBridgeMounts({ proj: { path: 'proj', mode: 'rw' } }, { realHome: HOME, fsops });
  assert.equal(mounts[0].hostPath, HOME + '/proj');
});

test('resolveBridgeMounts: home itself, shallow roots and protected locations are refused', () => {
  const fsops = fakeFs({ dirs: [HOME, '/var/home', HOME + '/.ssh', HOME + '/.config', HOME + '/.local/share/claude-desktop/stubs', HOME + '/.config/claude-cowork', HOME + '/ok'] });
  const { mounts, failed } = bs.resolveBridgeMounts({
    home: { path: 'var/home/u', mode: 'rw' },
    shallow: { path: 'var/home', mode: 'ro' },
    ssh: { path: 'var/home/u/.ssh', mode: 'ro' },
    config: { path: 'var/home/u/.config', mode: 'rw' },
    install: { path: 'var/home/u/.local/share/claude-desktop/stubs', mode: 'rw' },
    optin: { path: 'var/home/u/.config/claude-cowork', mode: 'rw' },
    ok: { path: 'var/home/u/ok', mode: 'rw' },
  }, { realHome: HOME, fsops });
  assert.deepEqual(mounts.map((m) => m.name), ['ok']);
  assert.deepEqual(failed.sort(), ['config', 'home', 'install', 'optin', 'shallow', 'ssh']);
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

test('resolveBridgeMounts: traversal, bad names and missing folders fail without widening', () => {
  const fsops = fakeFs({ dirs: [HOME + '/proj'] });
  const { mounts, failed } = bs.resolveBridgeMounts({
    up: { path: 'var/home/u/../../etc', mode: 'ro' },
    '../x': { path: 'var/home/u/proj', mode: 'rw' },
    gone: { path: 'var/home/u/gone', mode: 'rw' },
  }, { realHome: HOME, fsops });
  assert.deepEqual(mounts, []);
  assert.equal(failed.length, 3);
});

// ---------------------------------------------------------------------------
// Opt-ins
// ---------------------------------------------------------------------------
test('loadBridgeOptions: no file means no network and no extra files', () => {
  const r = bs.loadBridgeOptions({ realHome: HOME, env: {}, fsops: fakeFs() });
  assert.equal(r.network, false);
  assert.deepEqual(r.readOnlyFiles, []);
});

test('loadBridgeOptions: network must be literally true; files must be real files inside home and not app state', () => {
  const cfg = HOME + '/.config/claude-cowork/bridge.json';
  const fsops = fakeFs({
    dirs: [HOME + '/dir'],
    files: {
      [cfg]: JSON.stringify({ network: 'yes', readOnlyFiles: ['~/.clasprc-medical.json', '~/dir', '/etc/passwd', '~/.config/Claude/config.json', '~/missing', 42] }),
      [HOME + '/.clasprc-medical.json']: '{}',
      '/etc/passwd': '',
      [HOME + '/.config/Claude/config.json']: '{}',
    },
  });
  const r = bs.loadBridgeOptions({ realHome: HOME, env: {}, fsops });
  assert.equal(r.network, false);
  assert.deepEqual(r.readOnlyFiles, [{ hostPath: HOME + '/.clasprc-medical.json', homeRelative: '.clasprc-medical.json' }]);
});

test('loadBridgeOptions: XDG_CONFIG_HOME is honoured; malformed JSON falls back to defaults', () => {
  const fsops = fakeFs({ files: { '/cfg/claude-cowork/bridge.json': '{"network": true}' } });
  assert.equal(bs.loadBridgeOptions({ realHome: HOME, env: { XDG_CONFIG_HOME: '/cfg' }, fsops }).network, true);
  const bad = fakeFs({ files: { [HOME + '/.config/claude-cowork/bridge.json']: '{nope' } });
  assert.equal(bs.loadBridgeOptions({ realHome: HOME, env: {}, fsops: bad }).network, false);
});

// ---------------------------------------------------------------------------
// The bwrap plan
// ---------------------------------------------------------------------------
function plan(overrides = {}) {
  return bs.buildBridgeSandbox({
    processName: 'rcw-abc',
    script: 'echo hi',
    mounts: [
      { name: 'proj', hostPath: HOME + '/proj', mode: 'rw' },
      { name: 'docs', hostPath: HOME + '/docs', mode: 'ro' },
      { name: 'scratch', hostPath: HOME + '/scratch', mode: 'rwd' },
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

test('plan: empty root, no host home, cleared env, private namespaces, no network by default', () => {
  const { command, args } = plan();
  assert.equal(command, 'bwrap');
  for (const f of ['--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-ipc', '--unshare-net', '--new-session', '--die-with-parent', '--clearenv']) {
    assert.ok(args.includes(f), f);
  }
  const sep = args.indexOf('--');
  const before = args.slice(0, sep);
  assert.ok(!before.includes('/'), 'host root is never bound');
  assert.ok(!before.some((a) => typeof a === 'string' && a.startsWith('/home')), 'no /home');
  assert.ok(!pairs(before, '--ro-bind').some(([src]) => src === '/var/home' || src === HOME), 'no real home');
  const setenv = pairs(before, '--setenv').map(([k]) => k);
  assert.ok(setenv.includes('GIT_OPTIONAL_LOCKS'));
  assert.ok(!setenv.includes('DBUS_SESSION_BUS_ADDRESS'));
  assert.ok(!setenv.includes('LD_PRELOAD'));
  assert.deepEqual(pairs(before, '--setenv').find(([k]) => k === 'HOME'), ['HOME', '/sessions/rcw-abc']);
  assert.ok(!before.includes('/run/systemd/resolve'), 'resolver only bound with network on');
});

test('plan: folders at /bridge/mnt/<name> by mode, reached from $HOME/mnt', () => {
  const { args } = plan();
  const sep = args.indexOf('--');
  const before = args.slice(0, sep);
  assert.deepEqual(pairs(before, '--bind'), [[HOME + '/proj', '/bridge/mnt/proj'], [HOME + '/scratch', '/bridge/mnt/scratch']]);
  assert.ok(pairs(before, '--ro-bind').some(([s, d]) => s === HOME + '/docs' && d === '/bridge/mnt/docs'));
  assert.ok(pairs(before, '--symlink').some(([t, d]) => t === '/bridge/mnt' && d === '/sessions/rcw-abc/mnt'));
  assert.equal(before[before.indexOf('--chdir') + 1], '/sessions/rcw-abc');
});

test('plan: an rw folder runs bash under the Landlock helper; rw is no-delete, rwd and scratch are full', () => {
  const { args, summary } = plan();
  assert.equal(summary.landlock, true);
  const sep = args.indexOf('--');
  assert.deepEqual(args.slice(sep + 1, sep + 4), ['/usr/bin/python3', '-I', '-S']);
  const spec = JSON.parse(args[sep + 6]);
  assert.deepEqual(spec.noDelete, ['/bridge/mnt/proj']);
  assert.ok(spec.full.includes('/bridge/mnt/scratch'));
  assert.ok(spec.full.includes('/sessions/rcw-abc'));
  assert.ok(!spec.full.includes('/bridge/mnt/proj'));
  assert.ok(!spec.full.some((p) => p === '/bridge/mnt' || p === '/bridge'), 'no grant above the folders');
  assert.deepEqual(args.slice(-3), ['/usr/bin/bash', '-c', 'echo hi']);
});

test('plan: with no rw folder, bash runs directly (ro is enforced by the bind, rwd needs no guard)', () => {
  const { args, summary } = plan({ mounts: [{ name: 'docs', hostPath: HOME + '/docs', mode: 'ro' }], python: null });
  assert.equal(summary.landlock, false);
  const sep = args.indexOf('--');
  assert.deepEqual(args.slice(sep + 1), ['/usr/bin/bash', '-c', 'echo hi']);
});

test('plan: network opt-in shares the network and binds the resolver; read-only files land under the sandbox HOME', () => {
  const { args, summary } = plan({ options: { network: true, readOnlyFiles: [{ hostPath: HOME + '/.clasprc-medical.json', homeRelative: '.clasprc-medical.json' }] } });
  assert.equal(summary.network, true);
  assert.ok(!args.includes('--unshare-net'));
  assert.ok(pairs(args, '--ro-bind').some(([s, d]) => s === '/run/systemd/resolve' && d === '/run/systemd/resolve'));
  assert.ok(pairs(args, '--ro-bind').some(([s, d]) => s === HOME + '/.clasprc-medical.json' && d === '/sessions/rcw-abc/.clasprc-medical.json'));
});

test('planBridgeSpawn: refuses rather than falling back', () => {
  assert.throws(() => bs.planBridgeSpawn({ processName: 'rcw-abc', script: 'x', additionalMounts: {}, bwrapAvailable: () => false, homedir: HOME, fsops: fakeFs({ dirs: [HOME] }) }), /bubblewrap/);
  assert.throws(() => bs.planBridgeSpawn({
    processName: 'rcw-abc', script: 'x', homedir: HOME,
    additionalMounts: { proj: { path: 'var/home/u/proj', mode: 'rw' } },
    bwrapAvailable: () => true, fsops: fakeFs({ dirs: [HOME, HOME + '/proj'] }),
  }), /python3/);
});

test('LANDLOCK_HELPER compiles', () => {
  const r = spawnSync('python3', ['-I', '-S', '-c', 'import sys; compile(sys.stdin.read(), "helper", "exec")'], { input: bs.LANDLOCK_HELPER, encoding: 'utf8' });
  if (r.error) return; // no python3 here: the e2e tests skip too
  assert.equal(r.status, 0, r.stderr);
});

// ---------------------------------------------------------------------------
// End to end: real bwrap + Landlock
// ---------------------------------------------------------------------------
function canRunSandbox() {
  let probePlan;
  try {
    probePlan = bs.planBridgeSpawn({ processName: 'rcw-probe', script: 'true', additionalMounts: {}, homedir: os.tmpdir(), env: {}, bwrapAvailable: () => true });
  } catch (e) { return 'cannot plan: ' + e.message; }
  const probe = spawnSync(probePlan.command, probePlan.args, { stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } });
  if (probe.status !== 0) return 'bwrap cannot create namespaces here';
  if (!fs.existsSync('/usr/bin/python3')) return 'no /usr/bin/python3';
  const ll = spawnSync('/usr/bin/python3', ['-I', '-S', '-c', 'import ctypes;l=ctypes.CDLL(None,use_errno=True);l.syscall.restype=ctypes.c_long;print(l.syscall(444,None,ctypes.c_size_t(0),ctypes.c_uint32(1)))'], { encoding: 'utf8' });
  if (!(Number(ll.stdout) >= 1)) return 'kernel has no Landlock';
  return null;
}
const SKIP = canRunSandbox();

function runInSandbox(t, mountsSpec, script, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-sbx-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home', 'u');
  const additionalMounts = {};
  for (const [name, mode] of Object.entries(mountsSpec)) {
    const dir = path.join(home, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'keep\n');
    additionalMounts[name] = { path: dir.slice(1), mode };
  }
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(home, '.ssh', 'id'), 'secret\n');
  const p = bs.planBridgeSpawn({
    processName: 'rcw-e2e', script, additionalMounts, homedir: home,
    env: { XDG_CONFIG_HOME: path.join(home, '.config') }, bwrapAvailable: () => true, ...extra,
  });
  const r = spawnSync(p.command, p.args, { encoding: 'utf8', cwd: '/', env: { PATH: '/usr/bin:/bin' } });
  return { ...r, home, plan: p };
}

test('e2e: folders appear under $HOME/mnt; rw writes but cannot delete or rename; rwd deletes; ro is read-only', { skip: SKIP || false }, (t) => {
  const r = runInSandbox(t, { proj: 'rw', scratch: 'rwd', docs: 'ro' }, [
    'ls "$HOME/mnt"',
    'echo new > "$HOME/mnt/proj/new.txt" && echo RW_WRITE',
    'echo more >> "$HOME/mnt/proj/keep.txt" && echo RW_APPEND',
    'rm "$HOME/mnt/proj/keep.txt" 2>/dev/null || echo RW_RM_BLOCKED',
    'mv "$HOME/mnt/proj/new.txt" "$HOME/mnt/proj/n2.txt" 2>/dev/null || echo RW_MV_BLOCKED',
    'rm "$HOME/mnt/scratch/keep.txt" && echo RWD_RM',
    'echo x > "$HOME/mnt/docs/x" 2>/dev/null || echo RO_BLOCKED',
  ].join('\n'));
  assert.equal(r.status, 0, r.stderr);
  for (const marker of ['docs\nproj\nscratch', 'RW_WRITE', 'RW_APPEND', 'RW_RM_BLOCKED', 'RW_MV_BLOCKED', 'RWD_RM', 'RO_BLOCKED']) {
    assert.ok(r.stdout.includes(marker), marker + ' in:\n' + r.stdout);
  }
  assert.equal(fs.existsSync(path.join(r.home, 'proj', 'keep.txt')), true);
  assert.equal(fs.existsSync(path.join(r.home, 'proj', 'new.txt')), true);
  assert.equal(fs.existsSync(path.join(r.home, 'scratch', 'keep.txt')), false);
});

test('e2e: nothing outside the folders is reachable; scratch works; network is off', { skip: SKIP || false }, (t) => {
  const r = runInSandbox(t, { proj: 'rw' }, [
    'test -e /home || test -e /var/home || echo NO_HOST_HOME',
    'test -e "$HOME/.ssh" || echo NO_SSH',
    'env | grep -q DBUS || echo NO_DBUS',
    'echo s > "$HOME/s" && rm "$HOME/s" && echo HOME_SCRATCH',
    'echo t > /tmp/t && rm /tmp/t && echo TMP_SCRATCH',
    'echo z > /dev/null && echo DEV_NULL',
    '(exec 3<>/dev/tcp/127.0.0.1/9) 2>&1 | grep -q unreachable && echo NO_NET || ip -o link 2>/dev/null | grep -vc " lo:" | grep -qx 0 && echo NO_NET',
    'pwd',
  ].join('\n'));
  assert.equal(r.status, 0, r.stderr);
  for (const marker of ['NO_HOST_HOME', 'NO_SSH', 'NO_DBUS', 'HOME_SCRATCH', 'TMP_SCRATCH', 'DEV_NULL', '/sessions/rcw-e2e']) {
    assert.ok(r.stdout.includes(marker), marker + ' in:\n' + r.stdout);
  }
  const netIn = spawnSync('bash', ['-c', 'readlink /proc/self/ns/net'], { encoding: 'utf8' }).stdout.trim();
  const r2 = runInSandbox(t, { proj: 'rw' }, 'readlink /proc/self/ns/net');
  assert.notEqual(r2.stdout.trim(), netIn, 'own network namespace when network is off');
});

test('e2e: git in an rw folder can commit only with delete permission (rwd), as on the VM', { skip: SKIP || (spawnSync('git', ['--version']).status !== 0 ? 'no git' : false) }, (t) => {
  const script = 'cd "$HOME/mnt/repo" && git init -q && git -c user.name=t -c user.email=t@t add keep.txt && git -c user.name=t -c user.email=t@t commit -qm c && echo COMMITTED';
  const rw = runInSandbox(t, { repo: 'rw' }, script);
  assert.ok(!rw.stdout.includes('COMMITTED'), 'git needs to delete its lock files');
  const rwd = runInSandbox(t, { repo: 'rwd' }, script);
  assert.ok(rwd.stdout.includes('COMMITTED'), rwd.stderr);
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
    addon.vm.setEventCallbacks((id, d) => { out += d; }, (id, d) => { err += d; },
      (id, code) => { process.stdout.write('\\nRESULT ' + JSON.stringify({ code, out, err })); process.exit(0); },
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
