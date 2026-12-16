'use strict';

// Root handle contract (checked against 1.26832.0, the last tested bundle): the
// result of openRootDir() is only passed to fs.fstat, the *Beneath calls and
// fs.close, i.e. it is used as a numeric directory fd. It never gets .close()
// or property access, so returning an fd unconditionally is safe for 1.26832.0.
// Roots are therefore plain directory fds; the caller closes them.
// The 19.x fd contract comes from the plan's analysis, not from this check.
// Evidence: index.chunk-w2M3Ll-M.js (class holding #r, wrappers vt/St/bt/xt).

// Linux implementation of @ant/claude-native's "safe-fs containment" API,
// introduced in asar 1.22209.x. The native module opens a directory as a root
// and performs *Beneath operations that cannot escape it (openat2
// RESOLVE_BENEATH on macOS). Linux Electron has no such binding, so on 1.22209.x
// the app threw "t.openRootDir is not a function" -> UnsafeRootError, breaking
// the write paths that use it (artifacts, uploads, attachments, transcripts).
//
// Containment is two layers. resolveBeneath() is the lexical + nearest-
// existing-ancestor realpath check spaces_store also uses; it rejects bad
// segments up front. It alone is a check-then-use, though: the connected
// folder is writable by the agent, which can swap a directory for a symlink
// between the check and the syscall and send the operation outside the root.
// So every *Beneath op is then anchored: the parent directory is opened, the
// kernel's own path for that fd (/proc/self/fd/N) is proven to sit beneath the
// root, and the operation runs on "/proc/self/fd/N/<name>". Lookup through
// that magic link lands on the pinned directory inode, so a later symlink
// swap of any ancestor cannot redirect it, and the final component is never
// followed (O_NOFOLLOW / unlink / rename / mkdir don't follow it). Symlinks
// that stay inside the root still work, as they do under the native
// RESOLVE_BENEATH. Everything fails closed with EACCES -- including a missing
// /proc, since Electron on Linux cannot run without one anyway.
//
// What this cannot close without openat2(RESOLVE_BENEATH), which Node does not
// expose: the pinned directory itself can be RENAMED out of the root between
// the check and the op, and the op then lands in it at its new location. That
// is a much smaller hole than a symlink swap -- rename() only moves the
// directory somewhere the mover can already write, and the op still touches
// only that directory's own entries, never an arbitrary path such as ~/.ssh.
// It is narrowed further by checking again after the op: openBeneath refuses
// (closes, EACCES) an fd whose file is not beneath the root, so no remote
// content is ever written through it, and the other ops report EACCES.
// openBeneath hands back a raw numeric fd, matching the native module: the
// caller stores that value and drives it through the node:fs callback API
// (write / read / fstat / fsync / ftruncate / fchmod), which requires an int32.

const fs = require('fs');
const path = require('path');

function denied(msg) {
  return Object.assign(new Error(msg), { code: 'EACCES' });
}

// A root is a directory fd (openRootDir, or an openBeneath fd of a directory);
// a legacy {__safeRoot} object is still accepted. The base path is re-read from
// /proc on every call -- never cached, fd numbers get reused. The fd itself is
// the capability: a number reused by another DIRECTORY is accepted and resolves
// to that directory. Only a non-directory, a deleted directory or an invalid
// (closed, negative, non-integer) number is refused with EACCES.
function rootPathOf(root) {
  if (root && typeof root.__safeRoot === 'string') {
    return root.__safeRoot;
  }
  if (!Number.isInteger(root) || root < 0) {
    throw denied('safe-fs: a handle from openRootDir is required');
  }
  try {
    const base = fs.readlinkSync('/proc/self/fd/' + root);
    if (path.isAbsolute(base) && fs.statSync(base).isDirectory()) {
      return base;
    }
  } catch (_) {
    // fall through: unreadable /proc entry or vanished directory
  }
  throw denied('safe-fs: root handle is not an open directory');
}

function assertSafeSegment(s) {
  if (typeof s !== 'string' || s.length === 0 ||
      s === '.' || s === '..' ||
      s.indexOf('/') >= 0 || s.indexOf('\\') >= 0 || s.indexOf('\0') >= 0) {
    throw denied('safe-fs: unsafe path segment: ' + String(s));
  }
}

