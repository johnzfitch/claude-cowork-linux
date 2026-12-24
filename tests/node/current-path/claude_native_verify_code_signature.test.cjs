'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// asar 5.x: maybeGetClaudeNative()?.verifyCodeSignature(path[, _, pkg]).
//   updater:   await (n?.verifyCodeSignature(...).catch(() => void 0))
//              -> must return a Promise; trusted only if ok && known signerSha256
//   host check: await (n?.verifyCodeSignature(p)) ?? { ok: false, error: "unavailable" }
// Linux has no signing authority to ask: the stub must fail closed with that
// same "unavailable" verdict, never ok, never throwing.
//
// The native stub resolves ../../../cowork relative to its packed location and
// requires('electron') at load, so run it from a packed-layout temp copy in a
// child with electron mocked (same harness as the footprints test).
function runWithNativeStub(t, body) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-native-codesign-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const repoRoot = path.join(__dirname, '..', '..', '..');
  const stubDir = path.join(tempRoot, 'stubs', '@ant', 'claude-native');
  fs.mkdirSync(stubDir, { recursive: true });
  fs.cpSync(path.join(repoRoot, 'stubs', 'cowork'), path.join(tempRoot, 'cowork'), { recursive: true });
  for (const f of ['index.js', 'safe_fs.js']) {
    fs.copyFileSync(path.join(repoRoot, 'stubs', '@ant', 'claude-native', f), path.join(stubDir, f));
  }
  const nativeStubPath = path.join(stubDir, 'index.js');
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

test('verifyCodeSignature is exported on both the module and .default', (t) => {
  const out = runWithNativeStub(t, `
    console.log(JSON.stringify([typeof native.verifyCodeSignature, typeof native.default.verifyCodeSignature]));
  `);
  assert.deepEqual(out, ['function', 'function']);
});

test('verifyCodeSignature returns a Promise that fails closed as "unavailable"', (t) => {
  const out = runWithNativeStub(t, `
    const p = native.verifyCodeSignature(process.execPath, undefined, 'pkg');
    const thenable = typeof p.then === 'function' && typeof p.catch === 'function';
    // The updater's exact call shape: chained .catch on the result.
    const viaCatch = await p.catch(() => 'rejected');
    const oneArg = await native.verifyCodeSignature('/nonexistent');
    const noArgs = await native.verifyCodeSignature();
    console.log(JSON.stringify({ thenable, viaCatch, oneArg, noArgs }));
  `);
  assert.equal(out.thenable, true);
  for (const v of [out.viaCatch, out.oneArg, out.noArgs]) {
    assert.deepEqual(v, { ok: false, error: 'unavailable' });
    assert.ok(!('signerSha256' in v));
    assert.ok(!('status' in v));
  }
});
