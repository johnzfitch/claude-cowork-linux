const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');

function loadFrameFixHelpers(overrides) {
  const wrapperPath = path.join(__dirname, '..', '..', '..', 'stubs', 'frame-fix', 'frame-fix-wrapper.js');
  const source = fs.readFileSync(wrapperPath, 'utf8');
  const helperStart = source.indexOf('function wrapAliasedFileSystemHandler');
  const ipcTapEnd = source.indexOf('// ============================================================\n// IPC TAP');
  const criticalEnd = source.indexOf('// ============================================================\n// CRITICAL: Patch ipcMain IMMEDIATELY before any asar code runs');
  const helperEnd = ipcTapEnd !== -1 ? ipcTapEnd : criticalEnd;
  if (helperStart === -1 || helperEnd === -1 || helperEnd <= helperStart) {
    throw new Error('Failed to locate frame-fix helper block in ' + wrapperPath);
  }

  const helperSource = source.slice(helperStart, helperEnd);
  const context = {
    REAL_PLATFORM: 'linux',
    console: {
      log: () => {},
      error: () => {},
    },
    global: {},
    DEFAULT_FILESYSTEM_PATH_ALIASES: overrides && overrides.DEFAULT_FILESYSTEM_PATH_ALIASES
      ? overrides.DEFAULT_FILESYSTEM_PATH_ALIASES
      : [],
    isFileSystemPathRewriteChannel: overrides && overrides.isFileSystemPathRewriteChannel
      ? overrides.isFileSystemPathRewriteChannel
      : (() => false),
    rewriteAliasedFilePath: overrides && overrides.rewriteAliasedFilePath
      ? overrides.rewriteAliasedFilePath
      : ((value) => value),
    require: overrides && typeof overrides.require === 'function'
      ? overrides.require
      : (() => {
        throw new Error('Unexpected require');
      }),
  };

  vm.createContext(context);
  vm.runInContext(helperSource, context, { filename: path.basename(wrapperPath) });
  return context;
}

test('installLinuxMenuInterceptors tolerates missing app.setApplicationMenu and hides menus instead of throwing', () => {
  const app = new EventEmitter();
  const fakeWindow = {
    hiddenStates: [],
    setMenuBarVisibility(value) {
      this.hiddenStates.push(value);
    },
  };
  const electronModule = {
    app,
    BrowserWindow: {
      getAllWindows() {
        return [fakeWindow];
      },
    },
    Menu: {
      calls: [],
      setApplicationMenu(menu) {
        this.calls.push(menu);
      },
      setDefaultApplicationMenu() {
        if (typeof app.setApplicationMenu !== 'function') {
          throw new TypeError('app.setApplicationMenu is not a function');
        }
        return app.setApplicationMenu(null);
      },
    },
  };

  const helpers = loadFrameFixHelpers({
    require(request) {
      if (request === 'electron') {
        return electronModule;
      }
      throw new Error('Unexpected require: ' + request);
    },
  });

  helpers.installLinuxMenuInterceptors(electronModule);

  assert.equal(typeof app.setApplicationMenu, 'function');
  assert.doesNotThrow(() => {
    electronModule.Menu.setDefaultApplicationMenu();
  });
  assert.deepEqual(electronModule.Menu.calls, []);
  assert.deepEqual(fakeWindow.hiddenStates, [false]);
});

