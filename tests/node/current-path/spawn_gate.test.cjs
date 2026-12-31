// The bundle wraps its spawns in a macOS helper, and 19.x also reroutes script
// spawns into it below child_process.spawn(). In the utility processes nothing
// answered for that helper, so every git and login-shell spawn failed; in the
// main process every script ended in the exit-127 stub (#223).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const COWORK = path.join(__dirname, '../../../stubs/cowork');
const { createSpawnGate, gatePtySpawn, gateWorkerFork, WORKER_ENTRY_ENV } = require(path.join(COWORK, 'spawn_gate.js'));

const HELPER = '/opt/app/Helpers/disclaimer';

// Admits /usr/bin/git only and records what it was asked.
function setup() {
  const asked = [];
  const registry = {
    resolveDisclaimerCommand(args, { pathEnv } = {}) {
      asked.push({ args, pathEnv });
      const argv = args.slice(args.indexOf('--') + 1);
      return argv[0] === '/usr/bin/git' ? { cmd: argv[0], argv0: '/snap/bin/git', rest: argv.slice(1) } : null;
    },
  };
  const seen = [];
  const binding = () => ({
    spawn(options) { seen.push({ file: options.file, args: options.args }); return 'spawned'; },
  });
  const asynchronous = binding();
  const synchronous = binding();
  createSpawnGate({ disclaimerBin: HELPER, registry }).install({ asynchronous, synchronous });
  return { asked, seen, asynchronous, synchronous };
}

const wrapped = (...argv) => ({ file: HELPER, args: [HELPER, ...argv], envPairs: ['A=1', 'PATH=/usr/bin'] });

test('an admitted command replaces the helper, for that call only', () => {
  const { asked, seen, asynchronous } = setup();
  const options = wrapped('--pgroup', '--', '/usr/bin/git', 'status');
  const before = { ...options };
  assert.equal(asynchronous.spawn(options), 'spawned');
  assert.deepEqual(seen, [{ file: '/usr/bin/git', args: ['/snap/bin/git', 'status'] }]);
  assert.deepEqual(options, before, 'the caller gets its options back');
  assert.deepEqual(asked, [{ args: ['--pgroup', '--', '/usr/bin/git', 'status'], pathEnv: '/usr/bin' }]);
});

test('a refused command goes to the helper path unchanged', () => {
  const { seen, asynchronous, synchronous } = setup();
  const options = wrapped('--ports-only', '--', '/home/u/evil.sh');
  asynchronous.spawn(options);
  synchronous.spawn(options);
  assert.deepEqual(seen, [
    { file: HELPER, args: options.args },
    { file: HELPER, args: options.args },
  ]);
});

test('node-pty: an admitted shell replaces the helper, anything else is left alone', () => {
  const asked = [];
  const registry = {
    resolveDisclaimerCommand(args, { pathEnv } = {}) {
      asked.push({ args, pathEnv });
      return args[1] === '/bin/bash' ? { cmd: '/usr/bin/bash', argv0: '/bin/bash', rest: args.slice(2) } : null;
    },
  };
  const calls = [];
  const spawn = gatePtySpawn((...a) => { calls.push(a); return 'pty'; }, registry);
  const options = { cwd: '/', env: { PATH: '/usr/bin' } };

  assert.equal(spawn(HELPER, ['--', '/bin/bash', '-l'], options), 'pty');
  assert.deepEqual(calls.pop(), ['/usr/bin/bash', ['-l'], options]);
  assert.deepEqual(asked, [{ args: ['--', '/bin/bash', '-l'], pathEnv: '/usr/bin' }]);

  spawn(HELPER, ['--', '/home/u/evil.sh'], options);
  assert.deepEqual(calls.pop(), [HELPER, ['--', '/home/u/evil.sh'], options], 'refused: the stub runs');

  spawn('/bin/bash', ['-l'], options);
  assert.deepEqual(calls.pop(), ['/bin/bash', ['-l'], options]);
  assert.equal(asked.length, 2, 'an unwrapped spawn is not asked about');
});

test('spawns of anything else never reach the registry', () => {
  const { asked, seen, asynchronous, synchronous } = setup();
  const options = { file: '/usr/bin/true', args: ['true'] };
  asynchronous.spawn(options);
  synchronous.spawn(options);
  asynchronous.spawn({ file: HELPER });
  assert.equal(asked.length, 0);
  assert.equal(seen.length, 3);
});

test('the options come back when the spawn throws', () => {
  const asynchronous = { spawn() { throw new Error('EAGAIN'); } };
  createSpawnGate({
    disclaimerBin: HELPER,
    registry: { resolveDisclaimerCommand: () => ({ cmd: '/usr/bin/git', rest: [] }) },
  }).install({ asynchronous });
  const options = wrapped('--', '/usr/bin/git');
  assert.throws(() => asynchronous.spawn(options), /EAGAIN/);
  assert.equal(options.file, HELPER);
});

test('synchronous: a rerouted script runs, a wrap by the bundle itself stays refused', () => {
  const { asked, seen, synchronous } = setup();
  synchronous.spawn(wrapped('--ports-only', '--', '/usr/bin/git', '--version'));
  synchronous.spawn(wrapped('--', '/usr/bin/git', '--version'));
  assert.deepEqual(seen.map((s) => s.file), ['/usr/bin/git', HELPER]);
  assert.equal(asked.length, 1);
});

