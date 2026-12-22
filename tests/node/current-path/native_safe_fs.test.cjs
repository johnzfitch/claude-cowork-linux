'use strict';

// Coverage for the Linux @ant/claude-native "safe-fs containment" API added
// for asar 1.22209.x (openRootDir + *Beneath). Verifies the round-trip works
// (openBeneath hands back a raw numeric fd, as the macOS native module does)
// and that containment is fail-closed against separator / '..' / symlink escapes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const safeFs = require('../../../stubs/@ant/claude-native/safe_fs.js');

function tmpRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safefs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync(dir);
}

// 2.x/3.x contract: the root is a RAW directory fd the caller owns. The
// bundle fstats it (bigint) to pin the root's identity and fs.close()s it on
// dispose; the old { __safeRoot } object failed both with ERR_INVALID_ARG_TYPE.
test('openRootDir returns a raw directory fd; rejects missing dir and files', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  assert.ok(Number.isInteger(h) && h >= 0 && h <= 0x7fffffff, 'root is an int32 fd');
  const st = fs.fstatSync(h);
  assert.ok(st.isDirectory());
  assert.equal(st.ino, fs.statSync(root).ino);
  const big = await new Promise((res, rej) =>
    fs.fstat(h, { bigint: true }, (e, s) => (e ? rej(e) : res(s))));
  assert.equal(typeof big.ino, 'bigint');
  assert.equal(fs.readlinkSync('/proc/self/fd/' + h), root, 'canonical path');
  fs.closeSync(h);

  // The root path itself may be a symlink: it is resolved first.
  const alias = path.join(root, '..', path.basename(root) + '-alias');
  fs.symlinkSync(root, alias);
  t.after(() => fs.rmSync(alias, { force: true }));
  const ha = await safeFs.openRootDir(alias);
  assert.equal(fs.readlinkSync('/proc/self/fd/' + ha), root);
  fs.closeSync(ha);

  await assert.rejects(() => safeFs.openRootDir(path.join(root, 'nope')));
  const f = path.join(root, 'file');
  fs.writeFileSync(f, 'x');
  await assert.rejects(() => safeFs.openRootDir(f), /not a directory/);
  await assert.rejects(() => safeFs.openRootDir('relative/path'));
});
test('mkdir/open/write/read/rename/unlink round-trip beneath the root', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);

  await safeFs.mkdirBeneath(h, ['sub'], { recursive: true });
  assert.ok(fs.statSync(path.join(root, 'sub')).isDirectory());

  // openBeneath returns a raw numeric fd: write then read it back through the
  // node:fs descriptor API, the way the caller does.
  const fd = await safeFs.openBeneath(h, ['sub', 'a.txt'], 'w+', 0o600);
  fs.writeSync(fd, Buffer.from('hello world'), 0, 11, 0);
  const buf = Buffer.alloc(11);
  fs.readSync(fd, buf, 0, 11, 0);
  assert.equal(buf.toString('utf8'), 'hello world');
  assert.equal(fs.fstatSync(fd).size, 11);
  fs.closeSync(fd);

  await safeFs.renameBeneath(h, ['sub', 'a.txt'], ['sub', 'b.txt']);
  assert.ok(fs.existsSync(path.join(root, 'sub', 'b.txt')));
  assert.ok(!fs.existsSync(path.join(root, 'sub', 'a.txt')));

  await safeFs.unlinkBeneath(h, ['sub', 'b.txt']);
  assert.ok(!fs.existsSync(path.join(root, 'sub', 'b.txt')));
});
test('containment is fail-closed: separators, dotdot, and symlink escape are denied', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);

  const denied = (p) => assert.rejects(p, (e) => e.code === 'EACCES');

  await denied(() => safeFs.mkdirBeneath(h, ['..'], {}));
  await denied(() => safeFs.mkdirBeneath(h, ['a/b'], {}));           // embedded separator
  await denied(() => safeFs.openBeneath(h, ['..', 'etc'], 'r'));
  await denied(() => safeFs.unlinkBeneath(h, ['\0evil']));

  // A missing handle is rejected too.
  await denied(() => safeFs.mkdirBeneath(null, ['x'], {}));

  // Symlink escape: root/link -> outside; writing beneath it must be denied.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'safefs-out-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.symlinkSync(outside, path.join(root, 'link'));
  await denied(() => safeFs.openBeneath(h, ['link', 'pwned'], 'w'));
  assert.ok(!fs.existsSync(path.join(outside, 'pwned')), 'nothing may be written outside the root');
});
// Regression: a DANGLING symlink at the final component escaped the root.
// existsSync() is false for a broken link, so the nearest-existing-ancestor
// realpath walk skipped past it to the legitimate parent and the check passed —
// then open('w') followed the link and created the file at its target outside
// the root. O_NOFOLLOW on the final component closes it.
test('a dangling symlink at the final component cannot escape the root', async (t) => {
  const root = tmpRoot(t);
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'safefs-dangle-')));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const h = await safeFs.openRootDir(root);

  // root/dangle -> outside/pwned, which does NOT exist yet.
  fs.symlinkSync(path.join(outside, 'pwned'), path.join(root, 'dangle'));
  await assert.rejects(() => safeFs.openBeneath(h, ['dangle'], 'w'), (e) => e.code === 'EACCES');
  assert.ok(!fs.existsSync(path.join(outside, 'pwned')),
    'a write through a dangling symlink must not create a file outside the root');

  // Same for the read-write and append creation modes.
  for (const flag of ['w+', 'a', 'a+']) {
    await assert.rejects(() => safeFs.openBeneath(h, ['dangle'], flag), (e) => e.code === 'EACCES');
  }
  assert.ok(!fs.existsSync(path.join(outside, 'pwned')), 'still nothing outside the root');
});
// Native RESOLVE_BENEATH permits symlinks that stay inside the root, so a
// link to a sibling file beneath the root must keep working.
test('a symlink that stays inside the root is still usable', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);

  fs.writeFileSync(path.join(root, 'real.txt'), 'inside');
  fs.symlinkSync(path.join(root, 'real.txt'), path.join(root, 'alias.txt'));

  const fd = await safeFs.openBeneath(h, ['alias.txt'], 'r');
  const buf = Buffer.alloc(6);
  fs.readSync(fd, buf, 0, 6, 0);
  fs.closeSync(fd);
  assert.equal(buf.toString('utf8'), 'inside');
});
test('unsupported open flags are rejected rather than opened without O_NOFOLLOW', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  await assert.rejects(() => safeFs.openBeneath(h, ['x.txt'], 'bogus'), (e) => e.code === 'EACCES');
  // Numeric flags pass through (the caller may hand us raw O_* bits).
  const fd = await safeFs.openBeneath(h, ['n.txt'], fs.constants.O_CREAT | fs.constants.O_RDWR);
  fs.closeSync(fd);
  assert.ok(fs.existsSync(path.join(root, 'n.txt')));
});
// Regression: Claude Desktop's main bundle treats openBeneath's return value as
// a NUMERIC file descriptor. Its file wrapper hands that value straight to the
// node:fs *callback* APIs — fs.write(fd, buf, off, len, pos, cb), fs.read,
// fs.fstat, fs.fsync, fs.ftruncate, fs.fchmod — all of which validate fd as an
// int32. Returning an fs.promises FileHandle there throws
//   TypeError [ERR_INVALID_ARG_TYPE]: The "fd" argument must be of type number.
// Observed 2026-09-05: every bridge file transfer failed with
//   [remote-file] commit: file failed (errno=ERR_INVALID_ARG_TYPE)
//   [remote-file] committed 0 files, 1 rejected
// while bash execution (which does not go through this path) kept working.
// The macOS native module returns a raw fd; the Linux stub must match it.
test('openBeneath returns a numeric fd usable with the node:fs callback API', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);

  const fd = await safeFs.openBeneath(h, ['app.txt'], 'w+', 0o600);
  assert.equal(typeof fd, 'number', 'callers hand this straight to fs.write(fd, ...)');

  try {
    const payload = Buffer.from('hello world');
    const written = await new Promise((res, rej) =>
      fs.write(fd, payload, 0, payload.byteLength, null, (e, n) => (e ? rej(e) : res(n))));
    assert.equal(written, 11);

    const buf = Buffer.alloc(11);
    await new Promise((res, rej) =>
      fs.read(fd, buf, 0, 11, 0, (e, n) => (e ? rej(e) : res(n))));
    assert.equal(buf.toString('utf8'), 'hello world');

    const st = await new Promise((res, rej) =>
      fs.fstat(fd, (e, s) => (e ? rej(e) : res(s))));
    assert.equal(st.size, 11);

    await new Promise((res, rej) => fs.fsync(fd, (e) => (e ? rej(e) : res())));
  } finally {
    fs.closeSync(fd);
  }
});
// The ELOOP retry branch (a symlink that legitimately stays inside the root)
// re-opens the realpath and must return a raw fd on that path too.
test('the in-root symlink retry branch also returns a numeric fd', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);

  fs.writeFileSync(path.join(root, 'real.txt'), 'inside');
  fs.symlinkSync(path.join(root, 'real.txt'), path.join(root, 'alias.txt'));

  const fd = await safeFs.openBeneath(h, ['alias.txt'], 'r');
  assert.equal(typeof fd, 'number');
  try {
    const buf = Buffer.alloc(6);
    await new Promise((res, rej) =>
      fs.read(fd, buf, 0, 6, 0, (e, n) => (e ? rej(e) : res(n))));
    assert.equal(buf.toString('utf8'), 'inside');
  } finally {
    fs.closeSync(fd);
  }
});
test('an explicit mode argument is honoured', async (t) => {
  const root = tmpRoot(t);
  fs.chmodSync(root, 0o775);
  const h = await safeFs.openRootDir(root);
  const fd = await safeFs.openBeneath(h, ['explicit.txt'], 'w', 0o640);
  fs.closeSync(fd);
  assert.equal((fs.statSync(path.join(root, 'explicit.txt')).mode & 0o777).toString(8), '640');
});
test('overwriting an existing file leaves its permissions alone', async (t) => {
  const root = tmpRoot(t);
  fs.chmodSync(root, 0o700);
  const target = path.join(root, 'keep.txt');
  fs.writeFileSync(target, 'old');
  fs.chmodSync(target, 0o664);

  const h = await safeFs.openRootDir(root);
  const fd = await safeFs.openBeneath(h, ['keep.txt'], 'w');
  fs.closeSync(fd);
  assert.equal((fs.statSync(target).mode & 0o777).toString(8), '664');
});
// --- Option A: atomic replace must not drop the replaced file's permissions ---
// The app writes files atomically: it creates a hidden temp file next to the
// target, fills it, then renames it over the target. rename() swaps the inode,
// so without this the replacement carries the temp file's mode and the user's
// 0664 file silently came back as 0600 (owner report 2026-09-05).
test('renaming onto an existing file inherits the replaced permissions', async (t) => {
  const root = tmpRoot(t);
  fs.chmodSync(root, 0o775);
  const h = await safeFs.openRootDir(root);

  const target = path.join(root, 'notes.md');
  fs.writeFileSync(target, 'alt');
  fs.chmodSync(target, 0o664);

  const tmp = path.join(root, '.notes.md.1234.abc.tmp');
  fs.writeFileSync(tmp, 'neu');
  fs.chmodSync(tmp, 0o600);

  await safeFs.renameBeneath(h, ['.notes.md.1234.abc.tmp'], ['notes.md']);

  assert.equal(fs.readFileSync(target, 'utf8'), 'neu');
  assert.equal((fs.statSync(target).mode & 0o777).toString(8), '664',
    'the file kept its place, so it keeps its permissions');
});
test('renaming onto a free name keeps the source permissions', async (t) => {
  const root = tmpRoot(t);
  fs.chmodSync(root, 0o775);
  const h = await safeFs.openRootDir(root);

  const src = path.join(root, 'quelle.txt');
  fs.writeFileSync(src, 'x');
  fs.chmodSync(src, 0o640);

  await safeFs.renameBeneath(h, ['quelle.txt'], ['ziel.txt']);
  assert.equal((fs.statSync(path.join(root, 'ziel.txt')).mode & 0o777).toString(8), '640');
});

