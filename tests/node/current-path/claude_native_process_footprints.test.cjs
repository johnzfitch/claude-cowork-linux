const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// asar 2.9939.x process-memory sampler (Cin/win/Tin):
//   n.readProcessFootprints(pids).finally(...)  -> must be a Promise
//   result[i] -> { footprintBytes, commitBytes, creationTime } | null, by position
//
// The native stub resolves ../../../cowork relative to its packed location and
// requires('electron') at load, so run it from a packed-layout temp copy in a
// child with electron mocked.
function packNativeStub(t) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-native-footprints-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const repoRoot = path.join(__dirname, '..', '..', '..');
  const stubDir = path.join(tempRoot, 'stubs', '@ant', 'claude-native');
  fs.mkdirSync(stubDir, { recursive: true });
  fs.cpSync(path.join(repoRoot, 'stubs', 'cowork'), path.join(tempRoot, 'cowork'), { recursive: true });
  for (const f of ['index.js', 'safe_fs.js']) {
    fs.copyFileSync(path.join(repoRoot, 'stubs', '@ant', 'claude-native', f), path.join(stubDir, f));
  }
  return { tempRoot, nativeStubPath: path.join(stubDir, 'index.js') };
}

function runWithNativeStub(t, body) {
  const { tempRoot, nativeStubPath } = packNativeStub(t);
  const home = path.join(tempRoot, 'home');
  fs.mkdirSync(home, { recursive: true });
  const script = `
    const Module = require('module');
    const origResolve = Module._resolveFilename;
    Module._resolveFilename = function (request, ...rest) {
      if (request === 'electron') return '__mock_electron__';
      return origResolve.call(this, request, ...rest);
    };
    require.cache['__mock_electron__'] = { id: '__mock_electron__', filename: '__mock_electron__', loaded: true, exports: { ipcMain: { handle() {}, on() {} } } };
    const native = require(${JSON.stringify(nativeStubPath)});
    (async () => { ${body} })().then(() => process.exit(0), (e) => { console.error(e && e.stack || e); process.exit(1); });
  `;
  const child = spawnSync(process.execPath, ['-e', script], {
    cwd: tempRoot,
    env: { ...process.env, HOME: home },
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const lines = child.stdout.trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

test('readProcessFootprints is exported on both the module and .default', (t) => {
  const out = runWithNativeStub(t, `
    console.log(JSON.stringify([typeof native.readProcessFootprints, typeof native.default.readProcessFootprints]));
  `);
  assert.deepEqual(out, ['function', 'function']);
});

test('readProcessFootprints returns a Promise aligned with the input pids', (t) => {
  const out = runWithNativeStub(t, `
    const p = native.readProcessFootprints([process.pid, 0, -5, 2147483646, 1.5]);
    const thenable = typeof p.then === 'function' && typeof p.finally === 'function';
    const r = await p;
    console.log(JSON.stringify({ thenable, r }));
  `);
  assert.equal(out.thenable, true);
  assert.equal(out.r.length, 5);
  const own = out.r[0];
  assert.deepEqual(Object.keys(own).sort(), ['commitBytes', 'creationTime', 'footprintBytes']);
  assert.equal(typeof own.footprintBytes, 'number');
  assert.ok(own.footprintBytes > 0);
  assert.equal(own.footprintBytes % 1024, 0);
  assert.equal(own.commitBytes, null);
  assert.equal(own.creationTime, null);
  assert.deepEqual(out.r.slice(1), [null, null, null, null]);
});

test('readProcessFootprints resolves (never rejects) on bad input', (t) => {
  const out = runWithNativeStub(t, `
    console.log(JSON.stringify([await native.readProcessFootprints(), await native.readProcessFootprints([])]));
  `);
  assert.deepEqual(out, [[], []]);
});