test('only the bundle\'s own workers start through the worker entry', () => {
  const calls = [];
  const fork = gateWorkerFork((...a) => { calls.push(a); return 'child'; }, '/app/cowork/worker_entry.js');
  const worker = '/app/app.asar/.vite/build/heavy-work-worker/heavyWorkWorker.js';

  assert.equal(fork(worker, ['a'], { serviceName: 'x', env: { PATH: '/bin' } }), 'child');
  assert.deepEqual(calls.pop(), ['/app/cowork/worker_entry.js', ['a'],
    { serviceName: 'x', env: { PATH: '/bin', [WORKER_ENTRY_ENV]: worker } }]);

  fork(worker, { serviceName: 'y' });
  const [, args, options] = calls.pop();
  assert.deepEqual(args, []);
  assert.equal(options.serviceName, 'y');
  assert.equal(options.env.PATH, process.env.PATH, 'no env means the parent\'s, as in Electron');
  assert.equal(process.env[WORKER_ENTRY_ENV], undefined);

  for (const other of ['/home/u/server/index.js', '/app/.vite/build/data.json', undefined]) {
    fork(other, ['b'], { env: {} });
    assert.deepEqual(calls.pop(), [other, ['b'], { env: {} }]);
  }
});

// The rest runs the real thing: a worker shaped like the bundle's, started
// through worker_entry.js, with real children.
function runWorker(t, { helper = false } = {}, body) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spawn-gate-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (rel, text, mode) => {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode });
    return file;
  };
  fs.mkdirSync(path.join(dir, 'electron/dist/resources'), { recursive: true });
  if (helper) write('electron/dist/Helpers/disclaimer', '#!/bin/sh\nexit 127\n', 0o755);
  const declared = write('tools/server.sh', '#!/bin/sh\necho "server $1"\n', 0o755);
  const undeclared = write('tools/stray.sh', '#!/bin/sh\necho stray\n', 0o755);
  write('config/Claude/claude_desktop_config.json',
    JSON.stringify({ mcpServers: { s: { command: declared } } }));
  const worker = write('app/.vite/build/x-worker/xWorker.js', `
    const cp = require('node:child_process'), path = require('node:path'), fs = require('node:fs');
    const helper = path.join(path.dirname(process.resourcesPath), 'Helpers', 'disclaimer');
    // What asar 19.x installs: a script is rewritten to run through the helper.
    for (const target of [cp.ChildProcess.prototype, process.binding('spawn_sync')]) {
      const next = target.spawn;
      target.spawn = function(o) {
        let script = false;
        try {
          fs.accessSync(helper, fs.constants.X_OK);
          script = o.file !== helper && o.args[0] === o.file && fs.readFileSync(o.file, 'latin1').startsWith('#!');
        } catch {}
        if (!script) return next.call(this, o);
        const { file, args } = o;
        o.file = helper; o.args = [helper, '--ports-only', '--', ...args];
        try { return next.call(this, o); } finally { o.file = file; o.args = args; }
      };
    }
    const run = (file, args) => new Promise((res) => cp.execFile(file, args,
      (e, out) => res(e ? String(e.code) : out.trim())));
    const declared = ${JSON.stringify(declared)}, undeclared = ${JSON.stringify(undeclared)};
    (async () => { const out = await (${body})({ cp, helper, run, declared, undeclared });
      console.log('RESULT ' + JSON.stringify(out)); })();
  `);
  const r = spawnSync(process.execPath, ['-e',
    `process.resourcesPath = ${JSON.stringify(path.join(dir, 'electron/dist/resources'))};` +
    `require(${JSON.stringify(path.join(COWORK, 'worker_entry.js'))});`, 'placeholder'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: path.join(dir, 'config'), [WORKER_ENTRY_ENV]: worker },
  });
  const line = /^RESULT (.*)$/m.exec(r.stdout);
  assert.ok(line, r.stdout + r.stderr);
  return { out: JSON.parse(line[1]), worker, stderr: r.stderr };
}

test('a worker\'s wrapped git and shell run, and a refused command still fails', (t) => {
  const { out, worker, stderr } = runWorker(t, {}, async ({ helper, run, declared, undeclared }) => ({
    git: await run(helper, ['--', '/usr/bin/git', '--version']),
    bareGit: await run(helper, ['--ports-only', '--', 'git', '--version']),
    shell: await run(helper, ['--ports-only', '--', '/bin/bash', '-c', 'echo shell']),
    declared: await run(helper, ['--pgroup', '--', declared, 'up']),
    undeclared: await run(helper, ['--', undeclared]),
    script: process.argv[1],
    marker: process.env.COWORK_WORKER_ENTRY === undefined,
  }));
  assert.match(out.git, /^git version/);
  assert.match(out.bareGit, /^git version/);
  assert.equal(out.shell, 'shell');
  assert.equal(out.declared, 'server up');
  assert.equal(out.undeclared, 'ENOENT');
  assert.match(stderr, /BLOCKED.*stray\.sh/);
  assert.equal(out.script, worker);
  assert.ok(out.marker, 'children do not inherit the marker');
});

test('19.x reroute: a declared script runs, an undeclared one ends in the stub', (t) => {
  const { out } = runWorker(t, { helper: true }, async ({ cp, run, declared, undeclared }) => ({
    declared: await run(declared, ['up']),
    undeclared: await run(undeclared, []),
    sync: cp.spawnSync(declared, ['sync'], { encoding: 'utf8' }).stdout.trim(),
    syncUndeclared: cp.spawnSync(undeclared, []).status,
  }));
  assert.deepEqual(out, { declared: 'server up', undeclared: '127', sync: 'server sync', syncUndeclared: 127 });
});