// --- Default mode stays 0600 regardless of the root ---
// #190 proposed relaxing the native module's `?? 384` default to 0664 in a
// group/other-accessible root. Not adopted: this path writes files on behalf of
// a remote peer, the macOS native module creates them 0600, and a user who
// wants them shared can chmod. Pin it so the relaxation does not come back by
// accident.
test('with no mode, a new file is 0600 even in a shared root', async (t) => {
  const root = tmpRoot(t);
  fs.chmodSync(root, 0o777);
  const h = await safeFs.openRootDir(root);
  for (const [name, mode] of [['unset.txt', undefined], ['app-default.txt', 0o600]]) {
    const fd = await safeFs.openBeneath(h, [name], 'w', mode);
    fs.closeSync(fd);
    assert.equal((fs.statSync(path.join(root, name)).mode & 0o777).toString(8), '600', name);
  }
});

// --- inheritReplacedMode must never chmod anything outside the root ---
// renameBeneath checks containment, then copies the target's mode onto the
// source, then renames. The connected folder is writable by the agent, so the
// source can be swapped between the check and the chmod. A path-based chmod()
// follows the swapped-in symlink and applies an attacker-chosen mode to any
// file the user owns. These tests open that window deterministically by
// swapping at the lstat() of the target, which sits inside it.
const REAL_LSTAT = fs.promises.lstat;
const REAL_REALPATH_SYNC = fs.realpathSync;

function swapAtTargetLstat(t, targetPath, swap) {
  const orig = REAL_LSTAT;
  let fired = false;
  fs.promises.lstat = async function (p, ...rest) {
    if (!fired && (p === targetPath || String(p).endsWith('/' + path.basename(targetPath)))) { fired = true; swap(); }
    return orig.call(this, p, ...rest);
  };
  t.after(() => { fs.promises.lstat = orig; });
}

test('a source swapped for an out-of-root symlink mid-rename is never chmodded through', async (t) => {
  const root = tmpRoot(t);
  const outside = tmpRoot(t);
  const victim = path.join(outside, 'authorized_keys');
  fs.writeFileSync(victim, 'ssh-ed25519 AAAA');
  fs.chmodSync(victim, 0o600);

  const h = await safeFs.openRootDir(root);
  const target = path.join(root, 'notes.md');
  fs.writeFileSync(target, 'old');
  fs.chmodSync(target, 0o777);
  const tmp = path.join(root, '.notes.md.tmp');
  fs.writeFileSync(tmp, 'new');

  swapAtTargetLstat(t, target, () => {
    fs.unlinkSync(tmp);
    fs.symlinkSync(victim, tmp);
  });
  await safeFs.renameBeneath(h, ['.notes.md.tmp'], ['notes.md']).catch(() => {});

  assert.equal((fs.statSync(victim).mode & 0o7777).toString(8), '600',
    'a file outside the root had its mode changed through the swapped link');
});

test('a source whose parent is swapped for an out-of-root symlink is never chmodded', async (t) => {
  const root = tmpRoot(t);
  const outside = tmpRoot(t);
  const victim = path.join(outside, '.notes.md.tmp');
  fs.writeFileSync(victim, 'secret');
  fs.chmodSync(victim, 0o600);

  const h = await safeFs.openRootDir(root);
  fs.mkdirSync(path.join(root, 'sub'));
  const target = path.join(root, 'sub', 'notes.md');
  fs.writeFileSync(target, 'old');
  fs.chmodSync(target, 0o666);
  fs.writeFileSync(path.join(root, 'sub', '.notes.md.tmp'), 'new');

  swapAtTargetLstat(t, target, () => {
    fs.renameSync(path.join(root, 'sub'), path.join(root, 'sub.real'));
    fs.symlinkSync(outside, path.join(root, 'sub'));
  });
  await safeFs.renameBeneath(h, ['sub', '.notes.md.tmp'], ['sub', 'notes.md']).catch(() => {});

  assert.equal((fs.statSync(victim).mode & 0o7777).toString(8), '600',
    'a file outside the root had its mode changed through a swapped ancestor');
});

test('a source hard-linked elsewhere does not have the shared inode chmodded', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  const other = path.join(root, 'other-name');
  fs.writeFileSync(other, 'x');
  fs.chmodSync(other, 0o600);
  fs.linkSync(other, path.join(root, '.tmp'));
  const target = path.join(root, 'dst');
  fs.writeFileSync(target, 'old');
  fs.chmodSync(target, 0o666);

  await safeFs.renameBeneath(h, ['.tmp'], ['dst']);
  assert.equal((fs.statSync(other).mode & 0o777).toString(8), '600',
    'a second name for the same inode had its mode changed');
});

test('setuid, setgid and sticky bits are never carried onto the replacement', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  const target = path.join(root, 'tool');
  fs.writeFileSync(target, '#!/bin/sh\n');
  fs.chmodSync(target, 0o6755);
  const tmp = path.join(root, '.tool.tmp');
  fs.writeFileSync(tmp, 'replacement');
  fs.chmodSync(tmp, 0o600);

  await safeFs.renameBeneath(h, ['.tool.tmp'], ['tool']);
  const mode = fs.statSync(target).mode;
  assert.equal((mode & 0o7000), 0, 'special bits survived: ' + (mode & 0o7777).toString(8));
  assert.equal((mode & 0o777).toString(8), '755');
});

// --- Every *Beneath op is anchored on a pinned, verified parent fd ---
// resolveBeneath() is a check; the syscall that follows is a use. Swapping an
// ancestor directory for an out-of-root symlink in between used to send the
// op outside the root: open('w') created/truncated, unlink deleted, mkdir
// created there. These swap right after resolveBeneath's realpath walk.
function swapAfterResolve(t, swap) {
  const orig = REAL_REALPATH_SYNC;
  let fired = false;
  fs.realpathSync = function (...args) {
    const r = orig.apply(this, args);
    if (!fired) { fired = true; swap(); }
    return r;
  };
  t.after(() => { fs.realpathSync = orig; });
}

function setupSwap(t) {
  const root = tmpRoot(t);
  const outside = tmpRoot(t);
  fs.mkdirSync(path.join(root, 'sub'));
  const swap = () => {
    fs.renameSync(path.join(root, 'sub'), path.join(root, 'sub.real'));
    fs.symlinkSync(outside, path.join(root, 'sub'));
  };
  return { root, outside, swap };
}

test('open("w") through a swapped ancestor neither truncates nor creates outside the root', async (t) => {
  const { root, outside, swap } = setupSwap(t);
  fs.writeFileSync(path.join(outside, 'existing'), 'precious');
  const h = await safeFs.openRootDir(root);

  swapAfterResolve(t, swap);
  await assert.rejects(() => safeFs.openBeneath(h, ['sub', 'existing'], 'w'), { code: 'EACCES' });
  assert.equal(fs.readFileSync(path.join(outside, 'existing'), 'utf8'), 'precious');

  // Re-arm for a create of a fresh name.
  fs.rmSync(path.join(root, 'sub'));
  fs.renameSync(path.join(root, 'sub.real'), path.join(root, 'sub'));
  swapAfterResolve(t, swap);
  await assert.rejects(() => safeFs.openBeneath(h, ['sub', 'planted'], 'w'), { code: 'EACCES' });
  assert.equal(fs.existsSync(path.join(outside, 'planted')), false);
});

test('unlink through a swapped ancestor does not delete outside the root', async (t) => {
  const { root, outside, swap } = setupSwap(t);
  fs.writeFileSync(path.join(outside, 'keep'), 'x');
  const h = await safeFs.openRootDir(root);
  swapAfterResolve(t, swap);
  await assert.rejects(() => safeFs.unlinkBeneath(h, ['sub', 'keep']), { code: 'EACCES' });
  assert.ok(fs.existsSync(path.join(outside, 'keep')));
});

test('mkdir (plain and recursive) through a swapped ancestor creates nothing outside the root', async (t) => {
  const { root, outside, swap } = setupSwap(t);
  const h = await safeFs.openRootDir(root);
  swapAfterResolve(t, swap);
  await assert.rejects(() => safeFs.mkdirBeneath(h, ['sub', 'd1']), { code: 'EACCES' });
  assert.equal(fs.existsSync(path.join(outside, 'd1')), false);

  fs.rmSync(path.join(root, 'sub'));
  fs.renameSync(path.join(root, 'sub.real'), path.join(root, 'sub'));
  swapAfterResolve(t, swap);
  await assert.rejects(() => safeFs.mkdirBeneath(h, ['sub', 'd2', 'd3'], { recursive: true }), { code: 'EACCES' });
  assert.equal(fs.existsSync(path.join(outside, 'd2')), false);
});