// Join root + single-component segments and prove the result stays within the
// root, rejecting separators, '.', '..', NUL, and symlinked-ancestor escapes.
function resolveBeneath(root, segments) {
  const base = rootPathOf(root);
  const segs = Array.isArray(segments) ? segments : [segments];
  segs.forEach(assertSafeSegment);
  const target = path.resolve(base, ...segs);
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw denied('safe-fs: path escapes root');
  }
  // Symlink defense: the nearest EXISTING ancestor must realpath within base,
  // so a symlink in the existing portion of the chain can't redirect the op.
  let cur = target;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  let realCur;
  try { realCur = fs.realpathSync(cur); } catch (_) { realCur = cur; }
  if (realCur !== base && !realCur.startsWith(base + path.sep)) {
    throw denied('safe-fs: symlinked path escapes root');
  }
  return target;
}

// Opens the root as a directory fd (O_PATH, so a write+search-only directory
// works) and returns it raw; every op re-derives the path via rootPathOf().
// Callback API on purpose, see openFd: fs.promises would hand back a FileHandle.
async function openRootDir(rootPath) {
  if (typeof rootPath !== 'string' || !path.isAbsolute(rootPath)) {
    throw Object.assign(new Error('openRootDir: absolute path required'), { code: 'EINVAL' });
  }
  const c = fs.constants;
  try {
    return await fdCall(fs.open, rootPath, O_PATH | c.O_DIRECTORY);
  } catch (e) {
    if (!e || e.code !== 'EINVAL') throw e;
    return fdCall(fs.open, rootPath, c.O_RDONLY | c.O_DIRECTORY);
  }
}

const PROC_FD = '/proc/self/fd/';

function isWithin(base, p) {
  return p === base || p.startsWith(base + path.sep);
}

function fdCall(fn, ...args) {
  return new Promise((resolve, reject) => {
    fn(...args, (err, val) => (err ? reject(err) : resolve(val)));
  });
}

function closeQuietly(fd) {
  fs.close(fd, () => {});
}

// O_PATH: a directory fd that pins the inode without needing read permission
// on it, so a write+search-only directory (0733, a drop box) still works -- a
// plain O_RDONLY open of it fails EACCES although creating, renaming or
// unlinking a known child there is allowed. Node does not export the
// constant; 010000000 is its value on every Linux architecture Node supports.
const O_PATH = fs.constants.O_PATH !== undefined ? fs.constants.O_PATH : 0o10000000;

// Open a directory and prove, from the fd itself, that it lies beneath base.
// Returns { fd, real }; the caller owns the fd.
async function openDirBeneath(base, dirPath) {
  const c = fs.constants;
  let fd;
  try {
    fd = await fdCall(fs.open, dirPath, O_PATH | c.O_DIRECTORY);
  } catch (e) {
    // A kernel without O_PATH (pre-2.6.39) rejects it as EINVAL; fall back to
    // a read open, which works everywhere except write-only directories.
    if (!e || e.code !== 'EINVAL') throw e;
    fd = await fdCall(fs.open, dirPath, c.O_RDONLY | c.O_DIRECTORY);
  }
  try {
    let real;
    try {
      real = await fs.promises.readlink(PROC_FD + fd);
    } catch (_) {
      throw denied('safe-fs: cannot verify the directory (is /proc mounted?)');
    }
    if (!isWithin(base, real)) throw denied('safe-fs: path escapes root');
    return { fd, real };
  } catch (e) {
    closeQuietly(fd);
    throw e;
  }
}

// Run fn on an anchored path for absPath's final component: its parent is
// pinned by fd and verified, so nothing above the final component can be
// swapped out from under the operation.
// release(result) undoes a result the caller will never see (closes an fd).
async function inPinnedParent(base, absPath, fn, release) {
  const dir = await openDirBeneath(base, path.dirname(absPath));
  try {
    const result = await fn(PROC_FD + dir.fd + '/' + path.basename(absPath), dir);
    // The pinned directory can be renamed out of the root while fn runs (see
    // the header). The op has happened, but its caller must not believe it
    // happened beneath the root.
    try {
      await assertFdBeneath(base, dir.fd);
    } catch (e) {
      if (release) release(result);
      throw e;
    }
    return result;
  } finally {
    closeQuietly(dir.fd);
  }
}

