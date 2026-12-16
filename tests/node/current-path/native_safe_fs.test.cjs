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

test('openRootDir returns a directory fd; rejects missing dir and files', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  assert.equal(typeof h, 'number');
  assert.ok(fs.fstatSync(h).isDirectory());
  assert.equal(fs.readlinkSync('/proc/self/fd/' + h), fs.realpathSync(root));
  fs.closeSync(h);

  await assert.rejects(() => safeFs.openRootDir(path.join(root, 'nope')), { code: 'ENOENT' });
  const f = path.join(root, 'file');
  fs.writeFileSync(f, 'x');
  await assert.rejects(() => safeFs.openRootDir(f), { code: 'ENOTDIR' });
  await assert.rejects(() => safeFs.openRootDir('relative/path'), { code: 'EINVAL' });
});
test('ops accept an fd root', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));

  await safeFs.mkdirBeneath(h, ['a'], { recursive: true });
  const fd = await safeFs.openBeneath(h, ['a', 'f'], 'w', 0o600);
  fs.writeSync(fd, Buffer.from('hi'), 0, 2, 0);
  fs.closeSync(fd);
  assert.equal(fs.readFileSync(path.join(root, 'a', 'f'), 'utf8'), 'hi');
});
test('a legacy {__safeRoot} object is still accepted', async (t) => {
  const root = tmpRoot(t);
  await safeFs.mkdirBeneath({ __safeRoot: root }, ['legacy'], { recursive: true });
  assert.ok(fs.statSync(path.join(root, 'legacy')).isDirectory());
});
test('a closed root fd is refused, even when its number is reused', async (t) => {
  const root = tmpRoot(t);
  const victim = path.join(root, 'x');
  fs.writeFileSync(victim, 'keep');
  const h = await safeFs.openRootDir(root);
  fs.closeSync(h);

  // The lowest free fd number is handed out next, so this unrelated regular
  // file normally takes over the number of the closed root.
  const other = path.join(tmpRoot(t), 'other');
  fs.writeFileSync(other, 'data');
  const reused = fs.openSync(other, 'r');
  t.after(() => fs.closeSync(reused));

  await assert.rejects(() => safeFs.unlinkBeneath(h, ['x']), { code: 'EACCES' });
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep');
  assert.equal(fs.readFileSync(other, 'utf8'), 'data');
});
test('invalid or deleted root handles are refused with EACCES', async (t) => {
  for (const bad of [-1, 1.5, NaN, null, undefined, 'x']) {
    await assert.rejects(() => safeFs.unlinkBeneath(bad, ['x']), { code: 'EACCES' });
  }
  const root = tmpRoot(t);
  const gone = path.join(root, 'gone');
  fs.mkdirSync(gone);
  const h = await safeFs.openRootDir(gone);
  t.after(() => fs.closeSync(h));
  fs.rmdirSync(gone);
  await assert.rejects(() => safeFs.mkdirBeneath(h, ['a'], { recursive: true }), { code: 'EACCES' });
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

test('mkdirBeneath with a numeric mode creates mode 0700', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  // The 19.x bundle passes the bare number 448 (0o700) and loops for recursive itself.
  await safeFs.mkdirBeneath(h, ['d'], 448);
  assert.equal(fs.statSync(path.join(root, 'd')).mode & 0o777, 0o700);
});

test('unlinkBeneath ignores a third argument', async (t) => {
  const root = tmpRoot(t);
  fs.writeFileSync(path.join(root, 'f'), 'x');
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  // ignoreReadOnly is a Windows read-only-attribute switch; meaningless here.
  await safeFs.unlinkBeneath(h, ['f'], true);
  assert.equal(fs.existsSync(path.join(root, 'f')), false);
});

test('renameBeneath fileOnly refuses a directory with EFTYPE', async (t) => {
  const root = tmpRoot(t);
  fs.mkdirSync(path.join(root, 'd'));
  fs.writeFileSync(path.join(root, 'f'), 'x');
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  await assert.rejects(() => safeFs.renameBeneath(h, ['d'], ['d2'], true), { code: 'EFTYPE' });
  assert.ok(fs.existsSync(path.join(root, 'd')));
  assert.equal(fs.existsSync(path.join(root, 'd2')), false);
  // A regular file passes the fileOnly check, and without fileOnly a directory still renames.
  await safeFs.renameBeneath(h, ['f'], ['f2'], true);
  assert.ok(fs.existsSync(path.join(root, 'f2')));
  await safeFs.renameBeneath(h, ['d'], ['d2']);
  assert.ok(fs.existsSync(path.join(root, 'd2')));
});

test('openBeneath maps macOS O_SEARCH to a directory fd', async (t) => {
  const root = tmpRoot(t);
  fs.mkdirSync(path.join(root, 'd'));
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  const fd = await safeFs.openBeneath(h, ['d'], 1074790400, 0);
  t.after(() => fs.closeSync(fd));
  assert.ok(fs.fstatSync(fd).isDirectory());
  // fdinfo shows the flags the fd was really opened with: O_PATH set, the Linux __O_SYNC bit not.
  const info = fs.readFileSync('/proc/self/fdinfo/' + fd, 'utf8');
  const flags = parseInt(/flags:\s*(\d+)/.exec(info)[1], 8);
  assert.notEqual(flags & 0o10000000, 0); // O_PATH is absent from fs.constants
  assert.equal(flags & 0x100000, 0);
  await safeFs.mkdirBeneath(fd, ['sub'], 448);
  assert.ok(fs.statSync(path.join(root, 'd', 'sub')).isDirectory());
});

// lstatBeneath / statBeneath / statHandleBeneath: the raw stat object is what
// the bundle's stat wrapper class consumes; every field must be a JS number.
const RAW_STAT_FIELDS = [
  'dev', 'ino', 'mode', 'nlink', 'uid', 'gid', 'rdev', 'size', 'blksize', 'blocks',
  'atimeSec', 'atimeNsec', 'mtimeSec', 'mtimeNsec', 'ctimeSec', 'ctimeNsec',
  'birthtimeSec', 'birthtimeNsec',
];

test('lstatBeneath returns a raw stat with numeric fields', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  fs.writeFileSync(path.join(root, 'f'), 'hello');

  const s = await safeFs.lstatBeneath(h, ['f']);
  assert.deepEqual(Object.keys(s).sort(), RAW_STAT_FIELDS.slice().sort());
  for (const k of RAW_STAT_FIELDS) {
    assert.equal(typeof s[k], 'number', k);
  }
  assert.equal(s.mode & 0o170000, 0o100000);
  assert.equal(s.size, 5);
  assert.ok(Math.abs(s.mtimeSec * 1e3 + s.mtimeNsec / 1e6 - Date.now()) < 2000);
  assert.equal(s.ino, Number(fs.lstatSync(path.join(root, 'f'), { bigint: true }).ino));
});