test('an ancestor symlink that stays inside the root still works for every op', async (t) => {
  const root = tmpRoot(t);
  fs.mkdirSync(path.join(root, 'real'));
  fs.symlinkSync(path.join(root, 'real'), path.join(root, 'link'));
  const h = await safeFs.openRootDir(root);

  await safeFs.mkdirBeneath(h, ['link', 'd']);
  await safeFs.mkdirBeneath(h, ['link', 'p', 'q'], { recursive: true });
  const fd = await safeFs.openBeneath(h, ['link', 'f'], 'w');
  fs.writeSync(fd, 'ok');
  fs.closeSync(fd);
  await safeFs.renameBeneath(h, ['link', 'f'], ['link', 'g']);
  assert.equal(fs.readFileSync(path.join(root, 'real', 'g'), 'utf8'), 'ok');
  await safeFs.unlinkBeneath(h, ['link', 'g']);
  assert.ok(fs.statSync(path.join(root, 'real', 'd')).isDirectory());
  assert.ok(fs.statSync(path.join(root, 'real', 'p', 'q')).isDirectory());
  assert.equal(fs.existsSync(path.join(root, 'real', 'g')), false);
});

test('recursive mkdir keeps fs.mkdir\'s return contract and applies the mode', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  const first = await safeFs.mkdirBeneath(h, ['a', 'b', 'c'], { recursive: true, mode: 0o700 });
  assert.equal(first, path.join(root, 'a'));
  assert.equal((fs.statSync(path.join(root, 'a', 'b', 'c')).mode & 0o077), 0);
  assert.equal(await safeFs.mkdirBeneath(h, ['a', 'b', 'c'], { recursive: true }), undefined);
  await assert.rejects(() => safeFs.mkdirBeneath(h, ['a']), { code: 'EEXIST' });
  fs.writeFileSync(path.join(root, 'file'), 'x');
  // Same codes fs.mkdir({recursive}) gives: a file at the final component is
  // EEXIST, one in the middle is ENOTDIR.
  await assert.rejects(() => safeFs.mkdirBeneath(h, ['file'], { recursive: true }), { code: 'EEXIST' });
  await assert.rejects(() => safeFs.mkdirBeneath(h, ['file', 'x'], { recursive: true }), { code: 'ENOTDIR' });
});

test('no directory fd is leaked on success or failure', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  const count = () => fs.readdirSync('/proc/self/fd').length;
  // Let any lazily-opened runtime fds settle first.
  await safeFs.mkdirBeneath(h, ['warm']);
  await new Promise((r) => setTimeout(r, 20));
  const before = count();
  for (let i = 0; i < 20; i++) {
    await safeFs.mkdirBeneath(h, ['x' + i, 'y'], { recursive: true });
    const fd = await safeFs.openBeneath(h, ['x' + i, 'f'], 'w');
    fs.closeSync(fd);
    await safeFs.renameBeneath(h, ['x' + i, 'f'], ['x' + i, 'g']);
    await safeFs.unlinkBeneath(h, ['x' + i, 'g']);
    await safeFs.unlinkBeneath(h, ['x' + i, 'missing']).catch(() => {});
    await safeFs.openBeneath(h, ['nope', 'f'], 'r').catch(() => {});
  }
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(count(), before);
});

// --- A pinned directory renamed OUT of the root mid-op ---
// The parent fd pins the directory inode, so a symlink swap cannot redirect
// the op -- but the directory itself can be renamed elsewhere between the
// check and the syscall (review on #196). Without openat2(RESOLVE_BENEATH)
// that op still lands in the moved directory; what must hold is that the
// caller is told, and that openBeneath never hands back an fd to a file
// outside the root, so no remote content is written through it.
function moveOnReadlinkCall(t, n, from, to) {
  const orig = REAL_READLINK;
  let calls = 0;
  fs.promises.readlink = async function (p, ...rest) {
    const v = await orig.call(this, p, ...rest);
    if (++calls === n) fs.renameSync(from, to);
    return v;
  };
  t.after(() => { fs.promises.readlink = orig; });
}
const REAL_READLINK = fs.promises.readlink;