// Prove an open fd (file or directory) is still beneath base, by the kernel's
// own path for it.
async function assertFdBeneath(base, fd) {
  let real;
  try {
    real = await fs.promises.readlink(PROC_FD + fd);
  } catch (_) {
    throw denied('safe-fs: cannot verify the path (is /proc mounted?)');
  }
  if (!isWithin(base, real)) throw denied('safe-fs: path left the root during the operation');
}

// openFd, then refuse the fd unless its file is beneath base. Closing it here
// means nothing the caller writes can reach a file whose directory was moved
// out of the root mid-open.
//
// O_NONBLOCK, then only a regular file or directory is handed back. A FIFO
// planted where the app expects a file would otherwise block open() forever,
// and each such open pins a libuv threadpool thread: four of them wedge every
// fs call in the main process (and its exit). O_NONBLOCK makes that open
// return at once (or fail ENXIO for a writer), and the fstat refuses it; on a
// regular file the flag has no effect.
async function openFdBeneath(base, p, nflags, fmode) {
  const fd = await openFd(p, nflags | fs.constants.O_NONBLOCK, fmode);
  try {
    const st = await fdCall(fs.fstat, fd);
    if (!st.isFile() && !st.isDirectory()) {
      throw denied('safe-fs: not a regular file or directory');
    }
    await assertFdBeneath(base, fd);
  } catch (e) {
    closeQuietly(fd);
    throw e;
  }
  return fd;
}

async function mkdirBeneath(root, segments, opts) {
  const base = rootPathOf(root);
  const target = resolveBeneath(root, segments);
  const o = typeof opts === 'number' ? { mode: opts, recursive: false } : opts || {};
  if (target === base) return fs.promises.mkdir(base, o);
  const recursive = typeof o === 'object' && o.recursive === true;
  if (!recursive) {
    return inPinnedParent(base, target, (p) => fs.promises.mkdir(p, o));
  }
  // mkdir -p, one pinned level at a time. Returns the first directory created,
  // or undefined if all existed -- fs.mkdir's recursive contract.
  const mode = o.mode;
  const rel = path.relative(base, target).split(path.sep);
  let dir = await openDirBeneath(base, base);
  let first;
  try {
    for (let i = 0; i < rel.length; i++) {
      const seg = rel[i];
      const p = PROC_FD + dir.fd + '/' + seg;
      let existed = false;
      try {
        await fs.promises.mkdir(p, mode === undefined ? {} : { mode });
        if (first === undefined) first = path.join(dir.real, seg);
      } catch (e) {
        if (!e || e.code !== 'EEXIST') throw e;
        existed = true;
      }
      let next;
      try {
        next = await openDirBeneath(base, p);
      } catch (e) {
        // fs.mkdir's contract: a non-directory at the FINAL component is
        // EEXIST (one in the middle stays ENOTDIR).
        if (existed && e && e.code === 'ENOTDIR' && i === rel.length - 1) {
          throw Object.assign(new Error('EEXIST: file already exists, mkdir \'' + target + '\''),
            { code: 'EEXIST', errno: -17, syscall: 'mkdir', path: target });
        }
        throw e;
      }
      closeQuietly(dir.fd);
      dir = next;
    }
  } finally {
    closeQuietly(dir.fd);
  }
  return first;
}

async function unlinkBeneath(root, segments, _ignoreReadOnly) {
  const base = rootPathOf(root);
  const target = resolveBeneath(root, segments);
  if (target === base) return fs.promises.unlink(base);
  return inPinnedParent(base, target, (p) => fs.promises.unlink(p));
}