test('lstatBeneath with no segments stats the root; missing names pass ENOENT through', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  fs.writeFileSync(path.join(root, 'f'), '');

  const s = await safeFs.lstatBeneath(h, []);
  assert.equal(s.mode & 0o170000, 0o040000);
  await assert.rejects(() => safeFs.lstatBeneath(h, ['nope']), { code: 'ENOENT' });
  await assert.rejects(() => safeFs.statBeneath(h, ['nope']), { code: 'ENOENT' });
  await assert.rejects(() => safeFs.statHandleBeneath(h, ['nope']), { code: 'ENOENT' });
  await assert.rejects(() => safeFs.lstatBeneath(h, ['f', 'x']), { code: 'ENOTDIR' });
});

test('lstatBeneath does not follow a final symlink; statBeneath refuses one leaving the root', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  fs.symlinkSync('/etc/passwd', path.join(root, 'out'));

  const s = await safeFs.lstatBeneath(h, ['out']);
  assert.equal(s.mode & 0o170000, 0o120000);
  await assert.rejects(() => safeFs.statBeneath(h, ['out']), { code: 'EACCES' });

  fs.symlinkSync('missing', path.join(root, 'dangling'));
  await assert.rejects(() => safeFs.statBeneath(h, ['dangling']), { code: 'EACCES' });

  fs.symlinkSync('.', path.join(root, 'self'));
  await assert.rejects(() => safeFs.statBeneath(h, ['self']), { code: 'EACCES' });
});

test('statBeneath follows an in-root symlink to the target stat', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  fs.writeFileSync(path.join(root, 'real'), 'abc');
  fs.symlinkSync('real', path.join(root, 'link'));

  const s = await safeFs.statBeneath(h, ['link']);
  assert.equal(s.mode & 0o170000, 0o100000);
  assert.equal(s.size, 3);
  assert.equal(s.ino, Number(fs.statSync(path.join(root, 'real'), { bigint: true }).ino));
  const plain = await safeFs.statBeneath(h, ['real']);
  assert.equal(plain.ino, s.ino);
});

