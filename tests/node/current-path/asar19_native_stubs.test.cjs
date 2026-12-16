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