async function inheritReplacedMode(base, fromPath, toPath) {
  // The app writes files atomically: temp file next to the target, then rename
  // over it. rename() swaps the inode, so the replacement would carry the temp
  // file's mode and silently drop the permissions the user's file had (a 0664
  // file came back 0600). Copy the target's mode onto the source first, so a
  // file that keeps its place keeps its permissions.
  //
  // Best effort, and every failure falls toward the source keeping its own
  // (app-chosen, normally 0600) mode -- never toward changing something else.
  //
  // The connected folder is writable by the agent, so the source can be
  // swapped between resolveBeneath() and here. A path-based chmod() would
  // follow a swapped-in symlink (final component or any ancestor) and apply
  // the target's mode -- which the agent also controls -- to any file the
  // user owns. So the chmod is done on an fd, and only after proving what
  // that fd is:
  //   - O_NOFOLLOW: a final-component symlink fails with ELOOP;
  //   - fstat: a regular file with exactly one link, so a hard link to some
  //     other name cannot be chmodded through this one;
  //   - /proc/self/fd: the kernel's own path for the opened inode must sit
  //     beneath the root, which catches a swapped ancestor directory.
  // Only the permission bits are copied: setuid/setgid/sticky never transfer
  // onto content a remote peer just wrote.
  let mode;
  try {
    // lstat, and only for a regular file: a symlink must not donate its 0777.
    const st = await fs.promises.lstat(toPath);
    if (!st.isFile()) return;
    mode = st.mode & 0o777;
  } catch (_) {
    return; // No target yet, or its mode is unreadable.
  }
  const c = fs.constants;
  let fd;
  try {
    fd = await fdCall(fs.open, fromPath,
      c.O_RDONLY | c.O_NOFOLLOW | c.O_NONBLOCK | c.O_NOCTTY);
  } catch (_) {
    return;
  }
  try {
    const st = await fdCall(fs.fstat, fd);
    if (!st.isFile() || st.nlink !== 1) return;
    const opened = await fs.promises.readlink(PROC_FD + fd);
    if (!isWithin(base, opened)) return;
    await fdCall(fs.fchmod, fd, mode);
  } catch (_) {
    // /proc unavailable, or the fd vanished: leave the source's mode alone.
  } finally {
    closeQuietly(fd);
  }
}

// Rename fromSegments to toSegments beneath root (an fd from openRootDir),
// replacing an existing destination as rename() does; the destination first
// takes over the replaced file's permission bits (inheritReplacedMode). Both
// parents are pinned and neither final component is followed. fileOnly ===
// true refuses a source that is not a regular file (a symlink included) with
// EFTYPE. That lstat and the rename are two calls: a source swapped in the
// pinned directory between them is renamed unchecked, though never outside it.
async function renameBeneath(root, fromSegments, toSegments, fileOnly) {
  const base = rootPathOf(root);
  const from = resolveBeneath(root, fromSegments);
  const to = resolveBeneath(root, toSegments);
  if (from === base || to === base) {
    // Renaming the root itself, or onto it, is never a *Beneath operation, and
    // there is no parent of ours to pin. Refuse it outright: renaming the root
    // INTO one of its own subdirectories is not something the kernel rejects
    // when an ancestor of the destination was just swapped for a symlink --
    // the whole connected folder would move out to wherever the link points.
    throw denied('safe-fs: cannot rename the root itself');
  }
  return inPinnedParent(base, from, (fromP) =>
    inPinnedParent(base, to, async (toP) => {
      if (fileOnly === true && !(await fs.promises.lstat(fromP)).isFile()) {
        throw Object.assign(new Error('EFTYPE: not a regular file'), { code: 'EFTYPE' });
      }
      await inheritReplacedMode(base, fromP, toP);
      return fs.promises.rename(fromP, toP);
    }));
}

// Node string open-flags -> numeric, so we can OR in O_NOFOLLOW. Mirrors the
// table in Node's fs docs; anything unrecognized is rejected rather than
// silently opened without the no-follow bit.
const FLAG_MAP = {
  r: fs.constants.O_RDONLY,
  'r+': fs.constants.O_RDWR,
  rs: fs.constants.O_RDONLY | fs.constants.O_SYNC,
  'sr': fs.constants.O_RDONLY | fs.constants.O_SYNC,
  'rs+': fs.constants.O_RDWR | fs.constants.O_SYNC,
  'sr+': fs.constants.O_RDWR | fs.constants.O_SYNC,
  w: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC,
  wx: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
  'xw': fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
  'w+': fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC,
  'wx+': fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL,
  'xw+': fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL,
  a: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND,
  ax: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_EXCL,
  'xa': fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_EXCL,
  as: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_SYNC,
  'sa': fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_SYNC,
  'a+': fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_APPEND,
  'ax+': fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_EXCL,
  'xa+': fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_EXCL,
  'as+': fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_SYNC,
  'sa+': fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_SYNC,
};