test('openBeneath refuses the fd when its directory is moved out after the parent check', async (t) => {
  const root = tmpRoot(t);
  const outside = tmpRoot(t);
  fs.mkdirSync(path.join(root, 'sub'));
  const h = await safeFs.openRootDir(root);
  const before = fs.readdirSync('/proc/self/fd').length;
  // call 1 = parent verification; move right after it.
  moveOnReadlinkCall(t, 1, path.join(root, 'sub'), path.join(outside, 'sub'));
  await assert.rejects(() => safeFs.openBeneath(h, ['sub', 'f'], 'w'), { code: 'EACCES' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fs.readdirSync('/proc/self/fd').length, before, 'refused fd was not closed');
});

test('openBeneath refuses and closes the fd when the directory moves after the file check', async (t) => {
  const root = tmpRoot(t);
  const outside = tmpRoot(t);
  fs.mkdirSync(path.join(root, 'sub'));
  const h = await safeFs.openRootDir(root);
  const before = fs.readdirSync('/proc/self/fd').length;
  // call 1 = parent check, call 2 = opened-file check; move after call 2 so
  // only the directory re-check (call 3) can catch it.
  moveOnReadlinkCall(t, 2, path.join(root, 'sub'), path.join(outside, 'sub'));
  await assert.rejects(() => safeFs.openBeneath(h, ['sub', 'f'], 'w'), { code: 'EACCES' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fs.readdirSync('/proc/self/fd').length, before, 'fd from the abandoned open leaked');
});

test('unlink and mkdir report EACCES when their directory is moved out mid-op', async (t) => {
  const root = tmpRoot(t);
  const outside = tmpRoot(t);
  const h = await safeFs.openRootDir(root);

  fs.mkdirSync(path.join(root, 'a'));
  fs.writeFileSync(path.join(root, 'a', 'x'), '');
  moveOnReadlinkCall(t, 1, path.join(root, 'a'), path.join(outside, 'a'));
  await assert.rejects(() => safeFs.unlinkBeneath(h, ['a', 'x']), { code: 'EACCES' });

  fs.promises.readlink = REAL_READLINK;
  fs.mkdirSync(path.join(root, 'b'));
  moveOnReadlinkCall(t, 1, path.join(root, 'b'), path.join(outside, 'b'));
  await assert.rejects(() => safeFs.mkdirBeneath(h, ['b', 'd']), { code: 'EACCES' });
});

// Review on #196: the pinned parent was opened O_RDONLY, which needs read
// permission, so every op under a write+search-only directory (0733, a drop
// box) failed EACCES although the filesystem allows creating, renaming and
// unlinking a known child there. The parent is now pinned with O_PATH. The
// test makes the directory 0333 so its owner -- whoever runs this -- has
// write+search but no read. Root bypasses the check, so this proves nothing
// when run as root; CI runs it unprivileged.
test('ops under a write+search-only directory still work', async (t) => {
  const root = tmpRoot(t);
  const drop = path.join(root, 'drop');
  fs.mkdirSync(drop);
  fs.chmodSync(drop, 0o333);
  t.after(() => { try { fs.chmodSync(drop, 0o755); } catch (_) {} });
  const h = await safeFs.openRootDir(root);

  const fd = await safeFs.openBeneath(h, ['drop', 'f'], 'w');
  fs.writeSync(fd, 'x');
  fs.closeSync(fd);
  await safeFs.renameBeneath(h, ['drop', 'f'], ['drop', 'g']);
  await safeFs.mkdirBeneath(h, ['drop', 'd']);
  await safeFs.unlinkBeneath(h, ['drop', 'g']);
  fs.chmodSync(drop, 0o755);
  assert.deepEqual(fs.readdirSync(drop).sort(), ['d']);
});

// Independent review: renameBeneath(root, [], [...]) was a plain path-based
// rename of the ROOT. Swapping an ancestor of the destination for a symlink
// after resolveBeneath moved the whole connected folder out of itself, to
// wherever the link pointed. Renaming the root is never a *Beneath op.
test('renaming the root itself, or onto it, is refused', async (t) => {
  const root = tmpRoot(t);
  fs.mkdirSync(path.join(root, 'x'));
  fs.writeFileSync(path.join(root, 'f'), 'x');
  const h = await safeFs.openRootDir(root);
  await assert.rejects(() => safeFs.renameBeneath(h, [], ['x', 'y']), { code: 'EACCES' });
  await assert.rejects(() => safeFs.renameBeneath(h, ['f'], []), { code: 'EACCES' });
  assert.ok(fs.statSync(root).isDirectory());
  assert.equal(fs.readFileSync(path.join(root, 'f'), 'utf8'), 'x');
});

// Independent review: a FIFO planted where the app opens a file blocked
// open() forever, pinning a libuv threadpool thread; four wedged every fs call
// in the main process. Opens are non-blocking and only a regular file or a
// directory is handed back.
test('a FIFO in place of a file is refused at once, for readers and writers', async (t) => {
  const root = tmpRoot(t);
  const { execFileSync } = require('child_process');
  for (let i = 0; i < 6; i++) execFileSync('mkfifo', [path.join(root, 'p' + i)]);
  const h = await safeFs.openRootDir(root);
  const before = fs.readdirSync('/proc/self/fd').length;
  const results = await Promise.race([
    Promise.allSettled([0, 1, 2, 3, 4, 5].map((i) =>
      safeFs.openBeneath(h, ['p' + i], i % 2 ? 'r' : 'w'))),
    new Promise((r) => setTimeout(() => r('TIMEOUT'), 3000)),
  ]);
  assert.notEqual(results, 'TIMEOUT', 'open() on a FIFO blocked');
  for (const r of results) {
    assert.equal(r.status, 'rejected');
    assert.ok(['EACCES', 'ENXIO'].includes(r.reason.code), r.reason.code);
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fs.readdirSync('/proc/self/fd').length, before, 'refused FIFO fds leaked');
  // The threadpool is still free.
  await fs.promises.readFile(__filename);
});

// --- Read-side members (asar 3.x): statBeneath, lstatBeneath,
// statHandleBeneath, readdirBeneath, rmdirBeneath ---
// The 3.6556.1 bundle calls these unguarded; without them every SafeRoot
// stat / readdir / rmdir threw "X is not a function". The shim below is the
// bundle's own consumer (index.chunk-CI-UZNsz.js `Fxe`), so the assertions
// check what the app actually reads, not merely that something came back.
const S_IFMT = 61440;
class BundleStats {
  constructor(e) {
    this.dev = e.dev; this.ino = e.ino; this.mode = e.mode; this.nlink = e.nlink;
    this.uid = e.uid; this.gid = e.gid; this.rdev = e.rdev; this.size = e.size;
    this.blksize = e.blksize; this.blocks = e.blocks;
    this.atimeMs = e.atimeSec * 1e3 + e.atimeNsec / 1e6;
    this.mtimeMs = e.mtimeSec * 1e3 + e.mtimeNsec / 1e6;
    this.ctimeMs = e.ctimeSec * 1e3 + e.ctimeNsec / 1e6;
    this.birthtimeMs = e.birthtimeSec * 1e3 + e.birthtimeNsec / 1e6;
  }
  isFile() { return (this.mode & S_IFMT) === 32768; }
  isDirectory() { return (this.mode & S_IFMT) === 16384; }
  isSymbolicLink() { return (this.mode & S_IFMT) === 40960; }
}

function outsideDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'safefs-out-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const fdCount = () => fs.readdirSync('/proc/self/fd').length;
const settle = () => new Promise((r) => setTimeout(r, 30));

test('lstatBeneath returns the plain record the bundle\'s Stats class reads', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  fs.mkdirSync(path.join(root, 'd'));
  fs.writeFileSync(path.join(root, 'd', 'f.txt'), 'hello');

  const rec = await safeFs.lstatBeneath(h, ['d', 'f.txt']);
  const real = fs.lstatSync(path.join(root, 'd', 'f.txt'));
  for (const k of ['dev', 'ino', 'mode', 'nlink', 'uid', 'gid', 'rdev', 'size', 'blksize', 'blocks',
    'atimeSec', 'atimeNsec', 'mtimeSec', 'mtimeNsec', 'ctimeSec', 'ctimeNsec',
    'birthtimeSec', 'birthtimeNsec']) {
    assert.equal(typeof rec[k], 'number', k + ' must be a Number, not a bigint');
  }
  const st = new BundleStats(rec);
  assert.ok(st.isFile() && !st.isDirectory() && !st.isSymbolicLink());
  assert.equal(st.size, 5);
  assert.equal(st.ino, real.ino);
  assert.equal(st.dev, real.dev);
  assert.ok(Math.abs(st.mtimeMs - real.mtimeMs) < 1, `mtimeMs ${st.mtimeMs} vs ${real.mtimeMs}`);
  assert.ok(Math.abs(st.ctimeMs - real.ctimeMs) < 1);

  // An empty segment list is the root itself: SafeRoot.stat(".").
  const top = new BundleStats(await safeFs.lstatBeneath(h, []));
  assert.ok(top.isDirectory());
  assert.equal(top.ino, fs.statSync(root).ino);

  // Missing paths are ENOENT (exists() treats only ENOENT as "absent").
  await assert.rejects(() => safeFs.lstatBeneath(h, ['nope']), { code: 'ENOENT' });
  await assert.rejects(() => safeFs.lstatBeneath(h, ['nope', 'deeper']), { code: 'ENOENT' });
});

test('lstatBeneath never follows a final symlink, and an out-of-root parent link is EACCES', async (t) => {
  const root = tmpRoot(t);
  const outside = outsideDir(t);
  fs.writeFileSync(path.join(outside, 'secret'), 'top secret contents');
  const h = await safeFs.openRootDir(root);

  fs.symlinkSync(path.join(outside, 'secret'), path.join(root, 'leak'));
  const st = new BundleStats(await safeFs.lstatBeneath(h, ['leak']));
  assert.ok(st.isSymbolicLink(), 'a final symlink is reported as a link');
  assert.notEqual(st.ino, fs.statSync(path.join(outside, 'secret')).ino);

  fs.symlinkSync(outside, path.join(root, 'out'));
  await assert.rejects(() => safeFs.lstatBeneath(h, ['out', 'secret']), { code: 'EACCES' });
});

test('statBeneath reports the unfollowed kind the bundle compares with "symlink"', async (t) => {
  const root = tmpRoot(t);
  const outside = outsideDir(t);
  fs.writeFileSync(path.join(outside, 'secret'), 'x');
  const h = await safeFs.openRootDir(root);
  fs.mkdirSync(path.join(root, 'd'));
  fs.writeFileSync(path.join(root, 'd', 'f'), 'x');
  fs.symlinkSync(path.join(root, 'd', 'f'), path.join(root, 'inlink'));
  fs.symlinkSync(path.join(outside, 'secret'), path.join(root, 'outlink'));
  fs.symlinkSync(outside, path.join(root, 'outdir'));

  assert.equal(await safeFs.statBeneath(h, ['d']), 'directory');
  assert.equal(await safeFs.statBeneath(h, ['d', 'f']), 'file');
  assert.equal(await safeFs.statBeneath(h, ['inlink']), 'symlink');
  // Nothing is followed, so an out-of-root final link is reported, not escaped through.
  assert.equal(await safeFs.statBeneath(h, ['outlink']), 'symlink');
  await assert.rejects(() => safeFs.statBeneath(h, ['outdir', 'secret']), { code: 'EACCES' });
  await assert.rejects(() => safeFs.statBeneath(h, ['missing']), { code: 'ENOENT' });
});

// Claude Desktop 3.x opens the filesystem root "/" as a safe root to probe
// whether a path runs through a link. isWithin used to build "//" as the
// prefix, which refused every path beneath "/".
test('a root of "/" contains the paths beneath it', async (t) => {
  const root = tmpRoot(t);
  fs.writeFileSync(path.join(root, 'f'), 'x');
  fs.symlinkSync(path.join(root, 'f'), path.join(root, 'l'));
  const h = await safeFs.openRootDir('/');
  const segs = root.split('/').filter(Boolean);
  assert.equal(await safeFs.statBeneath(h, [...segs, 'f']), 'file');
  assert.equal(await safeFs.statBeneath(h, [...segs, 'l']), 'symlink');
  await assert.rejects(() => safeFs.statBeneath(h, ['..', 'etc']), { code: 'EACCES' });
});

test('statHandleBeneath pins a final symlink and hands back a raw closable fd', async (t) => {
  const root = tmpRoot(t);
  const outside = outsideDir(t);
  fs.writeFileSync(path.join(outside, 'secret'), 'top secret contents');
  const h = await safeFs.openRootDir(root);
  fs.writeFileSync(path.join(root, 'f.txt'), 'abc');
  fs.symlinkSync(path.join(outside, 'secret'), path.join(root, 'leak'));
  fs.symlinkSync(outside, path.join(root, 'out'));

  const a = await safeFs.statHandleBeneath(h, ['f.txt']);
  assert.ok(Number.isInteger(a.fd) && a.fd >= 0 && a.fd <= 0x7fffffff, 'fd is an int32');
  assert.equal(a.isSymbolicLink, false);
  // The bundle's consumer: fstat(i.fd), then close(i.fd).
  const ast = await new Promise((res, rej) => fs.fstat(a.fd, (e, s) => (e ? rej(e) : res(s))));
  assert.equal(ast.size, 3);
  await new Promise((res, rej) => fs.close(a.fd, (e) => (e ? rej(e) : res())));

  const l = await safeFs.statHandleBeneath(h, ['leak']);
  assert.equal(l.isSymbolicLink, true);
  const lst = fs.fstatSync(l.fd);
  assert.ok(lst.isSymbolicLink(), 'the fd pins the link itself');
  assert.notEqual(lst.ino, fs.statSync(path.join(outside, 'secret')).ino, 'the target was not opened');
  fs.closeSync(l.fd);

  const r = await safeFs.statHandleBeneath(h, []);
  assert.ok(fs.fstatSync(r.fd).isDirectory());
  fs.closeSync(r.fd);

  await assert.rejects(() => safeFs.statHandleBeneath(h, ['out', 'secret']), { code: 'EACCES' });
  await assert.rejects(() => safeFs.statHandleBeneath(h, ['missing']), { code: 'ENOENT' });
});

test('readdirBeneath returns {entries, truncated} with boolean flags matching readdirSync', async (t) => {
  const root = tmpRoot(t);
  const outside = outsideDir(t);
  fs.writeFileSync(path.join(outside, 'secret'), 'x');
  const h = await safeFs.openRootDir(root);
  fs.mkdirSync(path.join(root, 'd'));
  fs.mkdirSync(path.join(root, 'd', 'sub'));
  fs.writeFileSync(path.join(root, 'd', 'a.txt'), 'x');
  fs.symlinkSync(path.join(root, 'd', 'a.txt'), path.join(root, 'd', 'link'));
  fs.symlinkSync(outside, path.join(root, 'out'));

  const { entries, truncated } = await safeFs.readdirBeneath(h, ['d']);
  assert.equal(truncated, false);
  const byName = Object.fromEntries(entries.map((e) => [e.name, e]));
  assert.deepEqual(Object.keys(byName).sort(), fs.readdirSync(path.join(root, 'd')).sort());
  for (const e of entries) {
    for (const k of ['isFile', 'isDirectory', 'isSymbolicLink']) {
      assert.equal(typeof e[k], 'boolean', `${e.name}.${k} must be a boolean, not a method`);
    }
  }
  assert.deepEqual(byName['a.txt'], { name: 'a.txt', isFile: true, isDirectory: false, isSymbolicLink: false });
  assert.deepEqual(byName.sub, { name: 'sub', isFile: false, isDirectory: true, isSymbolicLink: false });
  assert.deepEqual(byName.link, { name: 'link', isFile: false, isDirectory: false, isSymbolicLink: true });

  // [] is the root itself: SafeRoot.readdir() / readdir(".").
  const top = await safeFs.readdirBeneath(h, []);
  assert.deepEqual(top.entries.map((e) => e.name).sort(), fs.readdirSync(root).sort());

  // maxEntries: at most that many, and truncated says more existed.
  const two = await safeFs.readdirBeneath(h, ['d'], 2);
  assert.equal(two.entries.length, 2);
  assert.equal(two.truncated, true);
  const exact = await safeFs.readdirBeneath(h, ['d'], 3);
  assert.equal(exact.entries.length, 3);
  assert.equal(exact.truncated, false);
  const none = await safeFs.readdirBeneath(h, ['d'], 0);
  assert.deepEqual(none, { entries: [], truncated: true });

  // An out-of-root link as the directory itself is never listed through, and
  // neither is one in a parent segment.
  await assert.rejects(() => safeFs.readdirBeneath(h, ['out']),
    (e) => ['ELOOP', 'ENOTDIR', 'EACCES'].includes(e.code));
  fs.mkdirSync(path.join(outside, 'inner'));
  await assert.rejects(() => safeFs.readdirBeneath(h, ['out', 'inner']), { code: 'EACCES' });
  await assert.rejects(() => safeFs.readdirBeneath(h, ['missing']), { code: 'ENOENT' });
  await assert.rejects(() => safeFs.readdirBeneath(h, ['d', 'a.txt']), { code: 'ENOTDIR' });
});

test('rmdirBeneath removes an empty directory and passes the caller\'s codes through', async (t) => {
  const root = tmpRoot(t);
  const outside = outsideDir(t);
  const h = await safeFs.openRootDir(root);
  fs.mkdirSync(path.join(root, 'empty'));
  fs.mkdirSync(path.join(root, 'full'));
  fs.writeFileSync(path.join(root, 'full', 'f'), 'x');
  fs.writeFileSync(path.join(root, 'file'), 'x');

  await safeFs.rmdirBeneath(h, ['empty']);
  assert.ok(!fs.existsSync(path.join(root, 'empty')));
  await assert.rejects(() => safeFs.rmdirBeneath(h, ['full']), { code: 'ENOTEMPTY' });
  await assert.rejects(() => safeFs.rmdirBeneath(h, ['gone']), { code: 'ENOENT' });
  await assert.rejects(() => safeFs.rmdirBeneath(h, ['file']), { code: 'ENOTDIR' });
  await assert.rejects(() => safeFs.rmdirBeneath(h, []), { code: 'EACCES' });

  // An out-of-root parent link is denied, and the target survives.
  fs.mkdirSync(path.join(outside, 'victim'));
  fs.symlinkSync(outside, path.join(root, 'out'));
  await assert.rejects(() => safeFs.rmdirBeneath(h, ['out', 'victim']), { code: 'EACCES' });
  assert.ok(fs.existsSync(path.join(outside, 'victim')));
  // A final symlink to an out-of-root directory is not followed.
  fs.symlinkSync(path.join(outside, 'victim'), path.join(root, 'vlink'));
  await assert.rejects(() => safeFs.rmdirBeneath(h, ['vlink']), { code: 'ENOTDIR' });
  assert.ok(fs.existsSync(path.join(outside, 'victim')));
});

test('the read-side members leak no fd on success or failure', async (t) => {
  const root = tmpRoot(t);
  const outside = outsideDir(t);
  const h = await safeFs.openRootDir(root);
  fs.mkdirSync(path.join(root, 'd'));
  fs.writeFileSync(path.join(root, 'd', 'f'), 'x');
  fs.symlinkSync(outside, path.join(root, 'out'));
  await safeFs.readdirBeneath(h, ['d']);
  await settle();
  const before = fdCount();
  for (let i = 0; i < 10; i++) {
    await safeFs.lstatBeneath(h, ['d', 'f']);
    await safeFs.lstatBeneath(h, []);
    await safeFs.statBeneath(h, ['d']);
    await safeFs.readdirBeneath(h, ['d']);
    await safeFs.readdirBeneath(h, [], 0);
    await safeFs.lstatBeneath(h, ['out', 'x']).catch(() => {});
    await safeFs.lstatBeneath(h, ['d', 'missing']).catch(() => {});
    await safeFs.readdirBeneath(h, ['out']).catch(() => {});
    await safeFs.readdirBeneath(h, ['d', 'f']).catch(() => {});
    await safeFs.statHandleBeneath(h, ['d', 'missing']).catch(() => {});
    await safeFs.statHandleBeneath(h, ['out', 'x']).catch(() => {});
    await safeFs.rmdirBeneath(h, ['d']).catch(() => {});
    const r = await safeFs.statHandleBeneath(h, ['d', 'f']);
    fs.closeSync(r.fd);
  }
  await settle();
  assert.equal(fdCount(), before);
});

// The parent is pinned, so a directory renamed out of the root mid-op still
// takes the op with it -- what must hold is that the caller is told (EACCES)
// and a listing never comes back from outside the root.
test('a directory moved out of the root mid-op is reported EACCES by the read side', async (t) => {
  const root = tmpRoot(t);
  const outside = outsideDir(t);
  const h = await safeFs.openRootDir(root);
  const d = path.join(root, 'd');
  const moved = path.join(outside, 'd');
  const restore = () => { fs.promises.readlink = REAL_READLINK; fs.renameSync(moved, d); };
  fs.mkdirSync(path.join(d, 'e'), { recursive: true });
  fs.writeFileSync(path.join(d, 'f'), 'x');

  // readlink #1 is the parent (d) check; d moves right after it.
  moveOnReadlinkCall(t, 1, d, moved);
  await assert.rejects(() => safeFs.lstatBeneath(h, ['d', 'f']), { code: 'EACCES' });
  restore();

  moveOnReadlinkCall(t, 1, d, moved);
  await assert.rejects(() => safeFs.statHandleBeneath(h, ['d', 'f']), { code: 'EACCES' });
  restore();

  // The rmdir itself lands in the moved directory (see the header of
  // safe_fs.js); the caller is told it did not happen beneath the root.
  moveOnReadlinkCall(t, 1, d, moved);
  await assert.rejects(() => safeFs.rmdirBeneath(h, ['d', 'e']), { code: 'EACCES' });
  restore();
  fs.mkdirSync(path.join(d, 'e'));

  // readdir: the listed directory's own fd is re-verified before the entries
  // are returned.
  moveOnReadlinkCall(t, 1, d, moved);
  await assert.rejects(() => safeFs.readdirBeneath(h, ['d', 'e']), { code: 'EACCES' });
  restore();
});

// --- The fd-valued root (asar 2.x/3.x) ---
test('every *Beneath op works with a numeric root', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  assert.equal(typeof h, 'number');

  await safeFs.mkdirBeneath(h, ['a', 'b'], { recursive: true });
  await safeFs.mkdirBeneath(h, ['c']);
  const fd = await safeFs.openBeneath(h, ['a', 'b', 'f.txt'], 'w', 0o600);
  fs.writeSync(fd, 'hi');
  fs.closeSync(fd);
  await safeFs.renameBeneath(h, ['a', 'b', 'f.txt'], ['a', 'g.txt']);
  assert.equal(fs.readFileSync(path.join(root, 'a', 'g.txt'), 'utf8'), 'hi');

  assert.equal(await safeFs.statBeneath(h, ['a', 'g.txt']), 'file');
  const rec = await safeFs.lstatBeneath(h, ['a', 'g.txt']);
  assert.equal(rec.size, 2);
  assert.equal((await safeFs.lstatBeneath(h, [])).ino, fs.statSync(root).ino);
  const sh = await safeFs.statHandleBeneath(h, ['a', 'g.txt']);
  assert.equal(fs.fstatSync(sh.fd).size, 2);
  fs.closeSync(sh.fd);
  const { entries } = await safeFs.readdirBeneath(h, []);
  assert.deepEqual(entries.map((e) => e.name).sort(), ['a', 'c']);

  await safeFs.unlinkBeneath(h, ['a', 'g.txt']);
  await safeFs.rmdirBeneath(h, ['c']);
  await safeFs.rmdirBeneath(h, ['a', 'b']);
  assert.deepEqual(fs.readdirSync(root).sort(), ['a']);

  // Containment is unchanged with an fd root.
  const outside = outsideDir(t);
  fs.symlinkSync(outside, path.join(root, 'out'));
  await assert.rejects(() => safeFs.openBeneath(h, ['out', 'pwned'], 'w'), { code: 'EACCES' });
  await assert.rejects(() => safeFs.readdirBeneath(h, ['..']), { code: 'EACCES' });
  assert.ok(!fs.existsSync(path.join(outside, 'pwned')));
});

