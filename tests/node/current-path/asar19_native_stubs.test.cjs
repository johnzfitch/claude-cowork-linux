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

test('claude-native stub answers the asar 19.x page guards and menu hooks', (t) => {
  const { tempRoot, stubDir } = createPackedApp(t, ['@ant', 'claude-native']);

  // The native stub imports ipcMain from electron at load time. Plain node
  // has no electron module, so a minimal stand-in is injected via Module._load.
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
    native.readProcessFootprints([101, 202]).then((footprints) => {
      console.log(JSON.stringify({
        types: ['keepMenuKey', 'setMacDataFolderOpen', 'setMacPageMenuGuard',
          'setMacPagePrintGuard', 'setFolderUploadGuard', 'setMacFilePanelGuard',
          'setMacPanelFolderLook', 'setMacCoveredCheck', 'setMacLowMemoryPause', 'exitWithin',
          'readProcessFootprints']
          .map((name) => typeof native[name]),
        keepMenuKey: native.keepMenuKey('Zoom In', '!'),
        menuGuard: native.setMacPageMenuGuard(true),
        printGuard: native.setMacPagePrintGuard(true),
        folderGuard: native.setFolderUploadGuard(true, () => {}),
        filePanelGuard: native.setMacFilePanelGuard(true),
        panelFolderLook: native.setMacPanelFolderLook(true),
        exitWithin: native.exitWithin(0, 5000),
        coveredCheck: native.setMacCoveredCheck(true),
        lowMemoryPause: native.setMacLowMemoryPause(false),
        dataFolder: native.setMacDataFolderOpen(true),
        footprints,
      }));
    });
  `;

  const child = runScript(tempRoot, script);
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout.trim().split('\n').pop());

  assert.deepEqual(result.types, Array(11).fill('function'));
  // Electron's accelerators keep handling the key; the add-on claims nothing.
  assert.equal(result.keepMenuKey, false);
  // Linux cannot install these guards. Reporting true would make the app
  // believe pages are prevented from opening menus/print dialogs or reading
  // folders, so the stub must say "not in place".
  assert.equal(result.menuGuard, false);
  assert.equal(result.printGuard, false);
  assert.equal(result.folderGuard, false);
  assert.equal(result.filePanelGuard, false);
  assert.equal(result.panelFolderLook, false);
  // gracefulQuit() already forces the exit on Linux; the stub must not
  // start a second, competing exit timer.
  assert.equal(result.exitWithin, undefined);
  // "no-add-on" is the state the asar itself uses when the add-on lacks the
  // call, so it logs "not in place" instead of claiming the fix is on.
  assert.equal(result.coveredCheck, 'no-add-on');
  assert.equal(result.lowMemoryPause, false);
  assert.equal(result.dataFolder, undefined);
  // The caller zips the result with its pid list, so the length must match.
  assert.deepEqual(result.footprints, [null, null]);
});

test('claude-swift stub reports VM support and no native feature groups', (t) => {
  const { tempRoot, stubDir } = createPackedApp(t, ['@ant', 'claude-swift', 'js']);

  const script = `
    const addon = require(${JSON.stringify(path.join(stubDir, 'index.js'))});
    addon.vm.isVirtualizationSupported().then((support) => {
      console.log(JSON.stringify({
        support,
        pressureSubscribed: addon.memoryPressure.subscribe(() => {}),
        networkSubscribed: addon.networkPath.subscribe(() => {}),
        harbor: addon.nativeGroup('harbor') === undefined,
        sableOtter: addon.nativeGroup('sableOtter') === undefined,
      }));
      process.exit(0);
    });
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

test('claude-native stub answers the asar 19.x window, page and input calls', (t) => {
  const { tempRoot, stubDir } = createPackedApp(t, ['@ant', 'claude-native']);

  // Each row is [member, arguments, expected]. An expected value of undefined
  // means the caller ignores the result, so the stub must return nothing.
  const table = [
    ['allowMacPagePrint', ['Druckauftrag', true], undefined],
    ['sendMacPagePrintEvent', [{ type: 'beforePrint' }], []],
    ['canRestoreWindowUnseen', [42], false],
    ['getWindowSpaceId', [42], null],
    ['restoreWindowToSpace', [42, 7], false],
    ['restoreWindowToFullScreen', [42], false],
    ['isOtherAppFullscreen', [], null],
    ['keepWindowShown', [42], false],
    ['windowUncoveredShare', [42], null],
    ['freeMacWindowBuffers', [42], undefined],
    ['getFrontmostAppInfo', [], null],
    ['currentInputAgeMs', [], null],
    ['hotKeyWasPostedByThisProcess', [], false],
    ['setMacTextLookupMode', ['lookup'], false],
    ['takeMacTextLookupTimes', [], undefined],
    ['guardMacPointerLocation', [], undefined],
    ['secondsSinceMacPointerDrop', [], null],
    ['cuSetSystemPointerHidden', [true], false],
    ['addMacHelpSearch', [], undefined],
    ['readMacClipboardCounts', [], null],
    ['readyMacFilePanel', [], false],
    ['macFilePanelBegan', [1700000000000], undefined],
    ['macFolderAnswers', [sampleDir], undefined],
    ['noteFolder', [sampleDir], undefined],
    ['answerFolderUpload', ['upload-1', 'allow'], undefined],
  ];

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
    const table = ${JSON.stringify(table)};
    const results = table.map(([name, args]) => {
      const value = native[name](...args);
      return { name, type: typeof native[name], isUndefined: value === undefined, value: value ?? null };
    });
    const first = native.awakeMilliseconds();
    const second = native.awakeMilliseconds();
    console.log(JSON.stringify({ results, awake: [typeof native.awakeMilliseconds, first, second] }));
  `;

  const child = runScript(tempRoot, script);
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout.trim().split('\n').pop());

  assert.equal(result.results.length, table.length);
  table.forEach(([name, , expected], index) => {
    const actual = result.results[index];
    assert.equal(actual.name, name);
    assert.equal(actual.type, 'function', `${name} must be a function`);
    if (expected === undefined) {
      assert.equal(actual.isUndefined, true, `${name} must return undefined`);
      return;
    }
    assert.equal(actual.isUndefined, false, `${name} must not return undefined`);
    assert.deepEqual(actual.value, expected, name);
  });

  // awakeMilliseconds reads a monotonic clock: a finite, non-negative number
  // that never goes backwards between two calls.
  const [awakeType, first, second] = result.awake;
  assert.equal(awakeType, 'function');
  assert.equal(Number.isFinite(first), true);
  assert.equal(first >= 0, true);
  assert.equal(second >= first, true);
});

test('claude-native stub answers the asar 19.x system, process and file calls', (t) => {
  const { tempRoot, stubDir } = createPackedApp(t, ['@ant', 'claude-native']);
  // A fresh directory nothing runs from and nothing is mounted beneath.
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-asar19-empty-'));
  t.after(() => {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  });

  // Each row is [member, arguments, expected]. The values are the ones the
  // bundle's callers treat as "unavailable"; undefined means the caller must
  // get nothing back (readMacPlatformUuid: no device id is handed out).
  const table = [
    ['readMacLauncher', [], null],
    ['readMacPlatformUuid', [], undefined],
    ['readThreadWaits', [[101, 202]], []],
    ['parsePlistValue', [[0x62, 0x70], 'managedSourcesBehavior', false], null],
    ['lockFile', [path.join(sampleDir, 'config.json')], 'unavailable'],
    // The caller only acts on 'ended'; anything else leaves the child alone.
    ['endChildIfSuspended', [4242, 1000], 'skipped'],
  ];

  const script = `
    const Module = require('module');
    const originalLoad = Module._load;
    Module._load = function (request, ...rest) {
      if (request === 'electron') {
        return { ipcMain: { handle() {}, removeHandler() {} } };
      }
      return originalLoad.call(this, request, ...rest);
    };
    const path = require('path');
    const native = require(${JSON.stringify(path.join(stubDir, 'index.js'))});
    const table = ${JSON.stringify(table)};
    const emptyDir = ${JSON.stringify(emptyDir)};
    const results = table.map(([name, args]) => {
      const value = native[name](...args);
      return { name, type: typeof native[name], isUndefined: value === undefined, value: value ?? null };
    });
    (async () => {
      const signatureCalls = [
        native.verifyCodeSignature(process.execPath),
        native.verifyCodeSignature(
          path.join(emptyDir, 'claude.app'), 'identifier "com.anthropic.claude-code"', 120000, false,
        ),
      ];
      console.log(JSON.stringify({
        results,
        runsFromExecDir: await native.anyProcessRunsFrom(
          path.dirname(process.execPath), path.basename(process.execPath),
        ),
        runsFromEmptyDir: await native.anyProcessRunsFrom(emptyDir, 'claude'),
        rootMounts: native.mountsInMacFolder('/'),
        emptyDirMounts: native.mountsInMacFolder(emptyDir),
        missingDirMounts: native.mountsInMacFolder(path.join(emptyDir, 'missing')),
        signatureIsPromise: signatureCalls.map(
          (call) => typeof call.then === 'function' && typeof call.catch === 'function',
        ),
        signatures: await Promise.all(signatureCalls),
        exportedNames: Object.keys(native),
      }));
    })();
  `;

  const child = runScript(tempRoot, script);
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout.trim().split('\n').pop());

  table.forEach(([name, , expected], index) => {
    const actual = result.results[index];
    assert.equal(actual.name, name);
    assert.equal(actual.type, 'function', `${name} must be a function`);
    if (expected === undefined) {
      assert.equal(actual.isUndefined, true, `${name} must return undefined`);
      return;
    }
    assert.equal(actual.isUndefined, false, `${name} must not return undefined`);
    assert.deepEqual(actual.value, expected, name);
  });

  // This very child process runs from node's directory, so a real /proc scan
  // must find it; nothing runs from a directory created a moment ago.
  assert.equal(result.runsFromExecDir, true);
  assert.equal(result.runsFromEmptyDir, false);

  // The root file system is always a mount point. A fresh directory has
  // nothing mounted beneath it, and a missing one cannot have either; the
  // caller throws on null, so the answer is an empty list, never null.
  assert.equal(result.rootMounts.includes('/'), true);
  assert.deepEqual(result.emptyDirMounts, []);
  assert.deepEqual(result.missingDirMounts, []);

  // Callers chain .catch() on the call itself, so it must return a promise.
  // Linux cannot check an Apple code signature, so the answer is the
  // bundle's own "unavailable" form: no verdict, and never ok: true.
  assert.deepEqual(result.signatureIsPromise, [true, true]);
  assert.deepEqual(result.signatures, [
    { ok: false, error: 'unavailable' },
    { ok: false, error: 'unavailable' },
  ]);

  // absent.json lists members the bundle feature-detects. Exporting any of
  // them would switch a macOS- or Windows-only code path on.
  // Later families add their own names; each family test pins those.
  const absentFile = path.join(repoRoot, 'stubs', '@ant', 'claude-native', 'absent.json');
  const absent = JSON.parse(fs.readFileSync(absentFile, 'utf8'));
  for (const name of [
    'applyVmImageDelta', 'blockMacSigchld', 'cuSavePanelProbe', 'cuSaveSheetFolderAndParents', 'cuWindowsDirectory',
    'enumRegistryValues', 'getCurrentPackageFamilyName', 'isCurrentPackageBeingServiced', 'isWindowsTokenElevated',
    'locationOf', 'oneProcessCanCrowdOpenFiles', 'queryWindowsServiceState', 'readMacPurgeableSpace',
    'readMemoryPressureLevel', 'setNormalIoPriority', 'skipFileCache', 'toastSetting', 'tryLockFile',
  ]) {
    assert.equal(name in absent, true, `${name} listed in absent.json`);
  }
  for (const [name, reason] of Object.entries(absent)) {
    assert.equal(typeof reason, 'string', `${name} needs a reason`);
    assert.equal(reason.length > 0, true, `${name} needs a reason`);
    assert.equal(result.exportedNames.includes(name), false, `${name} must not be exported`);
  }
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

test('claude-native stub leaves the asar 19.x computer-use calls absent', (t) => {
  // Every computer-use call the bundle makes is either in the Win32 or Linux
  // executor (never taken: the port reports darwin), feature-detected by the
  // darwin executor, or an input call reached only through szc(), which
  // refuses to send input unless pointerIsOverOwnFileDialog exists. Keeping
  // them absent keeps that input path closed instead of faking a dialog check.
  const absentNames = [
    'cuAppQuietLaunchBegin', 'cuAppQuietLaunchEnd', 'cuAppUnderPoint', 'cuAppWindowHandles', 'cuBringWindowForward',
    'cuCaptureJpeg', 'cuControlAtPoint', 'cuDisplayForPid', 'cuEscapePressed', 'cuExcludedWindowRects',
    'cuFocusedControl', 'cuForegroundAnswers', 'cuGetAppIcon', 'cuGetOwnBundleId', 'cuGlobalHotkeyTaken',
    'cuHideApps', 'cuIsRemoteSession', 'cuKeyFocusApp', 'cuKeySequenceFor', 'cuKeyWindowBelow', 'cuLaunchApp',
    'cuListDisplays', 'cuListInstalledApps', 'cuListRunningApps', 'cuMaskedWindowRects', 'cuMousePressIsUnderWay',
    'cuNameWithholdsContent', 'cuSavePanelProbeAtPoint', 'cuSavePanelProbeOffMainThread', 'cuSavePanelProbeWindow',
    'cuUnhideApps', 'cuUnhideAppsAsync', 'cuUnhideWindows', 'cuWaitForWindowUnderCursor', 'cuWin32FileDialogs',
    'pointerIsOverOwnFileDialog', 'key', 'keys', 'mouseButton', 'mouseLocation', 'moveMouse', 'typeText',
    'typeTextKeyByKey', 'typeTextPaced', 'validateKeys', 'encodeFrameJpeg', 'underUnpinnedWindow', 'windowsOfApps',
    'macModalIsUp',
  ];

  assertNativeFamily(callNativeFamily(t, []), [], absentNames);
});

test('claude-native stub answers the asar 19.x process, job and tree calls', (t) => {
  // Image read-ahead answers "nothing read" (null) where the caller reads
  // `?.outcome`, and rejects where it reads `.outcome` inside try/catch. The
  // stall watch must throw: the caller then turns the watch off instead of
  // believing a beat was recorded.
  const table = [
    ['processImagePagesInUse', [4242], { resolves: null }],
    ['readProcessImageAhead', [4242, 1048576, [0, 4096]], { resolves: null }],
    ['readOwnImageAhead', [[0, 4096]], { rejects: 'ENOSYS' }],
    ['stallWatchBeat', [5000], { throws: 'ENOSYS' }],
  ];
  // Feature-detected (typeof / presence) or reached only with a Windows job
  // handle; startOffNetwork sits behind a constant-false offNetwork flag.
  const absentNames = [
    'createProcessJob', 'endProcessJob', 'endProcessJobLeftovers', 'isProcessInAppJob', 'getProcessLineage',
    'listProcessGroups', 'listTcpListeners', 'readConsoleClients', 'readOwnMemoryComposition',
    'readProcessCreationTime', 'readProcessTree', 'readTerminalForeground', 'readVirtualMachineHosts',
    'virtualMachineCrowdsOpenFiles', 'startOffNetwork',
  ];

  assertNativeFamily(callNativeFamily(t, table), table, absentNames);
});

test('claude-native stub answers the asar 19.x file calls', (t) => {
  // APFS clone/share, iCloud materialisation and the fd-relative tree removal
  // have no Linux equivalent here. Their callers catch failures, so they
  // reject with ENOSYS rather than claim the work was done. Content versions
  // resolve null: the caller then records no version, and never excuses a
  // changed file as unchanged.
  const table = [
    ['removeTreeAt', [3, 'leftover'], { rejects: 'ENOSYS' }],
    ['heldBlocksAt', [[3, 4], 2000000], { rejects: 'ENOSYS' }],
    ['shareBlocksAt', [3, { siblingFds: [], poolFd: 4, stagingFd: 5, sinceMs: 0, untilMs: 1 }], { rejects: 'ENOSYS' }],
    ['materializeDatalessFile', ['/.vol/16777220/1234'], { rejects: 'ENOSYS' }],
    ['contentVersionAt', [path.join(sampleDir, 'report.txt')], { resolves: null }],
    ['contentVersionOf', [path.join(sampleDir, 'report.txt')], { resolves: null }],
  ];
  // Feature-detected by the caller, or reached only after such a member.
  const absentNames = [
    'cloneAt', 'swapAt', 'treeFill', 'watchTreeNames', 'stopTreeNames', 'watchMacFolder', 'stopWatchingMacFolder',
  ];

  assertNativeFamily(callNativeFamily(t, table), table, absentNames);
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

test('claude-native stub leaves the asar 19.x Windows-only calls absent', (t) => {
  // MSIX updates, toasts, registry, Hyper-V and Windows paths are reached only
  // on win32 or behind build constants that are false here. Exporting them
  // would invite a Windows code path into the Linux port.
  const absentNames = [
    'addPackageForUpdate', 'appToastForget', 'appToastShow', 'enableWindowsOptionalFeature', 'enumRegistrySubkeys',
    'getHcsStatus', 'getWindowsElevationType', 'queryWindowsEventLog', 'readUserPathValueRaw',
    'writeUserPathValueRaw', 'registryKeyReadError', 'shortPathName',
  ];

  assertNativeFamily(callNativeFamily(t, []), [], absentNames);
});

test('claude-native stub answers the asar 19.x page picker and misc calls', (t) => {
  const table = [
    // The picker hook only reacts to the webContents events this call makes
    // emit; it ignores the return value, and nothing is allowed on Linux.
    ['sendMacPagePickerEvents', [], { returns: undefined }],
    ['allowMacPagePicker', [], { returns: undefined }],
    // Compared with `===!0` inside try/catch; false: not known to lack SSE4.2.
    ['cpuLacksSse42', [], { returns: false }],
    // The caller logs "filled" and shortens the first-frame hold only when
    // the call returns, so it must throw: nothing was painted.
    ['fillWindow', [[0, 0, 0, 0, 0, 0, 0, 0], 0x262624], { throws: 'ENOSYS' }],
  ];
  // Feature-detected (typeof / presence) by their callers, or reached only
  // after such a member (notifySubscribe follows notifyServerInfo).
  const absentNames = [
    'getAppInfoForFileAsync', 'getProtocolHandlersAsync', 'notifyServerInfo', 'notifySubscribe', 'wakeTimerSupported',
  ];

  assertNativeFamily(callNativeFamily(t, table), table, absentNames);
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