test('installLinuxMenuInterceptors accepts function-valued electron.Menu with static methods', () => {
  const app = new EventEmitter();
  const fakeWindow = {
    hiddenStates: [],
    setMenuBarVisibility(value) {
      this.hiddenStates.push(value);
    },
  };
  function Menu() {}
  Menu.calls = [];
  Menu.setApplicationMenu = function(menu) {
    Menu.calls.push(menu);
  };
  Menu.setDefaultApplicationMenu = function() {
    if (typeof app.setApplicationMenu !== 'function') {
      throw new TypeError('app.setApplicationMenu is not a function');
    }
    return app.setApplicationMenu(null);
  };

  const electronModule = {
    app,
    BrowserWindow: {
      getAllWindows() {
        return [fakeWindow];
      },
    },
    Menu,
  };

  const helpers = loadFrameFixHelpers();
  helpers.installLinuxMenuInterceptors(electronModule);

  assert.equal(typeof app.setApplicationMenu, 'function');
  assert.doesNotThrow(() => {
    electronModule.Menu.setDefaultApplicationMenu();
  });
  assert.deepEqual(Menu.calls, []);
  assert.deepEqual(fakeWindow.hiddenStates, [false]);
});

test('installLinuxMenuInterceptors retries after an early electron shape without Menu', () => {
  const helpers = loadFrameFixHelpers();
  const earlyElectronModule = { app: new EventEmitter() };
  helpers.installLinuxMenuInterceptors(earlyElectronModule);

  assert.equal(helpers.global.__coworkLinuxMenuInterceptorsInstalled, undefined);

  const app = new EventEmitter();
  const fakeWindow = {
    hiddenStates: [],
    setMenuBarVisibility(value) {
      this.hiddenStates.push(value);
    },
  };
  const lateElectronModule = {
    app,
    BrowserWindow: {
      getAllWindows() {
        return [fakeWindow];
      },
    },
    Menu: {
      calls: [],
      setApplicationMenu(menu) {
        this.calls.push(menu);
      },
      setDefaultApplicationMenu() {
        return this.setApplicationMenu(null);
      },
    },
  };

  helpers.installLinuxMenuInterceptors(lateElectronModule);

  assert.equal(helpers.global.__coworkLinuxMenuInterceptorsInstalled, true);
  assert.doesNotThrow(() => {
    lateElectronModule.Menu.setDefaultApplicationMenu();
  });
  assert.deepEqual(lateElectronModule.Menu.calls, []);
  assert.deepEqual(fakeWindow.hiddenStates, [false]);
});

test('describeLinuxMenuApiShape reports uncovered menu API surface', () => {
  const helpers = loadFrameFixHelpers();
  const app = new EventEmitter();
  const electronModule = {
    app,
    Menu: {
      setApplicationMenu() {},
    },
  };

  const shape = helpers.describeLinuxMenuApiShape(electronModule);

  assert.equal(shape.hasMenuObject, true);
  assert.equal(shape.hasMenuSetApplicationMenu, true);
  assert.equal(shape.hasMenuSetDefaultApplicationMenu, false);
  assert.equal(shape.hasAppObject, true);
  assert.equal(shape.hasAppSetApplicationMenu, false);
  assert.deepEqual(Array.from(shape.missing), [
    'Menu.setDefaultApplicationMenu',
    'app.setApplicationMenu',
  ]);
});

test('describeLinuxMenuApiShape treats function-valued Menu as present', () => {
  const helpers = loadFrameFixHelpers();
  function Menu() {}
  Menu.setApplicationMenu = function() {};

  const shape = helpers.describeLinuxMenuApiShape({
    app: new EventEmitter(),
    Menu,
  });

  assert.equal(shape.hasMenuObject, true);
  assert.equal(shape.hasMenuSetApplicationMenu, true);
  assert.equal(shape.hasMenuSetDefaultApplicationMenu, false);
  assert.deepEqual(Array.from(shape.missing), [
    'Menu.setDefaultApplicationMenu',
    'app.setApplicationMenu',
  ]);
});

test('installLinuxMenuInterceptors stores menu in global.__coworkApplicationMenu', () => {
  const app = new EventEmitter();
  const fakeWindow = {
    setMenuBarVisibility() {},
  };
  const electronModule = {
    app,
    BrowserWindow: {
      getAllWindows() { return [fakeWindow]; },
    },
    Menu: {
      setApplicationMenu() {},
    },
  };

  const helpers = loadFrameFixHelpers();
  helpers.installLinuxMenuInterceptors(electronModule);

  const fakeMenu = { label: 'File', popup() {} };
  electronModule.Menu.setApplicationMenu(fakeMenu);
  assert.equal(helpers.global.__coworkApplicationMenu, fakeMenu);
});