test('a bogus numeric root is refused EACCES', async (t) => {
  const root = tmpRoot(t);
  fs.writeFileSync(path.join(root, 'file'), 'x');
  const denied = (r) => assert.rejects(() => safeFs.lstatBeneath(r, []), { code: 'EACCES' });

  // A closed fd.
  const closed = await safeFs.openRootDir(root);
  fs.closeSync(closed);
  await denied(closed);
  // An fd of a regular file.
  const fileFd = fs.openSync(path.join(root, 'file'), 'r');
  t.after(() => fs.closeSync(fileFd));
  await denied(fileFd);
  await assert.rejects(() => safeFs.mkdirBeneath(fileFd, ['x']), { code: 'EACCES' });
  // Not an fd at all.
  await denied(-1);
  await denied(1.5);
  await denied(2 ** 40);
  // A root directory that has since been removed.
  const gone = path.join(root, 'gone');
  fs.mkdirSync(gone);
  const g = await safeFs.openRootDir(gone);
  t.after(() => fs.closeSync(g));
  fs.rmdirSync(gone);
  await denied(g);
});

test('a root renamed elsewhere is followed to where it now lives', async (t) => {
  const parent = tmpRoot(t);
  const before = path.join(parent, 'before');
  const after = path.join(parent, 'after');
  fs.mkdirSync(before);
  const h = await safeFs.openRootDir(before);
  t.after(() => fs.closeSync(h));
  fs.renameSync(before, after);
  await safeFs.mkdirBeneath(h, ['x']);
  assert.ok(fs.existsSync(path.join(after, 'x')));
  assert.ok(!fs.existsSync(before));
});

test('the legacy { __safeRoot } object root still works', async (t) => {
  const root = tmpRoot(t);
  const h = { __safeRoot: root, close: async () => {} };
  await safeFs.mkdirBeneath(h, ['d']);
  const fd = await safeFs.openBeneath(h, ['d', 'f'], 'w');
  fs.closeSync(fd);
  assert.equal(await safeFs.statBeneath(h, ['d', 'f']), 'file');
  assert.deepEqual((await safeFs.readdirBeneath(h, ['d'])).entries.map((e) => e.name), ['f']);
  await safeFs.unlinkBeneath(h, ['d', 'f']);
  await safeFs.rmdirBeneath(h, ['d']);
  assert.deepEqual(fs.readdirSync(root), []);
});

// Mirrors the bundle's Dxe(): open the parent as a root, open the leaf
// beneath it O_RDONLY|O_DIRECTORY, close the parent, and use THAT fd as the
// root of every later call; the caller closes it on dispose.
test('an openBeneath(O_DIRECTORY) fd serves as a root, as the bundle\'s Dxe uses it', async (t) => {
  const parent = tmpRoot(t);
  const leaf = path.join(parent, 'ws');
  fs.mkdirSync(leaf);
  fs.writeFileSync(path.join(leaf, 'f'), 'abc');

  const p = await safeFs.openRootDir(parent);
  let r;
  try {
    r = await safeFs.openBeneath(p, ['ws'], fs.constants.O_RDONLY | fs.constants.O_DIRECTORY, 0);
  } finally {
    await new Promise((res) => fs.close(p, () => res()));
  }
  assert.ok(Number.isInteger(r));

  const top = await safeFs.lstatBeneath(r, []);
  assert.equal(top.ino, fs.statSync(leaf).ino);
  assert.deepEqual((await safeFs.readdirBeneath(r, [])).entries.map((e) => e.name), ['f']);
  assert.equal((await safeFs.lstatBeneath(r, ['f'])).size, 3);
  await assert.rejects(() => safeFs.lstatBeneath(r, ['..', 'ws']), { code: 'EACCES' });
  fs.closeSync(r);
});

