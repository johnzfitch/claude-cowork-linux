'use strict';

// asar 19.x: four @ant/claude-native members the bundle reaches without a
// typeof guard on the darwin-spoofed (non-win32) path, all implemented in
// safe_fs.js and re-exported by index.js through its `...safeFs` spread:
//   verifyLeafBeneath  -- every open of an existing file (safe-fs vs()/GLe)
//   symlinkBeneath     -- SafeRoot.symlink (worktree copy of package links)
//   mountsInMacFolder  -- before an rm -rf by path (SYNC; .flatMap on result)
//   anyProcessRunsFrom -- before an old Claude Code version is removed
// This checks the wiring: index.js must hand out the safe_fs functions
// themselves, not something later in the export object that shadows them.
//
// The native stub resolves ../../../cowork relative to its packed location and
// requires('electron') at load, so run it from a packed-layout temp copy in a
// child with electron mocked (same harness as the codesign/footprints tests).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function runWithNativeStub(t, body) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-native-19x-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const repoRoot = path.join(__dirname, '..', '..', '..');
  const stubDir = path.join(tempRoot, 'stubs', '@ant', 'claude-native');
  fs.mkdirSync(stubDir, { recursive: true });
  fs.cpSync(path.join(repoRoot, 'stubs', 'cowork'), path.join(tempRoot, 'cowork'), { recursive: true });
  for (const f of ['index.js', 'safe_fs.js']) {
    fs.copyFileSync(path.join(repoRoot, 'stubs', '@ant', 'claude-native', f), path.join(stubDir, f));
  }
  const nativeStubPath = path.join(stubDir, 'index.js');
  const safeFsPath = path.join(stubDir, 'safe_fs.js');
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
    const safeFs = require(${JSON.stringify(safeFsPath)});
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

const MEMBERS = ['verifyLeafBeneath', 'symlinkBeneath', 'mountsInMacFolder', 'anyProcessRunsFrom'];

test('the 19.x members are exported by index.js as the safe_fs functions, on .default too', (t) => {
  const out = runWithNativeStub(t, `
    const names = ${JSON.stringify(MEMBERS)};
    console.log(JSON.stringify(names.map((n) => [
      n, typeof native[n], native[n] === safeFs[n], native.default[n] === safeFs[n],
    ])));
  `);
  for (const [n, type, same, sameDefault] of out) {
    assert.equal(type, 'function', n);
    assert.equal(same, true, n + ' is the safe_fs function, not shadowed');
    assert.equal(sameDefault, true, n + ' on .default');
  }
});

test('the gate members of the tree*/copy* families stay absent (their callers fall back)', (t) => {
  // ng60f8pw's getter hands out the module only if typeof treeFill is a
  // function, and h6ggtfos's lM throws "no add-on" unless copyWake exists:
  // defining either would make a whole unimplemented family mandatory.
  // cloneAt / swapAt stay absent too: every 19.x caller is typeof-guarded,
  // catches, or is unreachable on Linux.
  const out = runWithNativeStub(t, `
    console.log(JSON.stringify(['treeFill', 'copyWake', 'cloneAt', 'swapAt'].map((n) => typeof native[n])));
  `);
  assert.deepEqual(out, ['undefined', 'undefined', 'undefined', 'undefined']);
});

test('through index.js: mountsInMacFolder is synchronous, anyProcessRunsFrom a Promise of true', (t) => {
  const out = runWithNativeStub(t, `
    const m = native.mountsInMacFolder('/');
    const p = native.anyProcessRunsFrom('/nonexistent', 'claude');
    console.log(JSON.stringify({
      isArray: Array.isArray(m), hasProc: Array.isArray(m) && m.includes('/proc'),
      thenable: typeof p.then === 'function', answer: await p,
    }));
  `);
  assert.deepEqual(out, { isArray: true, hasProc: true, thenable: true, answer: true });
});

// Read the name lists straight from index.js, so every listed name is
// checked, not a hand-picked sample.
function namesIn(listName) {
  const src = fs.readFileSync(
    path.join(__dirname, '..', '..', '..', 'stubs', '@ant', 'claude-native', 'index.js'), 'utf8');
  const m = src.match(new RegExp('const ' + listName + ' = \\[([\\s\\S]*?)\\];'));
  assert.ok(m, listName + ' array literal found in index.js');
  const body = m[1].replace(/\/\/[^\n]*/g, '');
  return [...body.matchAll(/'([A-Za-z0-9_$]+)'/g)].map((x) => x[1]);
}