test('LIVE_EVENT_IGNORED_TYPES includes progress and last-prompt alongside queue-operation', () => {
  // Validate the canonical set in session_normalization.js (single source of truth).
  const { LIVE_EVENT_IGNORED_TYPES } = require('../../../stubs/cowork/session_normalization.js');
  const expectedTypes = ['queue-operation', 'progress', 'last-prompt', 'rate_limit_event'];
  for (const type of expectedTypes) {
    assert.ok(LIVE_EVENT_IGNORED_TYPES.has(type), `missing type: ${type}`);
  }
  assert.strictEqual(LIVE_EVENT_IGNORED_TYPES.size, expectedTypes.length, 'unexpected extra types in set');
});

test('isIgnoredLiveEventType only filters onEvent channels', () => {
  // Validate the channel guard in the consolidated isIgnoredLiveEventType.
  const { isIgnoredLiveEventType } = require('../../../stubs/cowork/session_normalization.js');
  // Should filter onEvent channels with a matching payload type
  assert.strictEqual(
    isIgnoredLiveEventType('$eipc_message$_uuid_$_ns_$_LocalAgentModeSessions_$_onEvent', { type: 'progress' }),
    'progress',
  );
  assert.strictEqual(
    isIgnoredLiveEventType('$eipc_message$_uuid_$_ns_$_LocalSessions_$_onEvent', { type: 'rate_limit_event' }),
    'rate_limit_event',
  );
  // Should NOT filter non-onEvent channels
  assert.strictEqual(
    isIgnoredLiveEventType('$eipc_message$_uuid_$_ns_$_LocalAgentModeSessions_$_getSession', { type: 'progress' }),
    null,
  );
  // Should NOT filter non-ignored types
  assert.strictEqual(
    isIgnoredLiveEventType('$eipc_message$_uuid_$_ns_$_LocalAgentModeSessions_$_onEvent', { type: 'assistant' }),
    null,
  );
});

test('registerElectronAppListener degrades safely when electron app is unavailable', () => {
  const helpers = loadFrameFixHelpers({
    require(request) {
      if (request === 'electron') {
        return {};
      }
      throw new Error('Unexpected require: ' + request);
    },
  });

  const result = helpers.registerElectronAppListener(null, 'window-all-closed', () => {}, 'window-all-closed');
  assert.equal(result, false);
});

test('wrapAliasedFileSystemHandler rewrites stale historical file paths on the early invokeHandlers path', async () => {
  const seenPaths = [];
  const helpers = loadFrameFixHelpers({
    DEFAULT_FILESYSTEM_PATH_ALIASES: [
      {
        from: '/home/zack/dev/claude-cowork-linux/backend',
        to: '/home/zack/dev/claude-linux/backend',
      },
    ],
    isFileSystemPathRewriteChannel(channel) {
      return channel.endsWith('filesystem_$_readlocalfile');
    },
    rewriteAliasedFilePath(inputPath) {
      if (inputPath === '/home/zack/dev/claude-cowork-linux/backend/src/types.ts') {
        return '/home/zack/dev/claude-linux/backend/src/types.ts';
      }
      return inputPath;
    },
  });

  const wrapped = helpers.wrapAliasedFileSystemHandler(
    '$eipc_message$_x_$_claude.web_$_filesystem_$_readlocalfile',
    async (targetPath) => {
      seenPaths.push(targetPath);
      return { ok: true };
    },
  );

  const result = await wrapped('/home/zack/dev/claude-cowork-linux/backend/src/types.ts');
  assert.deepEqual(seenPaths, ['/home/zack/dev/claude-linux/backend/src/types.ts']);
  assert.deepEqual(result, { ok: true });
});