// --- asar 5.x: renameBeneathOntoFreeName / linkBeneath (no-clobber) ---
//
// The docs/projects import lands each temp file with renameOntoFreeName and
// reads EEXIST as "taken", ENOENT as "the temp file vanished"; the branch copy
// links a copied temp into place and ignores EEXIST. Neither may ever replace
// an existing destination.

test('renameBeneathOntoFreeName moves the file when the name is free', async (t) => {
  const root = tmpRoot(t);
  fs.mkdirSync(path.join(root, 'd'));
  fs.writeFileSync(path.join(root, 'd', '.tmp'), 'new');
  const ino = fs.statSync(path.join(root, 'd', '.tmp')).ino;
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  assert.equal(await safeFs.renameBeneathOntoFreeName(h, ['d', '.tmp'], ['d', 'final.md']), undefined);
  assert.ok(!fs.existsSync(path.join(root, 'd', '.tmp')));
  const st = fs.statSync(path.join(root, 'd', 'final.md'));
  assert.equal(st.ino, ino);
  assert.equal(st.nlink, 1);
  assert.equal(fs.readFileSync(path.join(root, 'd', 'final.md'), 'utf8'), 'new');
});

test('renameBeneathOntoFreeName fails EEXIST and leaves both files untouched when taken', async (t) => {
  const root = tmpRoot(t);
  fs.writeFileSync(path.join(root, '.tmp'), 'new');
  fs.writeFileSync(path.join(root, 'final'), 'user');
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  await assert.rejects(() => safeFs.renameBeneathOntoFreeName(h, ['.tmp'], ['final']), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(path.join(root, 'final'), 'utf8'), 'user');
  assert.equal(fs.readFileSync(path.join(root, '.tmp'), 'utf8'), 'new');
  assert.equal(fs.statSync(path.join(root, '.tmp')).nlink, 1);
  // Same name on both sides is taken, too.
  await assert.rejects(() => safeFs.renameBeneathOntoFreeName(h, ['.tmp'], ['.tmp']), { code: 'EEXIST' });
});

test('renameBeneathOntoFreeName: a symlink at the destination is a taken name, never followed', async (t) => {
  const root = tmpRoot(t);
  const outside = tmpRoot(t);
  fs.writeFileSync(path.join(root, '.tmp'), 'new');
  fs.symlinkSync(path.join(outside, 'victim'), path.join(root, 'dangling'));
  fs.writeFileSync(path.join(outside, 'real'), 'outside');
  fs.symlinkSync(path.join(outside, 'real'), path.join(root, 'out'));
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  await assert.rejects(() => safeFs.renameBeneathOntoFreeName(h, ['.tmp'], ['dangling']), { code: 'EEXIST' });
  await assert.rejects(() => safeFs.renameBeneathOntoFreeName(h, ['.tmp'], ['out']), { code: 'EEXIST' });
  assert.ok(!fs.existsSync(path.join(outside, 'victim')), 'nothing created outside');
  assert.equal(fs.readFileSync(path.join(outside, 'real'), 'utf8'), 'outside');
  assert.ok(fs.lstatSync(path.join(root, 'dangling')).isSymbolicLink());
  assert.ok(fs.lstatSync(path.join(root, 'out')).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(root, '.tmp'), 'utf8'), 'new');
});

test('renameBeneathOntoFreeName: missing source is ENOENT; escapes and the root are refused', async (t) => {
  const root = tmpRoot(t);
  const outside = tmpRoot(t);
  fs.writeFileSync(path.join(root, 'f'), 'x');
  fs.symlinkSync(outside, path.join(root, 'link'));
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  await assert.rejects(() => safeFs.renameBeneathOntoFreeName(h, ['nope'], ['g']), { code: 'ENOENT' });
  await assert.rejects(() => safeFs.renameBeneathOntoFreeName(h, ['f'], ['..', 'g']), { code: 'EACCES' });
  await assert.rejects(() => safeFs.renameBeneathOntoFreeName(h, ['f'], ['a/b']), { code: 'EACCES' });
  await assert.rejects(() => safeFs.renameBeneathOntoFreeName(h, ['f'], ['link', 'g']), { code: 'EACCES' });
  await assert.rejects(() => safeFs.renameBeneathOntoFreeName(h, [], ['g']), { code: 'EACCES' });
  await assert.rejects(() => safeFs.renameBeneathOntoFreeName(h, ['f'], []), { code: 'EACCES' });
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(fs.readFileSync(path.join(root, 'f'), 'utf8'), 'x');
});

test('renameBeneathOntoFreeName moves a symlink source as the link itself', async (t) => {
  const root = tmpRoot(t);
  const outside = tmpRoot(t);
  fs.writeFileSync(path.join(outside, 'secret'), 's');
  fs.symlinkSync(path.join(outside, 'secret'), path.join(root, 'l'));
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  await safeFs.renameBeneathOntoFreeName(h, ['l'], ['m']);
  assert.ok(!fs.existsSync(path.join(root, 'l')) && !fs.lstatSync(path.join(root, 'm')).isFile());
  assert.ok(fs.lstatSync(path.join(root, 'm')).isSymbolicLink());
  assert.equal(fs.statSync(path.join(outside, 'secret')).nlink, 1, 'outside file never linked');
});

test('renameBeneathOntoFreeName renames a directory onto a free name, refuses a taken one', async (t) => {
  const root = tmpRoot(t);
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'f'), 'x');
  fs.mkdirSync(path.join(root, 'empty'));
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  await assert.rejects(() => safeFs.renameBeneathOntoFreeName(h, ['src'], ['empty']), { code: 'EEXIST' });
  assert.ok(fs.existsSync(path.join(root, 'src', 'f')));
  assert.ok(fs.existsSync(path.join(root, 'empty')));
  await safeFs.renameBeneathOntoFreeName(h, ['src'], ['dst']);
  assert.equal(fs.readFileSync(path.join(root, 'dst', 'f'), 'utf8'), 'x');
  assert.ok(!fs.existsSync(path.join(root, 'src')));
});

test('renameBeneathOntoFreeName works through a legacy root object and in subdirectories', async (t) => {
  const root = tmpRoot(t);
  fs.mkdirSync(path.join(root, 'a'));
  fs.mkdirSync(path.join(root, 'b'));
  fs.writeFileSync(path.join(root, 'a', 'f'), 'x');
  const h = { __safeRoot: root, close: async () => {} };
  await safeFs.renameBeneathOntoFreeName(h, ['a', 'f'], ['b', 'g']);
  assert.deepEqual(fs.readdirSync(path.join(root, 'a')), []);
  assert.equal(fs.readFileSync(path.join(root, 'b', 'g'), 'utf8'), 'x');
});

test('linkBeneath creates a second name for the same inode; EEXIST when taken', async (t) => {
  const root = tmpRoot(t);
  fs.mkdirSync(path.join(root, 'd'));
  fs.writeFileSync(path.join(root, 'd', 'tmp'), 'copy');
  fs.writeFileSync(path.join(root, 'd', 'taken'), 'user');
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  assert.equal(await safeFs.linkBeneath(h, ['d', 'tmp'], ['d', 'final']), undefined);
  const a = fs.statSync(path.join(root, 'd', 'tmp'));
  const b = fs.statSync(path.join(root, 'd', 'final'));
  assert.equal(a.ino, b.ino);
  assert.equal(b.nlink, 2);
  await assert.rejects(() => safeFs.linkBeneath(h, ['d', 'tmp'], ['d', 'taken']), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(path.join(root, 'd', 'taken'), 'utf8'), 'user');
  await assert.rejects(() => safeFs.linkBeneath(h, ['d', 'nope'], ['d', 'x']), { code: 'ENOENT' });
});

test('linkBeneath does not follow a symlink source and refuses escapes', async (t) => {
  const root = tmpRoot(t);
  const outside = tmpRoot(t);
  fs.writeFileSync(path.join(outside, 'secret'), 's');
  fs.symlinkSync(path.join(outside, 'secret'), path.join(root, 'l'));
  fs.writeFileSync(path.join(root, 'f'), 'x');
  fs.symlinkSync(outside, path.join(root, 'dirlink'));
  fs.symlinkSync(path.join(outside, 'victim'), path.join(root, 'dangling'));
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  await safeFs.linkBeneath(h, ['l'], ['l2']);
  assert.ok(fs.lstatSync(path.join(root, 'l2')).isSymbolicLink(), 'the link itself is linked');
  assert.equal(fs.statSync(path.join(outside, 'secret')).nlink, 1, 'outside file never linked');
  await assert.rejects(() => safeFs.linkBeneath(h, ['f'], ['dirlink', 'g']), { code: 'EACCES' });
  await assert.rejects(() => safeFs.linkBeneath(h, ['f'], ['..', 'g']), { code: 'EACCES' });
  await assert.rejects(() => safeFs.linkBeneath(h, ['f'], ['dangling']), { code: 'EEXIST' });
  await assert.rejects(() => safeFs.linkBeneath(h, [], ['g']), { code: 'EACCES' });
  assert.deepEqual(fs.readdirSync(outside).sort(), ['secret']);
});

// --- asar 19.x: verifyLeafBeneath / symlinkBeneath / mountsInMacFolder /
// anyProcessRunsFrom. verifyLeafBeneath mirrors the bundle's own win32 check
// (RLe): the caller parses "EMLINK: <token>", so the exact messages matter.

async function openExisting(h, segs) {
  return safeFs.openBeneath(h, segs, fs.constants.O_RDWR, 0);
}

test('verifyLeafBeneath resolves for the single-named file the fd was opened as', async (t) => {
  const root = tmpRoot(t);
  fs.mkdirSync(path.join(root, 'd'));
  fs.writeFileSync(path.join(root, 'd', 'f'), 'x');
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  const fd = await openExisting(h, ['d', 'f']);
  t.after(() => fs.closeSync(fd));
  const p = safeFs.verifyLeafBeneath(h, ['d', 'f'], fd);
  assert.ok(p instanceof Promise, 'returns a Promise');
  assert.equal(await p, undefined);
  // The caller's fd is left open and usable.
  assert.equal(fs.fstatSync(fd).isFile(), true);
  // A legacy root object works too.
  assert.equal(await safeFs.verifyLeafBeneath({ __safeRoot: root }, ['d', 'f'], fd), undefined);
});

test('verifyLeafBeneath refuses a hard-linked file as EMLINK handle-links:N', async (t) => {
  const root = tmpRoot(t);
  fs.writeFileSync(path.join(root, 'f'), 'x');
  fs.linkSync(path.join(root, 'f'), path.join(root, 'other'));
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  const fd = await openExisting(h, ['f']);
  t.after(() => fs.closeSync(fd));
  const p = safeFs.verifyLeafBeneath(h, ['f'], fd);
  assert.ok(p instanceof Promise);
  await assert.rejects(p, { code: 'EMLINK', message: 'EMLINK: handle-links:2' });
});

