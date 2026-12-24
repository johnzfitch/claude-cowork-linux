// Closing a window on Linux has to quit the app, because the asar follows the
// macOS convention under our platform spoof and only hides its main window. It
// used to quit on the close of ANY window, so docking or closing a session
// popout killed the app, and the popout was restored on every launch (#226).
//
// These tests run the shipped shutdown block against fake windows that behave
// like the asar's: the main window's own close handler prevents the close and
// hides it instead.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');

const wrapperPath = path.join(__dirname, '../../../stubs/frame-fix/frame-fix-wrapper.js');

function loadShutdown() {
  const src = fs.readFileSync(wrapperPath, 'utf8');
  const start = src.indexOf('let shuttingDown = false;');
  const end = src.indexOf('// window-all-closed: registered early');
  assert.ok(start !== -1 && end > start, 'shutdown block not found in the wrapper');
  const exits = [];
  const ctx = {
    REAL_PLATFORM: 'linux',
    console: { log() {} },
    process,
    setImmediate,
    require: () => ({ app: { exit: (code) => exits.push(code) } }),
  };
  vm.runInNewContext(src.slice(start, end), ctx);
  return { exits, quitOnLastWindowClose: ctx.quitOnLastWindowClose };
}

function setup() {
  const { exits, quitOnLastWindowClose } = loadShutdown();
  const all = [];
  const BrowserWindow = { getAllWindows: () => all.filter((w) => !w.destroyed) };

  function open({ hidden, minimized, focusable = true, parent = null, hidesOnClose, slowClose } = {}) {
    const win = new EventEmitter();
    Object.assign(win, {
      destroyed: false,
      shown: !hidden && !minimized,
      isDestroyed: () => win.destroyed,
      isVisible: () => win.shown,
      isMinimized: () => !!minimized,
      isFocusable: () => focusable,
      getParentWindow: () => parent,
      destroy() { win.destroyed = true; win.emit('closed'); },
      close() {
        let prevented = false;
        win.emit('close', { preventDefault: () => { prevented = true; } });
        if (prevented) return;
        // A renderer with a beforeunload handler answers later than the event.
        if (slowClose) setTimeout(() => win.destroy(), 5); else win.destroy();
      },
    });
    if (hidesOnClose) win.on('close', (e) => { e.preventDefault(); win.shown = false; });
    all.push(win);
    quitOnLastWindowClose(win, BrowserWindow);
    return win;
  }
  return { exits, open };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test('closing a popout keeps the app up while the main window is open', async () => {
  const { exits, open } = setup();
  open({ hidesOnClose: true });
  open().close();
  await settle();
  assert.deepEqual(exits, []);
});

test('a minimized main window still counts as open', async () => {
  const { exits, open } = setup();
  open({ hidesOnClose: true, minimized: true });
  open().close();
  await settle();
  assert.deepEqual(exits, []);
});

test('closing the main window quits, though the asar only hides it', async () => {
  const { exits, open } = setup();
  open({ hidden: true }); // Quick Entry, kept around unseen
  open({ hidesOnClose: true }).close();
  await settle();
  assert.deepEqual(exits, [0]);
});

test('closing the main window leaves an open popout running; closing that quits', async () => {
  const { exits, open } = setup();
  const main = open({ hidesOnClose: true });
  const popout = open();
  main.close();
  await settle();
  assert.deepEqual(exits, []);
  popout.close();
  await settle();
  assert.deepEqual(exits, [0]);
});

test('docking a popout into a hidden main window keeps the app up', async () => {
  const { exits, open } = setup();
  const main = open({ hidesOnClose: true, hidden: true });
  open().close();
  main.shown = true; // the asar brings the main window back right after
  await settle();
  assert.deepEqual(exits, []);
});

test('overlays and child windows do not keep the app alive', async () => {
  const { exits, open } = setup();
  const main = open({ hidesOnClose: true });
  open({ focusable: false });
  const child = open({ parent: main });
  open({ parent: child });
  main.close();
  await settle();
  assert.deepEqual(exits, [0]);
});

test('two popouts closed together still quit once the last one is gone', async () => {
  const { exits, open } = setup();
  open({ hidesOnClose: true, hidden: true });
  const a = open({ slowClose: true });
  const b = open({ slowClose: true });
  a.close();
  b.close();
  await settle();
  assert.deepEqual(exits, [0]);
});

test('a window the asar destroys itself never quits the app', async () => {
  const { exits, open } = setup();
  open({ hidden: true });
  open().destroy();
  await settle();
  assert.deepEqual(exits, []);
});

test('every BrowserWindow gets the shared quit rule and no other close handler', () => {
  const src = fs.readFileSync(wrapperPath, 'utf8');
  const start = src.indexOf('function patchWindowClose(win) {');
  const body = src.slice(start, src.indexOf('\n    }\n', start));
  assert.match(body, /quitOnLastWindowClose\(win, module\.BrowserWindow\)/);
  assert.doesNotMatch(body, /gracefulQuit|prependListener/);
});