// Open flags for openBeneath as a number: null or undefined is read-only, a
// string goes through FLAG_MAP, a number is passed through. A number carrying
// macOS O_SEARCH (O_EXEC 0x40000000 | O_DIRECTORY 0x100000), the native
// module's "open this directory as a handle" flag, becomes O_PATH|O_DIRECTORY;
// both macOS bits are stripped because 0x100000 means __O_SYNC on Linux.
// Anything else is refused with EACCES.
function numericFlags(flags) {
  if (flags == null) return FLAG_MAP.r;
  if (typeof flags === 'number') {
    // macOS O_SEARCH (0x40100000); 0x100000 is __O_SYNC on Linux, so strip it.
    if ((flags & 0x40000000) !== 0) return (flags & ~0x40100000) | O_PATH | fs.constants.O_DIRECTORY;
    return flags;
  }
  if (typeof flags === 'string' && Object.prototype.hasOwnProperty.call(FLAG_MAP, flags)) {
    return FLAG_MAP[flags];
  }
  throw denied('safe-fs: unsupported open flags: ' + String(flags));
}

function openFd(target, nflags, fmode) {
  // fs.open's callback form yields a raw numeric fd. Deliberately NOT
  // fs.promises.open().fd: that would leave a FileHandle whose finalizer closes
  // the descriptor as soon as it is garbage collected, yanking the fd out from
  // under a caller that still holds the number ("Warning: Closing file
  // descriptor N on garbage collection").
  return new Promise((resolve, reject) => {
    fs.open(target, nflags, fmode, (err, fd) => (err ? reject(err) : resolve(fd)));
  });
}

async function openBeneath(root, segments, flags, mode) {
  // Returns a RAW NUMERIC fd, matching the macOS native module. The caller
  // (Claude Desktop's main bundle) does not use FileHandle methods: it stores
  // this value and passes it to the node:fs *callback* APIs — fs.write, fs.read,
  // fs.fstat, fs.fsync, fs.ftruncate, fs.fchmod — each of which validates fd as
  // an int32. Handing back an fs.promises FileHandle made every one of those
  // throw ERR_INVALID_ARG_TYPE, which broke bridge file transfers (#file-commit).
  // Mode defaults to 0o600 to match the native call's `?? 384`.
  //
  // O_NOFOLLOW on the final component. resolveBeneath's ancestor realpath
  // cannot see through a *dangling* symlink: existsSync() is false for a
  // broken link, so the walk skips past it to the (legitimate) parent and the
  // check passes — then open('w') follows the link and creates the file at its
  // target, outside the root. O_NOFOLLOW closes that atomically: the kernel
  // fails with ELOOP instead of following a final-component symlink.
  const base = rootPathOf(root);
  const target = resolveBeneath(root, segments);
  const nflags = numericFlags(flags) | fs.constants.O_NOFOLLOW;
  const fmode = mode == null ? 0o600 : mode;
  if (target === base) return openFdBeneath(base, base, nflags, fmode);
  try {
    return await inPinnedParent(base, target, (p) => openFdBeneath(base, p, nflags, fmode), closeQuietly);
  } catch (e) {
    if (!e || e.code !== 'ELOOP') throw e;
    // The final component IS a symlink. Native RESOLVE_BENEATH permits links
    // that stay inside the root, so mirror that: resolve it and re-open the
    // realpath (which by definition has no symlink at its final component),
    // anchored the same way. A dangling link cannot be resolved -> denied,
    // which is the escape above.
    let real;
    try {
      real = await fs.promises.realpath(target);
    } catch (_) {
      throw denied('safe-fs: symlinked path escapes root');
    }
    if (real === base || !isWithin(base, real)) {
      throw denied('safe-fs: symlinked path escapes root');
    }
    return inPinnedParent(base, real, (p) => openFdBeneath(base, p, nflags, fmode), closeQuietly);
  }
}

// Shape consumed by the bundle's stat wrapper: plain numbers only. Times are
// split from the bigint nanosecond values so they keep full precision.
const NS_PER_SEC = 1000000000n;