test('statHandleBeneath hands back an O_PATH fd of the link itself', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  fs.symlinkSync('/etc/passwd', path.join(root, 'out'));
  fs.writeFileSync(path.join(root, 'f'), 'x');
  fs.mkdirSync(path.join(root, 'd'));

  const link = await safeFs.statHandleBeneath(h, ['out']);
  assert.equal(link.isSymbolicLink, true);
  assert.equal(Object.keys(link).sort().join(), 'fd,isSymbolicLink');
  assert.equal(
    fs.fstatSync(link.fd, { bigint: true }).ino,
    fs.lstatSync(path.join(root, 'out'), { bigint: true }).ino,
  );
  fs.closeSync(link.fd);

  const file = await safeFs.statHandleBeneath(h, ['f']);
  assert.equal(file.isSymbolicLink, false);
  fs.closeSync(file.fd);

  const dir = await safeFs.statHandleBeneath(h, ['d']);
  assert.equal(dir.isSymbolicLink, false);
  fs.closeSync(dir.fd);

  const rootFd = await safeFs.statHandleBeneath(h, []);
  assert.equal(rootFd.isSymbolicLink, false);
  assert.ok(fs.fstatSync(rootFd.fd).isDirectory());
  fs.closeSync(rootFd.fd);
});

test('stat ops report EACCES when their directory is moved out mid-op, without leaking an fd', async (t) => {
  const root = tmpRoot(t);
  const outside = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  fs.writeFileSync(path.join(root, 'x'), '');
  const before = fs.readdirSync('/proc/self/fd').length;

  for (const [name, op] of [
    ['lstatBeneath', (seg) => safeFs.lstatBeneath(h, seg)],
    ['statBeneath', (seg) => safeFs.statBeneath(h, seg)],
    ['statHandleBeneath', (seg) => safeFs.statHandleBeneath(h, seg)],
  ]) {
    fs.promises.readlink = REAL_READLINK;
    fs.mkdirSync(path.join(root, name));
    fs.writeFileSync(path.join(root, name, 'x'), '');
    // call 1 = parent verification; the directory leaves the root right after.
    moveOnReadlinkCall(t, 1, path.join(root, name), path.join(outside, name));
    await assert.rejects(() => op([name, 'x']), { code: 'EACCES' }, name);
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fs.readdirSync('/proc/self/fd').length, before, 'statHandleBeneath leaked its fd');
});

test('readdirBeneath lists entries with plain boolean type flags', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  fs.writeFileSync(path.join(root, 'file'), 'x');
  fs.mkdirSync(path.join(root, 'dir'));
  fs.symlinkSync('file', path.join(root, 'link'));

  const { entries, truncated } = await safeFs.readdirBeneath(h, []);
  assert.equal(truncated, false);
  const byName = Object.fromEntries(entries.map((e) => [e.name, e]));
  assert.deepEqual(Object.keys(byName).sort(), ['dir', 'file', 'link']);
  assert.deepEqual(byName.file, { name: 'file', isFile: true, isDirectory: false, isSymbolicLink: false });
  assert.deepEqual(byName.dir, { name: 'dir', isFile: false, isDirectory: true, isSymbolicLink: false });
  assert.deepEqual(byName.link, { name: 'link', isFile: false, isDirectory: false, isSymbolicLink: true });

  fs.writeFileSync(path.join(root, 'dir', 'inner'), '');
  const sub = await safeFs.readdirBeneath(h, ['dir']);
  assert.deepEqual(sub.entries.map((e) => e.name), ['inner']);
});

test('readdirBeneath truncates at maxEntries and reports it', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  for (const n of ['a', 'b', 'c']) fs.writeFileSync(path.join(root, n), '');

  const cut = await safeFs.readdirBeneath(h, [], 2);
  assert.equal(cut.entries.length, 2);
  assert.equal(cut.truncated, true);
  const exact = await safeFs.readdirBeneath(h, [], 3);
  assert.equal(exact.entries.length, 3);
  assert.equal(exact.truncated, false);
});

test('readdirBeneath keeps the raw bytes of a non-UTF-8 name', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  const raw = Buffer.from([0x66, 0xff]);
  fs.writeFileSync(Buffer.concat([Buffer.from(root + '/'), raw]), 'x');
  fs.writeFileSync(path.join(root, 'plain'), '');

  const { entries } = await safeFs.readdirBeneath(h, []);
  const odd = entries.find((e) => e.rawName !== undefined);
  assert.ok(odd, 'entry with rawName expected');
  assert.ok(odd.rawName.equals(raw));
  assert.equal(odd.isFile, true);
  const plain = entries.find((e) => e.name === 'plain');
  assert.equal('rawName' in plain, false);
});