test('wrapAliasedFileSystemHandler defers to the asar adapter once it is available', async () => {
  const seenPaths = [];
  const helpers = loadFrameFixHelpers({
    isFileSystemPathRewriteChannel(channel) {
      return channel.endsWith('filesystem_$_readlocalfile');
    },
  });

  const wrapped = helpers.wrapAliasedFileSystemHandler(
    '$eipc_message$_x_$_claude.web_$_filesystem_$_readlocalfile',
    async (targetPath) => {
      seenPaths.push(targetPath);
      return { ok: true };
    },
    () => ({
      wrapHandler(channel, handler) {
        return async (...args) => handler('/registry/recovered.txt', ...args.slice(1));
      },
    }),
  );

  const result = await wrapped('/historical/file.txt');
  assert.deepEqual(seenPaths, ['/registry/recovered.txt']);
  assert.deepEqual(result, { ok: true });
});

test('wrapAliasedFileSystemHandler fallback rewrites real extracted-app readLocalFile(sessionId, path) shapes', async () => {
  const seenCalls = [];
  const helpers = loadFrameFixHelpers({
    DEFAULT_FILESYSTEM_PATH_ALIASES: [
      {
        from: '/historical/root',
        to: '/resolved/root',
      },
    ],
    isFileSystemPathRewriteChannel(channel) {
      return channel.endsWith('filesystem_$_readlocalfile');
    },
    rewriteAliasedFilePath(inputPath) {
      if (inputPath === '/historical/root/file.txt') {
        return '/resolved/root/file.txt';
      }
      return inputPath;
    },
  });

  const wrapped = helpers.wrapAliasedFileSystemHandler(
    '$eipc_message$_x_$_claude.web_$_filesystem_$_readlocalfile',
    async (event, sessionId, targetPath) => {
      seenCalls.push({ event, sessionId, targetPath });
      return { ok: true };
    },
  );

  const event = { sender: { id: 55 } };
  const result = await wrapped(event, 'local_demo', '/historical/root/file.txt');
  assert.deepEqual(seenCalls, [{
    event,
    sessionId: 'local_demo',
    targetPath: '/resolved/root/file.txt',
  }]);
  assert.deepEqual(result, { ok: true });
});

test('wrapAliasedFileSystemHandler preserves structured relink-required errors from the delegated adapter boundary', async () => {
  const helpers = loadFrameFixHelpers({
    isFileSystemPathRewriteChannel(channel) {
      return channel.endsWith('filesystem_$_readlocalfile');
    },
  });

  const wrapped = helpers.wrapAliasedFileSystemHandler(
    '$eipc_message$_x_$_claude.web_$_filesystem_$_readlocalfile',
    async () => ({ ok: true }),
    () => ({
      wrapHandler() {
        return async () => {
          const error = new Error('Missing tracked FileSystem path requires relink: /workspace/missing.txt');
          error.code = 'COWORK_FILE_RELINK_REQUIRED';
          error.fileId = 'file_missing';
          error.fileResolution = 'missing';
          error.localSessionId = 'local_demo';
          error.requestedPath = '/workspace/missing.txt';
          error.resolvedPath = '/workspace/missing.txt';
          error.relinkRequired = true;
          error.candidates = [];
          error.ambiguity = null;
          throw error;
        };
      },
    }),
  );

  await assert.rejects(
    async () => {
      await wrapped({ sender: { id: 56 } }, 'local_demo', '/workspace/missing.txt');
    },
    (error) => {
      assert.equal(error.code, 'COWORK_FILE_RELINK_REQUIRED');
      assert.equal(error.fileId, 'file_missing');
      assert.equal(error.fileResolution, 'missing');
      assert.equal(error.localSessionId, 'local_demo');
      assert.equal(error.requestedPath, '/workspace/missing.txt');
      assert.equal(error.resolvedPath, '/workspace/missing.txt');
      assert.equal(error.relinkRequired, true);
      return true;
    }
  );
});

