// Desktop asar 19.x calls native add-on functions that older asars never
// used. Missing functions crashed whole code paths ("x is not a function"),
// so these tests pin both that the functions exist and what they answer.
//
// Both stubs resolve their cowork helpers relative to the packed app layout
// (<app>/cowork next to <app>/node_modules/@ant/...), so each test copies the
// stub into a temp tree shaped like that and runs it in a child process,
// the same way claude_swift_mount_path.test.cjs does.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const repoRoot = path.join(__dirname, '..', '..', '..');
// Path arguments for stubs that never touch the file system: a neutral, not
// user-specific location; nothing is created there.
const sampleDir = path.join(os.tmpdir(), 'cowork-asar19-sample');

function createPackedApp(t, stubDirParts) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-asar19-'));
  t.after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
  const stubDir = path.join(tempRoot, 'stubs', ...stubDirParts);
  fs.mkdirSync(stubDir, { recursive: true });
  fs.cpSync(path.join(repoRoot, 'stubs', 'cowork'), path.join(tempRoot, 'cowork'), { recursive: true });
  fs.cpSync(path.join(repoRoot, 'stubs', ...stubDirParts), stubDir, { recursive: true });
  return { tempRoot, stubDir };
}

function runScript(tempRoot, script) {
  return spawnSync(process.execPath, ['-e', script], {
    cwd: tempRoot,
    env: { ...process.env, HOME: tempRoot },
    encoding: 'utf8',
    timeout: 15000,
  });
}

/**
 * Calls each table row on the native stub in a packed-app child process and
 * records how it answered, so a family test can pin its stubbed members.
 *
 * @param {object} t Test context; the temp tree is removed after the test.
 * @param {Array<Array>} table Rows of [member, arguments, expected]; only the first two are used here.
 * @returns {{results: object[], exportedNames: string[]}} One outcome per row (member type,
 *   kind: returned, threw, resolved or rejected, error code and message, value) and the stub's export names.
 */
function callNativeFamily(t, table) {
  const { tempRoot, stubDir } = createPackedApp(t, ['@ant', 'claude-native']);
  const rows = table.map(([name, args]) => [name, args]);
  const script = `
    const Module = require('module');
    const originalLoad = Module._load;
    Module._load = function (request, ...rest) {
      if (request === 'electron') {
        return { ipcMain: { handle() {}, removeHandler() {} } };
      }
      return originalLoad.call(this, request, ...rest);
    };
    const native = require(${JSON.stringify(path.join(stubDir, 'index.js'))});
    const settle = async (name, args) => {
      let value;
      try {
        value = native[name](...args);
      } catch (error) {
        return { kind: 'threw', code: error?.code ?? null, message: error?.message ?? null };
      }
      if (value === null || typeof value !== 'object' || typeof value.then !== 'function') {
        return { kind: 'returned', isUndefined: value === undefined, value: value ?? null };
      }
      try {
        const resolved = await value;
        return { kind: 'resolved', isUndefined: resolved === undefined, value: resolved ?? null };
      } catch (error) {
        return { kind: 'rejected', code: error?.code ?? null, message: error?.message ?? null };
      }
    };
    (async () => {
      const results = [];
      for (const [name, args] of ${JSON.stringify(rows)}) {
        results.push({ name, type: typeof native[name], ...(await settle(name, args)) });
      }
      console.log(JSON.stringify({ results, exportedNames: Object.keys(native) }));
    })();
  `;
  const child = runScript(tempRoot, script);
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout.trim().split('\n').pop());
}

/**
 * Asserts a family's stubbed members and its deliberately absent members.
 *
 * @param {{results: object[], exportedNames: string[]}} result Outcome of callNativeFamily().
 * @param {Array<Array>} table Rows of [member, arguments, expected]; expected is exactly one of
 *   { returns }, { resolves } (value, undefined allowed), { throws } or { rejects } (error code).
 * @param {string[]} absentNames Members that must be listed with a reason in absent.json and not exported.
 */
function assertNativeFamily(result, table, absentNames) {
  const kinds = { returns: 'returned', resolves: 'resolved', throws: 'threw', rejects: 'rejected' };
  table.forEach(([name, , expected], index) => {
    const actual = result.results[index];
    const [kind, want] = Object.entries(expected)[0];
    assert.equal(actual.name, name);
    assert.equal(actual.type, 'function', `${name} must be a function`);
    assert.equal(actual.kind, kinds[kind], `${name} must have ${kind}`);
    if (kind === 'throws' || kind === 'rejects') {
      assert.equal(actual.code, want, `${name} error code`);
      return;
    }
    assert.equal(actual.isUndefined, want === undefined, `${name} undefined-ness`);
    if (want !== undefined) {
      assert.deepEqual(actual.value, want, name);
    }
  });
  const absentFile = path.join(repoRoot, 'stubs', '@ant', 'claude-native', 'absent.json');
  const absent = JSON.parse(fs.readFileSync(absentFile, 'utf8'));
  for (const name of absentNames) {
    assert.equal(typeof absent[name] === 'string' && absent[name].length > 0, true, `${name} listed with a reason`);
    assert.equal(result.exportedNames.includes(name), false, `${name} must not be exported`);
  }
}