test('readdirBeneath refuses a symlink to an outside directory', async (t) => {
  const root = tmpRoot(t);
  const outside = tmpRoot(t);
  fs.writeFileSync(path.join(outside, 'secret'), '');
  fs.symlinkSync(outside, path.join(root, 'out'));
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));

  // The final component is never followed: O_DIRECTORY|O_NOFOLLOW fails.
  await assert.rejects(() => safeFs.readdirBeneath(h, ['out']), { code: 'ENOTDIR' });
});

test('readdirBeneath reports EACCES when its directory is moved out mid-op, without leaking an fd', async (t) => {
  const root = tmpRoot(t);
  const outside = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  fs.mkdirSync(path.join(root, 'sub'));
  fs.mkdirSync(path.join(root, 'sub', 'x'));
  const before = fs.readdirSync('/proc/self/fd').length;

  fs.promises.readlink = REAL_READLINK;
  moveOnReadlinkCall(t, 1, path.join(root, 'sub'), path.join(outside, 'sub'));
  await assert.rejects(() => safeFs.readdirBeneath(h, ['sub', 'x']), { code: 'EACCES' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fs.readdirSync('/proc/self/fd').length, before);
});

test('rmdirBeneath removes an empty directory, refuses a full one and the root', async (t) => {
  const root = tmpRoot(t);
  const outside = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  fs.mkdirSync(path.join(root, 'empty'));
  fs.mkdirSync(path.join(root, 'full'));
  fs.writeFileSync(path.join(root, 'full', 'x'), '');
  fs.symlinkSync(outside, path.join(root, 'out'));

  await safeFs.rmdirBeneath(h, ['empty']);
  assert.equal(fs.existsSync(path.join(root, 'empty')), false);
  await assert.rejects(() => safeFs.rmdirBeneath(h, ['full']), { code: 'ENOTEMPTY' });
  await assert.rejects(() => safeFs.rmdirBeneath(h, []), { code: 'EACCES' });
  // An outside-pointing link name is not followed: rmdir on a symlink is ENOTDIR.
  await assert.rejects(() => safeFs.rmdirBeneath(h, ['out']), { code: 'ENOTDIR' });
  assert.equal(fs.existsSync(outside), true);
});

test('readdirBeneath rejects when the listed directory itself is moved out after its fd check', async (t) => {
  const root = tmpRoot(t);
  const outside = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  fs.mkdirSync(path.join(root, 'sub'));
  fs.writeFileSync(path.join(root, 'sub', 'x'), '');

  // readlink call 1 verifies the parent, call 2 verifies the target directory;
  // moving it right after call 2 is only caught by a check after the listing.
  fs.promises.readlink = REAL_READLINK;
  moveOnReadlinkCall(t, 2, path.join(root, 'sub'), path.join(outside, 'sub'));
  await assert.rejects(() => safeFs.readdirBeneath(h, ['sub']), { code: 'EACCES' });
});

test('readdirBeneath stops reading after maxEntries + 1 entries and validates maxEntries', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  for (let i = 0; i < 50; i++) fs.writeFileSync(path.join(root, 'f' + i), '');
  const before = fs.readdirSync('/proc/self/fd').length;

  let reads = 0;
  const realOpendir = fs.promises.opendir;
  fs.promises.opendir = async function (...args) {
    const dir = await realOpendir.apply(this, args);
    const realRead = dir.read.bind(dir);
    dir.read = async () => {
      reads++;
      return realRead();
    };
    return dir;
  };
  t.after(() => { fs.promises.opendir = realOpendir; });

  const res = await safeFs.readdirBeneath(h, [], 1);
  assert.equal(res.entries.length, 1);
  assert.equal(res.truncated, true);
  assert.equal(reads, 2, 'only maxEntries + 1 directory reads expected');

  for (const bad of [-1, 1.5, '2', NaN]) {
    await assert.rejects(() => safeFs.readdirBeneath(h, [], bad), { code: 'EINVAL' }, String(bad));
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fs.readdirSync('/proc/self/fd').length, before, 'leaked an fd');
});