function toRawStat(st) {
  const sec = (ns) => Number(ns / NS_PER_SEC);
  const nsec = (ns) => Number(ns % NS_PER_SEC);
  return {
    dev: Number(st.dev), ino: Number(st.ino), mode: Number(st.mode), nlink: Number(st.nlink),
    uid: Number(st.uid), gid: Number(st.gid), rdev: Number(st.rdev), size: Number(st.size),
    blksize: Number(st.blksize), blocks: Number(st.blocks),
    atimeSec: sec(st.atimeNs), atimeNsec: nsec(st.atimeNs),
    mtimeSec: sec(st.mtimeNs), mtimeNsec: nsec(st.mtimeNs),
    ctimeSec: sec(st.ctimeNs), ctimeNsec: nsec(st.ctimeNs),
    birthtimeSec: sec(st.birthtimeNs), birthtimeNsec: nsec(st.birthtimeNs),
  };
}

// Like resolveBeneath, but the final component is only joined, not realpath'ed:
// stat/handle ops report a final symlink itself, even one pointing outside the
// root, so only the parent chain is checked (and pinned by the caller).
function resolveParentBeneath(root, segments) {
  const segs = Array.isArray(segments) ? segments : [segments];
  if (segs.length === 0) return rootPathOf(root);
  const last = segs[segs.length - 1];
  assertSafeSegment(last);
  return path.join(resolveBeneath(root, segs.slice(0, -1)), last);
}

// lstat of target's final component through its pinned parent (never followed).
async function lstatPinned(base, target) {
  if (target === base) return toRawStat(await fs.promises.lstat(base, { bigint: true }));
  return toRawStat(await inPinnedParent(base, target, (p) => fs.promises.lstat(p, { bigint: true })));
}

// lstat of segments beneath root (an fd from openRootDir). The final component
// is reported as itself, so a symlink yields the link's own stat even when it
// points outside the root; only its parent chain must stay inside. Empty
// segments stat the root. Resolves to the plain-number shape of toRawStat.
async function lstatBeneath(root, segments) {
  const base = rootPathOf(root);
  return lstatPinned(base, resolveParentBeneath(root, segments));
}

// stat of segments beneath root (an fd from openRootDir): like lstatBeneath,
// but a final symlink is followed when, and only when, its realpath stays
// inside the root; a link that leaves the root or dangles is refused with
// EACCES. Resolves to the plain-number shape of toRawStat.
async function statBeneath(root, segments) {
  const base = rootPathOf(root);
  const target = resolveParentBeneath(root, segments);
  const st = await lstatPinned(base, target);
  if ((st.mode & 0o170000) !== 0o120000) return st;
  // Same rule as openBeneath's ELOOP branch: a link is followed only when its
  // realpath stays inside the root; the realpath is then lstat'ed through a
  // pinned parent rather than stat'ed by its (swappable) path.
  let real;
  try {
    real = await fs.promises.realpath(target);
  } catch (_) {
    throw denied('safe-fs: symlinked path escapes root');
  }
  if (real === base || !isWithin(base, real)) {
    throw denied('safe-fs: symlinked path escapes root');
  }
  return lstatPinned(base, real);
}

// Opens the final component itself (O_PATH|O_NOFOLLOW: a symlink yields an fd
// of the link, not its target). The caller owns and closes the fd.
async function statHandleBeneath(root, segments) {
  const base = rootPathOf(root);
  const target = resolveParentBeneath(root, segments);
  const open = async (p, extra) => {
    const fd = await openFd(p, O_PATH | extra, 0);
    try {
      const st = await fdCall(fs.fstat, fd);
      await assertFdBeneath(base, fd);
      return { fd, isSymbolicLink: st.isSymbolicLink() };
    } catch (e) {
      closeQuietly(fd);
      throw e;
    }
  };
  if (target === base) return open(base, fs.constants.O_DIRECTORY);
  return inPinnedParent(base, target, (p) => open(p, fs.constants.O_NOFOLLOW), (r) => closeQuietly(r.fd));
}