test('claude-swift stub reports VM support and no native feature groups', (t) => {
  const { tempRoot, stubDir } = createPackedApp(t, ['@ant', 'claude-swift', 'js']);

  const script = `
    const addon = require(${JSON.stringify(path.join(stubDir, 'index.js'))});
    // Not awaited: startVM compares the return value directly.
    const support = addon.vm.isVirtualizationSupported();
    console.log(JSON.stringify({
      support,
      pressureSubscribed: addon.memoryPressure.subscribe(() => {}),
      networkSubscribed: addon.networkPath.subscribe(() => {}),
      harbor: addon.nativeGroup('harbor') === undefined,
      sableOtter: addon.nativeGroup('sableOtter') === undefined,
    }));
    process.exit(0);
  `;

  const child = runScript(tempRoot, script);
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout.trim().split('\n').pop());

  // "supported" is the value the asar caches and compares against; it
  // matches the patched platform gate, which also reports supported.
  assert.equal(result.support, 'supported');
  // The harbor feature checks `nativeGroup("harbor") !== void 0`, so the
  // stub must return undefined, not null, to keep the feature off.
  assert.equal(result.harbor, true);
  assert.equal(result.sableOtter, true);
  // No Linux source feeds these monitors, so subscribe() must say so; the app
  // then falls back to "no pressure telemetry" and "neither Low Data nor metered".
  assert.equal(result.pressureSubscribed, false);
  assert.equal(result.networkSubscribed, false);
});

test('claude-swift stub answers the asar 19.x desktop and updater members', (t) => {
  const { tempRoot, stubDir } = createPackedApp(t, ['@ant', 'claude-swift', 'js']);

  const script = `
    const addon = require(${JSON.stringify(path.join(stubDir, 'index.js'))});
    const absent = require(${JSON.stringify(path.join(stubDir, 'absent.json'))});
    console.log(JSON.stringify({
      assistiveToolOn: addon.desktop.isAssistiveToolOn,
      jobInfo: addon.updater.getShipItJobInfo(),
      removed: addon.updater.removeShipItJob(),
      absentNames: Object.keys(absent),
      present: Object.keys(absent).filter((name) => name in addon),
    }));
    process.exit(0);
  `;

  const child = runScript(tempRoot, script);
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout.trim().split('\n').pop());

  // The bundle reads this as a property, so a function here would be truthy
  // and report an assistive tool as active.
  assert.equal(result.assistiveToolOn, false);
  // No ShipIt job exists on Linux; the caller reads `.label`, finds none and
  // logs "no bundle identifier, skipping".
  assert.deepEqual(result.jobInfo, {});
  // The caller reads `.removed` and `.error`: nothing was removed, and no
  // error is invented, so it logs "job may already be gone: no error".
  assert.deepEqual(result.removed, { removed: false });
  // These members are feature-detected by the app, so they must stay absent.
  for (const name of ['keychain', 'sessionHalo', 'permissionFixer', 'simulatorView']) {
    assert.ok(result.absentNames.includes(name), name + ' listed in absent.json');
  }
  assert.deepEqual(result.present, []);
});