test('linkBeneath adds a second name for the same inode and refuses the root', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  fs.writeFileSync(path.join(root, 'a'), 'data');

  await safeFs.linkBeneath(h, ['a'], ['b']);
  assert.equal(fs.statSync(path.join(root, 'a')).ino, fs.statSync(path.join(root, 'b')).ino);
  await assert.rejects(() => safeFs.linkBeneath(h, ['a'], ['b']), { code: 'EEXIST' });
  await assert.rejects(() => safeFs.linkBeneath(h, [], ['c']), { code: 'EACCES' });
  await assert.rejects(() => safeFs.linkBeneath(h, ['a'], []), { code: 'EACCES' });
});

test('linkBeneath from a symlink links the symlink itself', async (t) => {
  const root = tmpRoot(t);
  const outside = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  fs.symlinkSync(outside, path.join(root, 'out'));

  await safeFs.linkBeneath(h, ['out'], ['out2']);
  assert.ok(fs.lstatSync(path.join(root, 'out2')).isSymbolicLink());
  assert.equal(fs.readlinkSync(path.join(root, 'out2')), outside);
});

test('symlinkBeneath stores the target verbatim; using it to leave the root is refused', async (t) => {
  const root = tmpRoot(t);
  const outside = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));

  await safeFs.symlinkBeneath(h, ['out'], outside);
  assert.equal(fs.readlinkSync(path.join(root, 'out')), outside);
  await assert.rejects(() => safeFs.openBeneath(h, ['out', 'x'], 'w'), { code: 'EACCES' });
  assert.equal(fs.existsSync(path.join(outside, 'x')), false);
  await assert.rejects(() => safeFs.symlinkBeneath(h, ['out'], 'rel'), { code: 'EEXIST' });
  await assert.rejects(() => safeFs.symlinkBeneath(h, [], 'rel'), { code: 'EACCES' });
});

test('symlinkBeneath rejects an empty, non-string or NUL-containing target with EINVAL', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));

  for (const bad of ['', 'a\0b', null, undefined, 5, {}]) {
    await assert.rejects(() => safeFs.symlinkBeneath(h, ['l'], bad), { code: 'EINVAL' });
  }
  assert.equal(fs.readdirSync(root).length, 0);
});

test('renameBeneathOntoFreeName moves a file and never replaces an existing name', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  fs.writeFileSync(path.join(root, 'a'), 'new');
  fs.writeFileSync(path.join(root, 'taken'), 'old');

  await safeFs.renameBeneathOntoFreeName(h, ['a'], ['b']);
  assert.equal(fs.existsSync(path.join(root, 'a')), false);
  assert.equal(fs.readFileSync(path.join(root, 'b'), 'utf8'), 'new');

  await assert.rejects(() => safeFs.renameBeneathOntoFreeName(h, ['b'], ['taken']), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(path.join(root, 'taken'), 'utf8'), 'old');
  assert.equal(fs.readFileSync(path.join(root, 'b'), 'utf8'), 'new');
  await assert.rejects(() => safeFs.renameBeneathOntoFreeName(h, ['nope'], ['c']), { code: 'ENOENT' });
  await assert.rejects(() => safeFs.renameBeneathOntoFreeName(h, [], ['c']), { code: 'EACCES' });
  await assert.rejects(() => safeFs.renameBeneathOntoFreeName(h, ['b'], []), { code: 'EACCES' });
});

test('renameBeneathOntoFreeName falls back to rename where the file system has no hard links', async (t) => {
  // vfat, exFAT, SMB and many FUSE mounts refuse link() with EPERM, ENOTSUP,
  // EOPNOTSUPP or ENOSYS. A file move there must still succeed, through the
  // same lstat-then-rename path that directories take.
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  const realLink = fs.promises.link;
  t.after(() => { fs.promises.link = realLink; });
  let linkError = { code: 'EPERM' };
  fs.promises.link = async () => { throw Object.assign(new Error('link refused'), linkError); };
  fs.writeFileSync(path.join(root, 'a'), 'new');
  fs.writeFileSync(path.join(root, 'taken'), 'old');

  await safeFs.renameBeneathOntoFreeName(h, ['a'], ['b']);
  assert.equal(fs.existsSync(path.join(root, 'a')), false);
  assert.equal(fs.readFileSync(path.join(root, 'b'), 'utf8'), 'new');

  // The fallback still never replaces an existing name.
  await assert.rejects(() => safeFs.renameBeneathOntoFreeName(h, ['b'], ['taken']), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(path.join(root, 'taken'), 'utf8'), 'old');
  assert.equal(fs.readFileSync(path.join(root, 'b'), 'utf8'), 'new');

  // The other "unsupported" codes take the same fallback.
  for (const code of ['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']) {
    linkError = { code };
    await safeFs.renameBeneathOntoFreeName(h, ['b'], ['b-' + code]);
    await safeFs.renameBeneathOntoFreeName(h, ['b-' + code], ['b']);
  }
  assert.equal(fs.readFileSync(path.join(root, 'b'), 'utf8'), 'new');

  // Any other link() error is passed through, and nothing is moved.
  linkError = { code: 'EIO' };
  await assert.rejects(() => safeFs.renameBeneathOntoFreeName(h, ['b'], ['c']), { code: 'EIO' });
  assert.equal(fs.existsSync(path.join(root, 'c')), false);
  assert.equal(fs.readFileSync(path.join(root, 'b'), 'utf8'), 'new');
});