// ── CoworkSpaces live-event broadcast ────────────────────────────────────────
// Space payloads carry space names and registered folder paths. The broadcast
// must reach app UI renderers only — <webview> contents host embedded, non-app
// content and must never receive them.
function loadSpaceEventEmitter(electronStub) {
  const wrapperPath = path.join(__dirname, '..', '..', '..', 'stubs', 'frame-fix', 'frame-fix-wrapper.js');
  const source = fs.readFileSync(wrapperPath, 'utf8');
  const start = source.indexOf('const _coworkEipcUuids');
  const end = source.indexOf('// Expose so ipc_overrides.js reuses the same transport');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('Failed to locate CoworkSpaces live-event block in ' + wrapperPath);
  }
  const context = {
    require: (id) => {
      if (id === 'electron') return electronStub;
      throw new Error('Unexpected require: ' + id);
    },
    module: { exports: {} },
  };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context);
  return context;
}

function fakeContents(type, sent, opts) {
  return {
    getType: () => type,
    isDestroyed: () => Boolean(opts && opts.destroyed),
    send: (channel, payload) => sent.push({ type, channel, payload }),
  };
}

test('space events go to app renderers only, never to webviews', () => {
  const sent = [];
  const all = [
    fakeContents('window', sent),
    fakeContents('webview', sent),
    fakeContents('browserView', sent),
    fakeContents('remote', sent),
    fakeContents('window', sent, { destroyed: true }),
  ];
  const ctx = loadSpaceEventEmitter({ webContents: { getAllWebContents: () => all } });

  ctx.emitCoworkSpaceEvent({ type: 'created', space: { id: 's1', name: 'Alpha' } });

  assert.deepEqual(sent.map(s => s.type), ['window', 'browserView'],
    'only live window/browserView contents may receive space events');
  for (const s of sent) {
    assert.ok(s.channel.endsWith('_$_claude.web_$_CoworkSpaces_$_onSpaceEvent'), 'onSpaceEvent channel');
    assert.equal(s.payload.space.name, 'Alpha');
  }
});

test('contents with no determinable type are skipped (fail-closed)', () => {
  const sent = [];
  const all = [
    { isDestroyed: () => false, send: (c, p) => sent.push({ c, p }) },            // no getType
    { getType: () => { throw new Error('gone'); }, isDestroyed: () => false, send: (c, p) => sent.push({ c, p }) },
  ];
  const ctx = loadSpaceEventEmitter({ webContents: { getAllWebContents: () => all } });
  ctx.emitCoworkSpaceEvent({ type: 'updated', space: { id: 's1' } });
  assert.equal(sent.length, 0);
});

test('a new CoworkSpaces eIPC uuid is picked up; non-Cowork channels are ignored', () => {
  const sent = [];
  const all = [fakeContents('window', sent)];
  const ctx = loadSpaceEventEmitter({ webContents: { getAllWebContents: () => all } });

  ctx.noteCoworkEipcUuid('$eipc_message$_960045f6-0000-0000-0000-000000000000_$_claude.web_$_CoworkSpaces_$_getAllSpaces',
    '960045f6-0000-0000-0000-000000000000');
  ctx.noteCoworkEipcUuid('$eipc_message$_deadbeef-0000-0000-0000-000000000000_$_claude.web_$_SomethingElse_$_x',
    'deadbeef-0000-0000-0000-000000000000');

  ctx.emitCoworkSpaceEvent({ type: 'deleted', space: { id: 's1' } });

  const uuids = sent.map(s => s.channel.split('_$_')[0].replace('$eipc_message$_', ''));
  assert.ok(uuids.includes('960045f6-0000-0000-0000-000000000000'), 'observed CoworkSpaces uuid is used');
  assert.ok(!uuids.includes('deadbeef-0000-0000-0000-000000000000'), 'non-CoworkSpaces uuid is not added');
});