test('verifyLeafBeneath: a different file now at the name is EMLINK name-other', async (t) => {
  const root = tmpRoot(t);
  fs.writeFileSync(path.join(root, 'f'), 'mine');
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  const fd = await openExisting(h, ['f']);
  t.after(() => fs.closeSync(fd));
  // The opened file keeps a name (aside), and a new file takes its old one.
  fs.renameSync(path.join(root, 'f'), path.join(root, 'aside'));
  fs.writeFileSync(path.join(root, 'f'), 'theirs');
  await assert.rejects(() => safeFs.verifyLeafBeneath(h, ['f'], fd),
    { code: 'EMLINK', message: 'EMLINK: name-other' });
});

test('verifyLeafBeneath: a file renamed over after the open (nlink 0) passes, as in RLe', async (t) => {
  const root = tmpRoot(t);
  fs.writeFileSync(path.join(root, 'f'), 'old');
  fs.writeFileSync(path.join(root, 'new'), 'new');
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  const fd = await openExisting(h, ['f']);
  t.after(() => fs.closeSync(fd));
  fs.renameSync(path.join(root, 'new'), path.join(root, 'f'));
  assert.equal(fs.fstatSync(fd).nlink, 0);
  assert.equal(await safeFs.verifyLeafBeneath(h, ['f'], fd), undefined);
  // Deleted outright: also passes.
  fs.writeFileSync(path.join(root, 'g'), 'g');
  const fd2 = await openExisting(h, ['g']);
  t.after(() => fs.closeSync(fd2));
  fs.unlinkSync(path.join(root, 'g'));
  assert.equal(await safeFs.verifyLeafBeneath(h, ['g'], fd2), undefined);
});

test('verifyLeafBeneath: moved away with nothing at the name is EMLINK name-gone', async (t) => {
  const root = tmpRoot(t);
  fs.mkdirSync(path.join(root, 'd'));
  fs.writeFileSync(path.join(root, 'd', 'f'), 'x');
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  const fd = await openExisting(h, ['d', 'f']);
  t.after(() => fs.closeSync(fd));
  fs.renameSync(path.join(root, 'd', 'f'), path.join(root, 'moved'));
  await assert.rejects(() => safeFs.verifyLeafBeneath(h, ['d', 'f'], fd),
    { code: 'EMLINK', message: 'EMLINK: name-gone' });
  // A parent swapped for a file (ENOTDIR on lookup) is name-gone too, never ENOTDIR.
  fs.rmdirSync(path.join(root, 'd'));
  fs.writeFileSync(path.join(root, 'd'), 'not a dir');
  await assert.rejects(() => safeFs.verifyLeafBeneath(h, ['d', 'f'], fd),
    { code: 'EMLINK', message: 'EMLINK: name-gone' });
});

test('verifyLeafBeneath: a symlink leaf (openBeneath followed it) is EMLINK name-not-regular', async (t) => {
  const root = tmpRoot(t);
  fs.writeFileSync(path.join(root, 'real'), 'x');
  fs.symlinkSync('real', path.join(root, 'link'));
  fs.mkdirSync(path.join(root, 'dir'));
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  const fd = await openExisting(h, ['link']);
  t.after(() => fs.closeSync(fd));
  assert.equal(fs.fstatSync(fd).ino, fs.statSync(path.join(root, 'real')).ino, 'opened through the link');
  await assert.rejects(() => safeFs.verifyLeafBeneath(h, ['link'], fd),
    { code: 'EMLINK', message: 'EMLINK: name-not-regular' });
  // A directory at the name is not a regular file either.
  const fdReal = await openExisting(h, ['real']);
  t.after(() => fs.closeSync(fdReal));
  await assert.rejects(() => safeFs.verifyLeafBeneath(h, ['dir'], fdReal),
    { code: 'EMLINK', message: 'EMLINK: name-not-regular' });
});

test('verifyLeafBeneath: a link added after the open is caught by the handle check', async (t) => {
  // (The separate name-links:N branch is only reachable in the window between
  // the handle's fstat and the name's lookup, so it is not tested directly.)
  const root = tmpRoot(t);
  fs.writeFileSync(path.join(root, 'f'), 'x');
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  const fd = await openExisting(h, ['f']);
  t.after(() => fs.closeSync(fd));
  fs.linkSync(path.join(root, 'f'), path.join(root, 'later'));
  await assert.rejects(() => safeFs.verifyLeafBeneath(h, ['f'], fd),
    { code: 'EMLINK', message: 'EMLINK: handle-links:2' });
});

test('verifyLeafBeneath passes a directory fd and refuses an escape with EACCES', async (t) => {
  const root = tmpRoot(t);
  const outside = tmpRoot(t);
  fs.mkdirSync(path.join(root, 'sub'));
  fs.writeFileSync(path.join(outside, 'f'), 'x');
  fs.writeFileSync(path.join(root, 'f'), 'x');
  fs.symlinkSync(outside, path.join(root, 'out'));
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  const dfd = await safeFs.openBeneath(h, ['sub'], fs.constants.O_RDONLY | fs.constants.O_DIRECTORY, 0);
  t.after(() => fs.closeSync(dfd));
  assert.equal(await safeFs.verifyLeafBeneath(h, ['sub'], dfd), undefined);
  const fd = await openExisting(h, ['f']);
  t.after(() => fs.closeSync(fd));
  await assert.rejects(() => safeFs.verifyLeafBeneath(h, ['out', 'f'], fd), { code: 'EACCES' });
  await assert.rejects(() => safeFs.verifyLeafBeneath(h, ['..', 'f'], fd), { code: 'EACCES' });
  // A closed / bogus fd rejects (it is never treated as a pass).
  await assert.rejects(() => safeFs.verifyLeafBeneath(h, ['f'], 0x7ffffff0), { code: 'EBADF' });
});

test('symlinkBeneath creates a link holding the target verbatim; returns a Promise', async (t) => {
  const root = tmpRoot(t);
  fs.mkdirSync(path.join(root, 'nm'));
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  const p = safeFs.symlinkBeneath(h, ['nm', 'pkg'], '../../store/pkg');
  assert.ok(p instanceof Promise);
  assert.equal(await p, undefined);
  assert.ok(fs.lstatSync(path.join(root, 'nm', 'pkg')).isSymbolicLink());
  assert.equal(fs.readlinkSync(path.join(root, 'nm', 'pkg')), '../../store/pkg', 'stored, not resolved');
  // An absolute target is content too (the caller vets targets itself).
  await safeFs.symlinkBeneath(h, ['abs'], '/etc/hostname');
  assert.equal(fs.readlinkSync(path.join(root, 'abs')), '/etc/hostname');
  await safeFs.symlinkBeneath({ __safeRoot: root }, ['legacy'], 'x');
  assert.equal(fs.readlinkSync(path.join(root, 'legacy')), 'x');
});