test('renameBeneathOntoFreeName moves a directory to a free name and refuses an existing one', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  fs.mkdirSync(path.join(root, 'd'));
  fs.writeFileSync(path.join(root, 'd', 'x'), '');
  fs.mkdirSync(path.join(root, 'e'));

  await assert.rejects(() => safeFs.renameBeneathOntoFreeName(h, ['d'], ['e']), { code: 'EEXIST' });
  assert.equal(fs.existsSync(path.join(root, 'd', 'x')), true);
  await safeFs.renameBeneathOntoFreeName(h, ['d'], ['d2']);
  assert.equal(fs.existsSync(path.join(root, 'd')), false);
  assert.equal(fs.existsSync(path.join(root, 'd2', 'x')), true);
});

test('link family reports EACCES when the source parent is moved out mid-op', async (t) => {
  const root = tmpRoot(t);
  const outside = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));

  for (const [name, op] of [
    ['linkBeneath', (seg) => safeFs.linkBeneath(h, seg, ['made'])],
    ['renameBeneathOntoFreeName', (seg) => safeFs.renameBeneathOntoFreeName(h, seg, ['made'])],
  ]) {
    fs.promises.readlink = REAL_READLINK;
    fs.mkdirSync(path.join(root, name));
    fs.writeFileSync(path.join(root, name, 'x'), '');
    moveOnReadlinkCall(t, 1, path.join(root, name), path.join(outside, name));
    await assert.rejects(() => op([name, 'x']), { code: 'EACCES' }, name);
    // The check after the op is what reports the escape; nothing may appear outside the root.
    assert.deepEqual(fs.readdirSync(outside).filter((e) => e !== 'linkBeneath' && e !== name), [], name);
    assert.equal(fs.existsSync(path.join(outside, name, 'made')), false, name);
    fs.rmSync(path.join(root, 'made'), { force: true });
  }
});

test('verifyLeafBeneath proves the name still names the single-linked handle', async (t) => {
  const root = tmpRoot(t);
  const h = await safeFs.openRootDir(root);
  t.after(() => fs.closeSync(h));
  const f = path.join(root, 'f');

  // Each scenario starts with a fresh single-link file `f` that is held open
  // (as the bundle does after opening an existing file for writing), then
  // changes the directory entry behind the open fd's back.
  const scenarios = [
    ['unchanged', () => {}, null],
    ['extra hard link', () => fs.linkSync(f, path.join(root, 'f2')), 'EMLINK: handle-links:2'],
    ['renamed away', () => fs.renameSync(f, path.join(root, 'moved')), 'EMLINK: name-gone'],
    ['renamed away, new file at name', () => {
      fs.renameSync(f, path.join(root, 'moved'));
      fs.writeFileSync(f, 'other');
    }, 'EMLINK: name-other'],
    ['renamed away, symlink at name', () => {
      fs.renameSync(f, path.join(root, 'moved'));
      fs.symlinkSync(path.join(root, 'moved'), f);
    }, 'EMLINK: name-not-regular'],
    ['unlinked (nothing left to protect)', () => fs.unlinkSync(f), null],
  ];

  for (const [label, mutate, message] of scenarios) {
    for (const e of fs.readdirSync(root)) fs.rmSync(path.join(root, e), { force: true });
    fs.writeFileSync(f, 'x');
    const fd = fs.openSync(f, 'r+');
    try {
      mutate();
      if (message === null) {
        await safeFs.verifyLeafBeneath(h, ['f'], fd);
      } else {
        await assert.rejects(
          () => safeFs.verifyLeafBeneath(h, ['f'], fd),
          (e) => e.message === message && e.code === 'EMLINK',
          label,
        );
      }
    } finally {
      fs.closeSync(fd);
    }
  }
});