test('a non-object payload is never broadcast', () => {
  const sent = [];
  const all = [fakeContents('window', sent)];
  const ctx = loadSpaceEventEmitter({ webContents: { getAllWebContents: () => all } });
  for (const bad of [null, undefined, 'x', 42]) ctx.emitCoworkSpaceEvent(bad);
  assert.equal(sent.length, 0);
});

// The port spoofs process.platform === "darwin", so the asar reaches callsites
// gated on macOS. app.hide/show/isHidden are all @platform darwin in Electron's
// own typings and simply absent on Linux, so such a call throws. Observed
// 2026-09-05 after a restart: "TypeError: o.app.isHidden is not a function",
// caught by Sentry from a BrowserWindow handler. Same class as the
// NSUserActivity stubs above (#104, #106).
test('the wrapper stubs the macOS-only app visibility methods Linux Electron lacks', () => {
  const wrapperPath = path.join(__dirname, '../../../stubs/frame-fix/frame-fix-wrapper.js');
  const src = fs.readFileSync(wrapperPath, 'utf8');
  const start = src.indexOf("const { systemPreferences, app: _earlyApp } = require('electron');");
  const end = src.indexOf('// Inject frame fix and Cowork support before main app loads');
  assert.ok(start !== -1 && end > start, 'early stub block not found — did the wrapper header move?');

  // A Linux Electron app object: none of the darwin-only methods exist.
  const app = {};
  const systemPreferences = {};
  const ctx = {
    require: (id) => (id === 'electron' ? { systemPreferences, app } : require(id)),
    process,
    console,
  };
  vm.runInNewContext(src.slice(start, end), ctx);

  assert.equal(typeof app.isHidden, 'function', 'isHidden must exist');
  assert.equal(app.isHidden(), false, 'nothing is hidden app-wide on Linux');
  assert.equal(typeof app.hide, 'function', 'hide must exist');
  assert.equal(typeof app.show, 'function', 'show must exist');
  assert.equal(app.hide(), undefined);
  assert.equal(app.show(), undefined);
});

// #191/#195: darwin-only systemPreferences methods are absent on Linux
// Electron, and the platform spoof routes the bundle into them -- at module
// load, registerDefaults() killed launch. The rest of that surface is stubbed
// in one pass, and every capability or trust question gets the refusing answer.
test('the wrapper stubs the darwin-only systemPreferences surface with refusing answers', async () => {
  const wrapperPath = path.join(__dirname, '../../../stubs/frame-fix/frame-fix-wrapper.js');
  const src = fs.readFileSync(wrapperPath, 'utf8');
  const start = src.indexOf("const { systemPreferences, app: _earlyApp } = require('electron');");
  const end = src.indexOf('// Inject frame fix and Cowork support before main app loads');
  assert.ok(start !== -1 && end > start, 'early stub block not found');

  const run = (systemPreferences, extra = {}) => {
    const ctx = {
      require: (id) => (id === 'electron' ? { systemPreferences, app: {}, ...extra } : require(id)),
      process, console, Promise,
    };
    vm.runInNewContext(src.slice(start, end), ctx);
    return systemPreferences;
  };

  const sp = run({});
  for (const name of ['registerDefaults', 'setUserDefault', 'getUserDefault', 'removeUserDefault',
    'postNotification', 'postLocalNotification', 'postWorkspaceNotification',
    'subscribeNotification', 'subscribeLocalNotification', 'subscribeWorkspaceNotification',
    'unsubscribeNotification', 'unsubscribeLocalNotification', 'unsubscribeWorkspaceNotification',
    'canPromptTouchID', 'promptTouchID', 'isTrustedAccessibilityClient',
    'getMediaAccessStatus', 'askForMediaAccess', 'isSwipeTrackingFromScrollEventsEnabled',
    'getEffectiveAppearance']) {
    assert.equal(typeof sp[name], 'function', name + ' must be stubbed');
  }
  assert.doesNotThrow(() => sp.registerDefaults({ NSMenuEnableActionImages: false }));
  assert.equal(sp.canPromptTouchID(), false);
  await assert.rejects(() => sp.promptTouchID('x'));
  assert.equal(sp.isTrustedAccessibilityClient(true), false);
  assert.equal(sp.getMediaAccessStatus('microphone'), 'denied');
  assert.equal(await sp.askForMediaAccess('camera'), false);
  const a = sp.subscribeNotification('e', () => {});
  const b = sp.subscribeWorkspaceNotification('e', () => {});
  assert.ok(a > 0 && b > 0 && a !== b, 'subscription ids are distinct and truthy');
  assert.equal(sp.getEffectiveAppearance(), 'unknown');
  assert.equal(run({}, { nativeTheme: { shouldUseDarkColors: true } }).getEffectiveAppearance(), 'dark');

  // A method Electron does provide is never replaced.
  const real = () => 'real';
  assert.equal(run({ getMediaAccessStatus: real }).getMediaAccessStatus, real);
});