// Proves that `segments` under `root` still names the single-linked regular
// file behind `fd` (opened by the caller for writing). Rejects with
// `EMLINK: <reason>` (handle-links:<n>, name-gone, name-not-regular,
// name-other, name-links:<n>); resolves when the name matches or when the
// file behind `fd` has been fully unlinked.
async function verifyLeafBeneath(root, segments, fd) {
  const fstatBig = (f) => fdCall(fs.fstat, f, { bigint: true });
  const fail = (reason) => Object.assign(new Error('EMLINK: ' + reason), { code: 'EMLINK' });
  const gone = async (reason) => {
    if ((await fstatBig(fd)).nlink !== 0n) throw fail(reason);
  };

  const handle = await fstatBig(fd);
  if (!handle.isFile() || handle.nlink === 0n) return;
  if (handle.nlink > 1n) throw fail('handle-links:' + handle.nlink);

  let named;
  try {
    named = await statHandleBeneath(root, segments);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return gone('name-gone');
    throw e;
  }
  try {
    if (named.isSymbolicLink) return await gone('name-not-regular');
    const st = await fstatBig(named.fd);
    if (!st.isFile()) return await gone('name-not-regular');
    const comparable = handle.dev !== 0n && handle.ino !== 0n && st.dev !== 0n && st.ino !== 0n;
    if (comparable && (handle.dev !== st.dev || handle.ino !== st.ino)) return await gone('name-other');
    if (st.nlink !== 1n) return await gone(st.nlink === 0n ? 'name-gone' : 'name-links:' + st.nlink);
  } finally {
    closeQuietly(named.fd);
  }
}

// Entry shape of readdirBeneath. rawName is only present when the on-disk name
// is not valid UTF-8, i.e. when `name` cannot round-trip to the real bytes.
async function toEntry(fd, buf, dirent) {
  const name = buf.toString('utf8');
  const entry = { name };
  if (!Buffer.from(name, 'utf8').equals(buf)) entry.rawName = buf;
  let isFile = dirent.isFile();
  let isDirectory = dirent.isDirectory();
  let isSymbolicLink = dirent.isSymbolicLink();
  if (!isFile && !isDirectory && !isSymbolicLink) {
    // DT_UNKNOWN filesystems: ask the kernel through the pinned directory.
    try {
      const st = await fs.promises.lstat(Buffer.concat([Buffer.from(PROC_FD + fd + '/'), buf]));
      isFile = st.isFile();
      isDirectory = st.isDirectory();
      isSymbolicLink = st.isSymbolicLink();
    } catch (_) {
      // vanished meanwhile: report it as none of the three
    }
  }
  return Object.assign(entry, { isFile, isDirectory, isSymbolicLink });
}

// Lists the directory behind the pinned path p. The directory itself is opened
// O_NOFOLLOW (a symlink is never listed) and read via its fd, so the listing
// cannot be redirected after the check.
async function listDirAt(base, p, maxEntries) {
  if (maxEntries !== undefined && !(Number.isInteger(maxEntries) && maxEntries >= 0)) {
    throw Object.assign(new Error('safe-fs: maxEntries must be a non-negative integer'), { code: 'EINVAL' });
  }
  const c = fs.constants;
  const fd = await openFd(p, c.O_RDONLY | c.O_DIRECTORY | c.O_NOFOLLOW, 0);
  try {
    await assertFdBeneath(base, fd);
    // opendir on the fd's magic link opens a second descriptor of the same
    // directory; entries are pulled one at a time so maxEntries bounds the work.
    const dir = await fs.promises.opendir(PROC_FD + fd, { encoding: 'buffer' });
    const entries = [];
    let truncated = false;
    try {
      for (let d = await dir.read(); d !== null; d = await dir.read()) {
        if (typeof maxEntries === 'number' && entries.length >= maxEntries) {
          truncated = true;
          break;
        }
        const buf = Buffer.isBuffer(d.name) ? d.name : Buffer.from(d.name, 'utf8');
        entries.push(await toEntry(fd, buf, d));
      }
    } finally {
      await dir.close().catch(() => {});
    }
    // The directory can be renamed out of the root while it is being read.
    await assertFdBeneath(base, fd);
    return { entries, truncated };
  } finally {
    closeQuietly(fd);
  }
}

// Lists the directory segments beneath root (an fd from openRootDir); empty
// segments list the root. A final symlink is not followed (ELOOP). maxEntries,
// when given, is a non-negative integer cap on the entries read. Resolves to
// { entries, truncated }: entries as built by toEntry, truncated true when the
// cap cut the listing short.
async function readdirBeneath(root, segments, maxEntries) {
  const base = rootPathOf(root);
  const target = resolveParentBeneath(root, segments);
  if (target === base) return listDirAt(base, base, maxEntries);
  return inPinnedParent(base, target, (p) => listDirAt(base, p, maxEntries));
}