test('claude-native stub refuses the asar 19.x hardware key and attestation calls', (t) => {
  // Linux has no Secure Enclave and no attested Mach channel. These calls
  // must never hand out a key, a signature or an attested answer: each one
  // rejects. The bundle classifies key errors by message: only the
  // "hardwareKeyUnavailable:" prefix makes the device registry read "no_tpm"
  // and register a keyless device (its dev software key is off in release
  // builds); any other message makes it fail with "this computer's device
  // could not be looked up". Pairing logs the attested request's rejection as
  // "native call threw". They must reject rather than throw, because some
  // callers pass the call's promise straight into a wrapper that only catches
  // rejections.
  const table = [
    ['hardwareKeyGetOrCreate', ['com.anthropic.claude.device', true], { rejects: 'ENOSYS' }],
    ['hardwareKeySign', ['com.anthropic.claude.device', [0]], { rejects: 'ENOSYS' }],
    ['attestedMachRequest', ['com.example.partner', 'TEAMID1234', [123, 125]], { rejects: 'ENOSYS' }],
    ['heldBlocksAt', [[3], 1], { rejects: 'ENOSYS' }],
    ['materializeDatalessFile', [sampleDir], { rejects: 'ENOSYS' }],
    ['removeTreeAt', [3, 'x'], { rejects: 'ENOSYS' }],
    ['shareBlocksAt', [3, {}], { rejects: 'ENOSYS' }],
    // null makes the session state unknown: the device registry then treats
    // protected data as shut (protection stays on), exactly as without the call.
    ['readMacSessionState', [], { returns: null }],
  ];
  // Feature-detected (`typeof e?.hardwareKeyPlatformType!="function"`), or
  // called inside try/catch that reads a failure as "no key" (hardwareKeyExists).
  const absentNames = ['hardwareKeyPlatformType', 'hardwareKeyExists'];

  const result = callNativeFamily(t, table);
  assertNativeFamily(result, table, absentNames);
  for (const index of [0, 1]) {
    const { name, message } = result.results[index];
    assert.ok(message.startsWith('hardwareKeyUnavailable:'), `${name} message must carry the key-unavailable prefix`);
  }
});

test('every absent.json entry has a reason and is not exported', (t) => {
  // absent.json lists members the bundle feature-detects or guards itself.
  // Exporting one of them would switch a macOS- or Windows-only path on.
  const absent = JSON.parse(fs.readFileSync(
    path.join(repoRoot, 'stubs', '@ant', 'claude-native', 'absent.json'), 'utf8'));
  const { exportedNames } = callNativeFamily(t, []);
  for (const [name, reason] of Object.entries(absent)) {
    assert.ok(typeof reason === 'string' && reason.length > 0, `${name} needs a reason`);
    assert.equal(exportedNames.includes(name), false, `${name} must not be exported`);
  }
});

test('absent.json lists only real add-on members; audit false positives live in the ignore file', () => {
  // Option callbacks and settings fields the audit mistook for swift members
  // belong in the audit's ignore file. computerUse is a real swift member
  // that the bundle presence-checks (`if(!e.computerUse)throw ...`), so it
  // stays in absent.json.
  const swiftAbsent = JSON.parse(fs.readFileSync(
    path.join(repoRoot, 'stubs', '@ant', 'claude-swift', 'js', 'absent.json'), 'utf8',
  ));
  const ignored = JSON.parse(fs.readFileSync(path.join(repoRoot, 'tests', 'tools', 'asar-stub-audit-ignore.json'), 'utf8'));
  const table = [
    ['screenshots', 'ignored'],
    ['getPersonsPointerComesFirstEnabled', 'ignored'],
    ['keepsWholeClipboard', 'ignored'],
    ['userIsTypingToClaude', 'ignored'],
    ['computerUse', 'absent'],
  ];

  for (const [name, place] of table) {
    assert.equal(name in swiftAbsent, place === 'absent', `swift ${name} in absent.json`);
    assert.equal(`swift.${name}` in ignored, place === 'ignored', `swift.${name} in the ignore file`);
  }
  assert.doesNotMatch(swiftAbsent.computerUse, /false positive/);
  for (const reason of Object.values(swiftAbsent)) {
    assert.doesNotMatch(reason, /false positive/);
  }
});

test('claude-swift stub answers the share check without downloading', (t) => {
  const { tempRoot, stubDir } = createPackedApp(t, ['@ant', 'claude-swift', 'js']);

  // A curl that only leaves a mark, so a regression never touches the network.
  const binDir = path.join(tempRoot, 'fake-bin');
  const curlMark = path.join(tempRoot, 'curl-ran');
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(binDir, 'curl'), `#!/bin/sh\n: > '${curlMark}'\nexit 22\n`, { mode: 0o755 });

  const script = `
    process.env.PATH = ${JSON.stringify(binDir)} + ':' + process.env.PATH;
    process.env.XDG_CONFIG_HOME = ${JSON.stringify(path.join(tempRoot, 'config'))};
    const path = require('path');
    const addon = require(${JSON.stringify(path.join(stubDir, 'index.js'))});
    const storage = path.join(process.env.XDG_CONFIG_HOME, 'Claude', 'claude-code-vm');
    addon.vm.installSdk(storage.slice(1), 'share-check-only').then((result) => {
      console.log(JSON.stringify(result));
      process.exit(0);
    });
  `;

  const child = runScript(tempRoot, script);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout.trim().split('\n').pop()), { success: true });
  assert.equal(fs.existsSync(curlMark), false, 'the share check must not download');
});