// setActivationPolicy is also @platform darwin and absent on Linux Electron; a
// hidden background launch and, on 19.x, an --artifact-app-launch start reach
// it unguarded. Same early block as hide/show/isHidden above.
test('the wrapper stubs app.setActivationPolicy without replacing a native one', () => {
  const wrapperPath = path.join(__dirname, '../../../stubs/frame-fix/frame-fix-wrapper.js');
  const src = fs.readFileSync(wrapperPath, 'utf8');
  const start = src.indexOf("const { systemPreferences, app: _earlyApp } = require('electron');");
  const end = src.indexOf('// Inject frame fix and Cowork support before main app loads');
  assert.ok(start !== -1 && end > start, 'early stub block not found');
  const run = (app) => {
    const ctx = {
      require: (id) => (id === 'electron' ? { systemPreferences: {}, app } : require(id)),
      process, console, Promise,
    };
    vm.runInNewContext(src.slice(start, end), ctx);
    return app;
  };
  const app = run({});
  assert.equal(typeof app.setActivationPolicy, 'function', 'setActivationPolicy must exist');
  assert.equal(app.setActivationPolicy('accessory'), undefined);
  const native = () => 'native';
  assert.equal(run({ setActivationPolicy: native }).setActivationPolicy, native);
});

// isActive is @platform darwin too; 19.x reads it as a boolean ("is this the
// frontmost app?") at launch. On Linux: does one of our windows have focus.
test('the wrapper stubs app.isActive from window focus without replacing a native one', () => {
  const wrapperPath = path.join(__dirname, '../../../stubs/frame-fix/frame-fix-wrapper.js');
  const src = fs.readFileSync(wrapperPath, 'utf8');
  const start = src.indexOf("const { systemPreferences, app: _earlyApp } = require('electron');");
  const end = src.indexOf('// Inject frame fix and Cowork support before main app loads');
  assert.ok(start !== -1 && end > start, 'early stub block not found');
  let focused = null;
  const run = (app, extra = {}) => {
    const ctx = {
      require: (id) => (id === 'electron' ? { systemPreferences: {}, app, ...extra } : require(id)),
      process, console, Promise,
    };
    vm.runInNewContext(src.slice(start, end), ctx);
    return app;
  };
  const app = run({}, { BaseWindow: { getFocusedWindow: () => focused } });
  assert.equal(typeof app.isActive, 'function');
  assert.equal(app.isActive(), false);
  focused = {};
  assert.equal(app.isActive(), true);
  assert.equal(run({}).isActive(), false, 'no window class: not active, never throws');
  // BrowserWindow is the fallback when BaseWindow lacks getFocusedWindow.
  const fb = run({}, { BaseWindow: {}, BrowserWindow: { getFocusedWindow: () => ({}) } });
  assert.equal(fb.isActive(), true);
  // A throwing getFocusedWindow answers "not active", never throws.
  const thrower = run({}, { BaseWindow: { getFocusedWindow: () => { throw new Error('x'); } } });
  assert.equal(thrower.isActive(), false);
  const native = () => 'native';
  assert.equal(run({ isActive: native }).isActive, native);
});