test('every OPTIONAL_ADDON_CALLS name answers undefined, as the absent add-on would', (t) => {
  // is()?.NAME(...) yields undefined when the add-on is absent (off-mac); the
  // stub is present, so each member must exist and give that same undefined.
  const names = namesIn('OPTIONAL_ADDON_CALLS');
  assert.ok(names.length > 40, 'parsed ' + names.length + ' names');
  for (const n of ['getFrontmostAppInfo', 'keepMenuKey', 'changeMark']) assert.ok(names.includes(n), n);
  for (const n of ['readMacSessionState', 'enumRegistrySubkeys', 'enumRegistryValues', 'readThreadWaits']) {
    assert.ok(!names.includes(n), n + ' must not answer undefined');
  }
  const out = runWithNativeStub(t, `
    const names = ${JSON.stringify(names)};
    console.log(JSON.stringify(names.map((n) => [n, typeof native[n], native[n] && native[n]('x', true) === undefined])));
  `);
  assert.equal(out.length, names.length);
  for (const [n, type, undef] of out) {
    assert.equal(type, 'function', n);
    assert.equal(undef, true, n + ' returns undefined');
  }
});

test('the registry and thread-wait add-on calls answer a fresh empty array', (t) => {
  // Callers iterate, .find, .includes or destructure the result directly.
  const names = namesIn('OPTIONAL_ADDON_ARRAY_CALLS');
  assert.deepEqual(names.slice().sort(), ['enumRegistrySubkeys', 'enumRegistryValues', 'readThreadWaits']);
  const out = runWithNativeStub(t, `
    const names = ${JSON.stringify(names)};
    const r = names.map((n) => {
      const a = native[n]('HKLM', 'x'), b = native[n]('HKLM', 'x');
      return [n, Array.isArray(a) && a.length === 0, a !== b];
    });
    // the bundle's shapes: for-of, .find(...)?.data, and [a, b, c] = await ...
    for (const k of native.enumRegistrySubkeys('HKLM', 'x')) throw new Error('not empty: ' + k);
    const data = native.enumRegistryValues('HKCU', 'x').find((e) => e.name === '')?.data;
    const [c, l, u] = await native.readThreadWaits([1, 2, 3]);
    console.log(JSON.stringify({ r, data: data === undefined, c: c?.main === undefined }));
  `);
  for (const [n, empty, fresh] of out.r) {
    assert.equal(empty, true, n + ' returns []');
    assert.equal(fresh, true, n + ' returns a new array each call');
  }
  assert.deepEqual([out.data, out.c], [true, true]);
});

test('readMacSessionState answers null: the screen-lock probe reads "unreadable", telemetry undefined', (t) => {
  // 19.39161.7, index.chunk-gi3tjcrw.js (hL / fVi) and index.chunk-1gy0z3z9.js
  // (d68), reproduced with the loader `is` returning the stub module.
  const out = runWithNativeStub(t, `
    const is = () => native;
    function hL() { try { let e = is(); return !e || typeof e.readMacSessionState != 'function' ? null : e.readMacSessionState(); } catch { return null; } }
    function fVi() { let e = hL(); return e === null ? 'unreadable' : e.hasSessionDictionary ? (e.screenLocked === !0 ? 'locked' : 'unlocked') : 'unreadable'; }
    let state, threw = null;
    try { state = fVi(); } catch (e) { threw = String(e); }
    const onConsole = is()?.readMacSessionState()?.onConsole;
    console.log(JSON.stringify({
      type: typeof native.readMacSessionState, value: native.readMacSessionState(),
      state, threw, onConsoleUndefined: onConsole === undefined,
      lockedCheck: hL()?.screenLocked === !0,
    }));
  `);
  assert.deepEqual(out, {
    type: 'function', value: null, state: 'unreadable', threw: null,
    onConsoleUndefined: true, lockedCheck: false,
  });
});