test('symlinkBeneath fails EEXIST on a taken name, never following or replacing it', async (t) => {
  const root = tmpRoot(t);
  const outside = tmpRoot(t);
  fs.writeFileSync(path.join(root, 'file'), 'user');
  fs.symlinkSync(path.join(outside, 'victim'), path.join(root, 'dangling'));
  fs.symlinkSync(outside, path.join(root, 'escaping'));
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  await assert.rejects(() => safeFs.symlinkBeneath(h, ['file'], 'x'), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(path.join(root, 'file'), 'utf8'), 'user');
  await assert.rejects(() => safeFs.symlinkBeneath(h, ['dangling'], 'x'), { code: 'EEXIST' });
  await assert.rejects(() => safeFs.symlinkBeneath(h, ['escaping'], 'x'), { code: 'EEXIST' });
  assert.equal(fs.readlinkSync(path.join(root, 'escaping')), outside);
  await assert.rejects(() => safeFs.symlinkBeneath(h, [], 'x'), { code: 'EEXIST' });
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('symlinkBeneath refuses escapes and a bad target', async (t) => {
  const root = tmpRoot(t);
  const outside = tmpRoot(t);
  fs.symlinkSync(outside, path.join(root, 'out'));
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  await assert.rejects(() => safeFs.symlinkBeneath(h, ['out', 'l'], 'x'), { code: 'EACCES' });
  await assert.rejects(() => safeFs.symlinkBeneath(h, ['..', 'l'], 'x'), { code: 'EACCES' });
  await assert.rejects(() => safeFs.symlinkBeneath(h, ['a/b'], 'x'), { code: 'EACCES' });
  await assert.rejects(() => safeFs.symlinkBeneath(h, ['l'], ''), { code: 'EINVAL' });
  await assert.rejects(() => safeFs.symlinkBeneath(h, ['l'], 'a\0b'), { code: 'EINVAL' });
  await assert.rejects(() => safeFs.symlinkBeneath(h, ['l'], undefined), { code: 'EINVAL' });
  await assert.rejects(() => safeFs.symlinkBeneath(h, ['missing', 'l'], 'x'), { code: 'ENOENT' });
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.deepEqual(fs.readdirSync(root), ['out']);
});

test('mountsInMacFolder is synchronous and lists mount points at or beneath the path', (t) => {
  const root = tmpRoot(t);
  const all = safeFs.mountsInMacFolder('/');
  assert.ok(Array.isArray(all), 'a plain array, not a Promise');
  assert.ok(all.includes('/'));
  assert.ok(all.includes('/proc'));
  const proc = safeFs.mountsInMacFolder('/proc');
  assert.ok(proc.includes('/proc'), 'the folder itself counts');
  assert.ok(proc.every((m) => m === '/proc' || m.startsWith('/proc/')));
  assert.ok(!safeFs.mountsInMacFolder('/proc/').includes('/'), 'never an ancestor');
  assert.deepEqual(safeFs.mountsInMacFolder(root), []);
  // Doubt is null (the caller then refuses the delete), never [].
  assert.equal(safeFs.mountsInMacFolder('relative/dir'), null);
  assert.equal(safeFs.mountsInMacFolder(undefined), null);
});

test('anyProcessRunsFrom always answers true (keep the folder), as a Promise', async () => {
  const p = safeFs.anyProcessRunsFrom('/nonexistent/claude-code/2.1.0', 'claude');
  assert.ok(p instanceof Promise);
  assert.equal(await p, true);
  assert.equal(await safeFs.anyProcessRunsFrom(), true);
});

test('unlinkBeneath removes a final symlink that points out of the root, not its target', async (t) => {
  const os = require('os');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'sfs-out-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sfs-root-'));
  t.after(() => { fs.rmSync(outside, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'x');
  fs.symlinkSync(path.join(outside, 'keep.txt'), path.join(root, 'link'));
  const safeFs = require('../../../stubs/@ant/claude-native/safe_fs.js');
  const fd = await safeFs.openRootDir(root);
  t.after(() => { try { fs.closeSync(fd); } catch (_) {} });
  await safeFs.unlinkBeneath(fd, ['link']);
  assert.equal(fs.existsSync(path.join(root, 'link')), false);
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'x');
});

test('mountsInMacFolder matches mounts beneath a folder reached through a symlink', (t) => {
  const os = require('os');
  const safeFs = require('../../../stubs/@ant/claude-native/safe_fs.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sfs-mnt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const link = path.join(dir, 'proc-link');
  fs.symlinkSync('/proc', link);
  // /proc is a mount point; reached through the link, it must still be listed.
  assert.ok(safeFs.mountsInMacFolder(link).includes('/proc'));
  assert.deepEqual(safeFs.mountsInMacFolder(path.join(dir, 'missing')), []);
});

// --- review fixes: a "/" root travels through no link; Darwin O_SEARCH; fileOnly ---

// The bundle opens "/" as the root and openBeneath()s every component of a
// path, mapping ELOOP / ENOTDIR to "symlink encountered": it relies on the
// native side refusing ANY link on the way. Beneath "/" every link is "in the
// root", so the in-root-links-are-followed rule must not apply there.
function slashRootFixture(t) {
  const root = tmpRoot(t);
  fs.mkdirSync(path.join(root, 'secret'));
  fs.writeFileSync(path.join(root, 'secret', 'id'), 'private key');
  fs.mkdirSync(path.join(root, 'a'));
  fs.symlinkSync('../secret', path.join(root, 'a', 'lnk')); // intermediate link
  fs.symlinkSync('secret/id', path.join(root, 'flnk'));     // final link
  return { root, segs: root.split('/').filter(Boolean) };
}

async function openSlash(t) {
  const h = await safeFs.openRootDir('/');
  t.after(() => { try { fs.closeSync(h); } catch (_) {} });
  return h;
}

test('a "/" root refuses openBeneath through a symlinked intermediate directory (ELOOP)', async (t) => {
  const { root, segs } = slashRootFixture(t);
  const h = await openSlash(t);
  await assert.rejects(() => safeFs.openBeneath(h, [...segs, 'a', 'lnk', 'id'], 'r'), { code: 'ELOOP' });
  await assert.rejects(() => safeFs.openBeneath(h, [...segs, 'a', 'lnk', 'new'], 'wx'), { code: 'ELOOP' });
  assert.equal(fs.existsSync(path.join(root, 'secret', 'new')), false, 'nothing created through the link');
});

test('a "/" root refuses unlinkBeneath and mkdirBeneath through a symlinked intermediate directory', async (t) => {
  const { root, segs } = slashRootFixture(t);
  const h = await openSlash(t);
  await assert.rejects(() => safeFs.unlinkBeneath(h, [...segs, 'a', 'lnk', 'id']), { code: 'ELOOP' });
  assert.equal(fs.readFileSync(path.join(root, 'secret', 'id'), 'utf8'), 'private key', 'not deleted');
  await assert.rejects(() => safeFs.mkdirBeneath(h, [...segs, 'a', 'lnk', 'made'], { recursive: true }),
    { code: 'ELOOP' });
  assert.equal(fs.existsSync(path.join(root, 'secret', 'made')), false, 'mkdir -p did not follow the link');
  await assert.rejects(() => safeFs.lstatBeneath(h, [...segs, 'a', 'lnk', 'id']), { code: 'ELOOP' });
});

test('a "/" root refuses a final symlink in openBeneath instead of re-opening its target', async (t) => {
  const { segs } = slashRootFixture(t);
  const h = await openSlash(t);
  await assert.rejects(() => safeFs.openBeneath(h, [...segs, 'flnk'], 'r'),
    (e) => e.code === 'ELOOP' || e.code === 'ENOTDIR');
  await assert.rejects(
    () => safeFs.openBeneath(h, [...segs, 'a', 'lnk'], fs.constants.O_RDONLY | fs.constants.O_DIRECTORY, 0),
    (e) => e.code === 'ELOOP' || e.code === 'ENOTDIR');
  // statBeneath still answers "symlink" for the link itself (the probe's question).
  assert.equal(await safeFs.statBeneath(h, [...segs, 'flnk']), 'symlink');
});

test('a "/" root still opens, lists and removes along a plain path', async (t) => {
  const { root, segs } = slashRootFixture(t);
  const h = await openSlash(t);
  const fd = await safeFs.openBeneath(h, [...segs, 'secret', 'id'], 'r');
  assert.equal(fs.readFileSync(fd, 'utf8'), 'private key');
  fs.closeSync(fd);
  await safeFs.mkdirBeneath(h, [...segs, 'secret', 'x', 'y'], { recursive: true });
  assert.ok(fs.statSync(path.join(root, 'secret', 'x', 'y')).isDirectory());
  await safeFs.unlinkBeneath(h, [...segs, 'flnk']);
  assert.equal(fs.existsSync(path.join(root, 'flnk')), false);
  assert.ok(fs.existsSync(path.join(root, 'secret', 'id')), 'the link, not its target, was removed');
});

test('a non-"/" root still follows an in-root intermediate and final symlink', async (t) => {
  const { root } = slashRootFixture(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => { try { fs.closeSync(h); } catch (_) {} });
  for (const segs of [['a', 'lnk', 'id'], ['flnk']]) {
    const fd = await safeFs.openBeneath(h, segs, 'r');
    assert.equal(fs.readFileSync(fd, 'utf8'), 'private key', segs.join('/'));
    fs.closeSync(fd);
  }
});

// 19.x opens a traverse-only root with the hard-coded Darwin O_SEARCH flag
// (1074790400 = 0x40100000). On Linux that number has no O_DIRECTORY bit.
const DARWIN_O_SEARCH = 1074790400;

test('Darwin O_SEARCH on a regular file fails ENOTDIR, not opens it', async (t) => {
  const root = tmpRoot(t);
  fs.writeFileSync(path.join(root, 'f'), 'x');
  fs.symlinkSync('d', path.join(root, 'dl'));
  fs.mkdirSync(path.join(root, 'd'));
  const h = await safeFs.openRootDir(root);
  t.after(() => { try { fs.closeSync(h); } catch (_) {} });
  await assert.rejects(() => safeFs.openBeneath(h, ['f'], DARWIN_O_SEARCH, 0), { code: 'ENOTDIR' });
  await assert.rejects(() => safeFs.openBeneath(h, ['dl'], DARWIN_O_SEARCH, 0),
    (e) => e.code === 'ENOTDIR' || e.code === 'ELOOP');
});

test('Darwin O_SEARCH on a directory gives a directory fd that serves as a root', async (t) => {
  const root = tmpRoot(t);
  fs.mkdirSync(path.join(root, 'd'));
  fs.writeFileSync(path.join(root, 'd', 'child'), 'abc');
  const h = await safeFs.openRootDir(root);
  t.after(() => { try { fs.closeSync(h); } catch (_) {} });
  const fd = await safeFs.openBeneath(h, ['d'], DARWIN_O_SEARCH, 0);
  t.after(() => { try { fs.closeSync(fd); } catch (_) {} });
  assert.ok(fs.fstatSync(fd).isDirectory());
  assert.equal((await safeFs.lstatBeneath(fd, ['child'])).size, 3);
  const c = await safeFs.openBeneath(fd, ['child'], 'r');
  assert.equal(fs.readFileSync(c, 'utf8'), 'abc');
  fs.closeSync(c);
});

test('Darwin O_SEARCH opens a search-only (0300) directory', { skip: process.getuid && process.getuid() === 0 ? 'root ignores modes' : false }, async (t) => {
  const root = tmpRoot(t);
  const d = path.join(root, 'dropbox');
  fs.mkdirSync(d);
  fs.chmodSync(d, 0o300);
  const h = await safeFs.openRootDir(root);
  t.after(() => { try { fs.closeSync(h); } catch (_) {} });
  // Restored here, not in t.after: tmpRoot's cleanup hook runs first.
  try {
    const fd = await safeFs.openBeneath(h, ['dropbox'], DARWIN_O_SEARCH, 0);
    assert.ok(fs.fstatSync(fd).isDirectory());
    fs.closeSync(fd);
  } finally {
    fs.chmodSync(d, 0o700);
  }
});

// renameBeneath's 4th argument (19.x SafeRoot.rename(..., { fileOnly })): the
// source must be a regular file, unfollowed, or the rename is EFTYPE.
test('renameBeneath with fileOnly refuses a symlink or directory source as EFTYPE, renaming nothing', async (t) => {
  const root = tmpRoot(t);
  const outside = outsideDir(t);
  fs.writeFileSync(path.join(root, 'f'), 'x');
  fs.symlinkSync('f', path.join(root, 'inlink'));
  fs.symlinkSync(path.join(outside), path.join(root, 'outlink'));
  fs.mkdirSync(path.join(root, 'dir'));
  const h = await safeFs.openRootDir(root);
  t.after(() => { try { fs.closeSync(h); } catch (_) {} });
  for (const src of ['inlink', 'outlink', 'dir']) {
    await assert.rejects(() => safeFs.renameBeneath(h, [src], ['dst'], true), { code: 'EFTYPE' }, src);
    assert.ok(fs.lstatSync(path.join(root, src)), src + ' is still there');
    assert.equal(fs.existsSync(path.join(root, 'dst')), false, src + ' was not renamed');
  }
  assert.ok(fs.lstatSync(path.join(root, 'inlink')).isSymbolicLink());
  await assert.rejects(() => safeFs.renameBeneath(h, ['missing'], ['dst'], true), { code: 'ENOENT' });
});

test('renameBeneath with fileOnly renames a regular file; without it, links and dirs still rename', async (t) => {
  const root = tmpRoot(t);
  fs.writeFileSync(path.join(root, 'f'), 'x');
  fs.symlinkSync('f2', path.join(root, 'inlink'));
  fs.mkdirSync(path.join(root, 'dir'));
  const h = await safeFs.openRootDir(root);
  t.after(() => { try { fs.closeSync(h); } catch (_) {} });
  await safeFs.renameBeneath(h, ['f'], ['f2'], true);
  assert.equal(fs.readFileSync(path.join(root, 'f2'), 'utf8'), 'x');
  await safeFs.renameBeneath(h, ['inlink'], ['inlink2']);
  assert.ok(fs.lstatSync(path.join(root, 'inlink2')).isSymbolicLink());
  await safeFs.renameBeneath(h, ['dir'], ['dir2'], false);
  assert.ok(fs.statSync(path.join(root, 'dir2')).isDirectory());
});