// The require() hook overrides some systemPreferences methods on purpose (to
// force a Linux answer: media access denied). registerDefaults is only a
// gap-filler, so there it must be guarded like the early block, or an Electron
// that implements it would lose its own (review on #196).
test('the require hook does not replace an existing systemPreferences.registerDefaults', () => {
  const wrapperPath = path.join(__dirname, '../../../stubs/frame-fix/frame-fix-wrapper.js');
  const src = fs.readFileSync(wrapperPath, 'utf8');
  const hook = src.slice(src.indexOf('Module.prototype.require = function'));
  const assigns = hook.match(/module\.systemPreferences\.registerDefaults\s*=/g) || [];
  assert.equal(assigns.length, 1, 'expected exactly one registerDefaults assignment in the hook');
  assert.match(hook,
    /if \(typeof module\.systemPreferences\.registerDefaults !== 'function'\) \{\s*module\.systemPreferences\.registerDefaults\s*=/,
    'the hook assignment must be guarded by a typeof check');
});

// #205: asar 5.x promisifies fs.realpath.native when its settings resolver
// loads. The /sessions/ fs redirect replaced fs.realpath with a bare wrapper,
// so .native was undefined, promisify threw ERR_INVALID_ARG_TYPE, and the
// local policy gate blocked every local Code session as "managed settings
// could not be read".
function loadSessionsFsPatch(fakeFs) {
  const wrapperPath = path.join(__dirname, '..', '..', '..', 'stubs', 'frame-fix', 'frame-fix-wrapper.js');
  const source = fs.readFileSync(wrapperPath, 'utf8');
  const start = source.indexOf('(function patchFsSessionsPaths() {');
  const marker = source.indexOf("console.log('[Sessions] fs path redirect", start);
  const end = source.indexOf('})();', marker) + '})();'.length;
  if (start === -1 || marker === -1 || end <= start) {
    throw new Error('Failed to locate patchFsSessionsPaths in ' + wrapperPath);
  }
  const context = {
    fs: fakeFs,
    console: { log: () => {} },
    global: { __coworkDirs: { claudeSessionsBase: '/base' } },
    process,
    require: (request) => (request === 'fs/promises' ? {} : require(request)),
  };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context, { filename: path.basename(wrapperPath) });
  return fakeFs;
}

test('the /sessions/ fs redirect keeps realpath.native and exists promisify.custom (#205)', async () => {
  const util = require('util');
  const seen = [];
  const realpath = (p, cb) => cb(null, p);
  realpath.native = (p, cb) => { seen.push(['realpath.native', p]); cb(null, p); };
  const realpathSync = (p) => p;
  realpathSync.native = (p) => { seen.push(['realpathSync.native', p]); return p; };
  const exists = (p, cb) => cb(true);
  exists[util.promisify.custom] = async (p) => { seen.push(['exists.custom', p]); return true; };
  const fakeFs = loadSessionsFsPatch({ realpath, realpathSync, exists });

  assert.equal(typeof fakeFs.realpath.native, 'function');
  assert.equal(typeof fakeFs.realpathSync.native, 'function');
  // The asar 5.x load-time call: must not throw.
  const nativeAsync = util.promisify(fakeFs.realpath.native);
  assert.equal(await nativeAsync('/sessions/a/x'), '/base/a/x');
  assert.equal(fakeFs.realpathSync.native('/sessions/a/y'), '/base/a/y');
  assert.equal(await util.promisify(fakeFs.exists)('/sessions/a/z'), true);
  assert.deepEqual(seen, [
    ['realpath.native', '/base/a/x'],
    ['realpathSync.native', '/base/a/y'],
    ['exists.custom', '/base/a/z'],
  ]);
  // Paths outside /sessions/ pass through untouched.
  assert.equal(fakeFs.realpathSync.native('/etc/claude-code'), '/etc/claude-code');
});