// Removes the empty directory segments beneath root (an fd from openRootDir);
// its parent is pinned and the final component is not followed. The root
// itself is refused with EACCES. _ignoreReadOnly is accepted to match the
// native signature and is ignored on Linux.
async function rmdirBeneath(root, segments, _ignoreReadOnly) {
  const base = rootPathOf(root);
  const target = resolveParentBeneath(root, segments);
  if (target === base) throw denied('safe-fs: cannot remove the root itself');
  return inPinnedParent(base, target, (p) => fs.promises.rmdir(p));
}

// Resolve both names of a two-path op without following either final component;
// the root on either side is refused, as in renameBeneath.
function resolveNamePair(root, fromSegments, toSegments) {
  const base = rootPathOf(root);
  const from = resolveParentBeneath(root, fromSegments);
  const to = resolveParentBeneath(root, toSegments);
  if (from === base || to === base) {
    throw denied('safe-fs: cannot link or rename the root itself');
  }
  return { base, from, to };
}

// Hard-link the entry fromSegments (a final symlink is linked itself, not followed)
// as the new name toSegments. root: root fd; both segment lists are relative to it
// and must be non-empty. EEXIST if toSegments exists.
async function linkBeneath(root, fromSegments, toSegments) {
  const { base, from, to } = resolveNamePair(root, fromSegments, toSegments);
  return inPinnedParent(base, from, (fromP) =>
    inPinnedParent(base, to, (toP) => fs.promises.link(fromP, toP)));
}

// Create the symlink segments -> target. target is stored verbatim and must be a
// non-empty string without NUL; containment is enforced when the link is used.
async function symlinkBeneath(root, segments, target) {
  if (typeof target !== 'string' || target.length === 0 || target.includes('\0')) {
    throw Object.assign(new Error('EINVAL: invalid symlink target'), { code: 'EINVAL' });
  }
  const base = rootPathOf(root);
  const linkPath = resolveParentBeneath(root, segments);
  if (linkPath === base) throw denied('safe-fs: cannot replace the root itself');
  return inPinnedParent(base, linkPath, (p) => fs.promises.symlink(target, p));
}

// link() error codes of a file system without hard links (vfat, exFAT, SMB,
// many FUSE mounts). Only these send a file move to the rename fallback.
const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

// Move the pinned path fromP onto the pinned path toP only if toP is free;
// EEXIST otherwise. Used for directories, which cannot be hard-linked, and for
// files on a file system whose link() is unsupported. This has a
// check-then-rename window: a name created at toP between the lstat and the
// rename is replaced. Both paths stay pinned, so the window cannot leave the root.
async function renameIfNameFree(fromP, toP) {
  try {
    await fs.promises.lstat(toP);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return fs.promises.rename(fromP, toP);
  }
  throw Object.assign(new Error('EEXIST: destination exists'), { code: 'EEXIST' });
}

// Rename fromSegments to toSegments without ever replacing an existing name
// (EEXIST instead). The source itself is moved, a final symlink is not followed.
// A regular file moves by link()+unlink(), which is atomic against a racing
// creator of the destination; where the file system refuses link() it falls
// back to renameIfNameFree and inherits that function's window.
async function renameBeneathOntoFreeName(root, fromSegments, toSegments) {
  const { base, from, to } = resolveNamePair(root, fromSegments, toSegments);
  return inPinnedParent(base, from, (fromP) =>
    inPinnedParent(base, to, async (toP) => {
      if (!(await fs.promises.lstat(fromP)).isFile()) {
        return renameIfNameFree(fromP, toP);
      }
      try {
        await fs.promises.link(fromP, toP);
      } catch (e) {
        if (!e || !LINK_UNSUPPORTED.has(e.code)) throw e;
        return renameIfNameFree(fromP, toP);
      }
      try {
        await fs.promises.unlink(fromP);
      } catch (e) {
        await fs.promises.unlink(toP).catch(() => {});
        throw e;
      }
    }));
}

module.exports = {
  resolveBeneath,
  openRootDir,
  mkdirBeneath,
  unlinkBeneath,
  renameBeneath,
  openBeneath,
  lstatBeneath,
  statBeneath,
  statHandleBeneath,
  verifyLeafBeneath,
  readdirBeneath,
  rmdirBeneath,
  linkBeneath,
  symlinkBeneath,
  renameBeneathOntoFreeName,
};
