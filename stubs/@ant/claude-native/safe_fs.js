'use strict';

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
//
// The ROOT is a raw numeric fd too (asar 2.x and 3.x): openRootDir returns a
// directory fd the caller owns -- it fstats it to pin the root's identity and
// fs.close()s it on dispose; we never close it -- and the bundle also opens a
// root as openRootDir(parent) + openBeneath(..., O_DIRECTORY) and passes THAT
// fd back in as the root of later *Beneath calls. rootPathOf() turns either
// into a path through the kernel's own name for the fd, so the root follows
// its inode: if the root directory is renamed, later ops land where it now
// lives, and every containment check above is made against that new path --
// the same "the pinned directory moved" case as for a parent, one level up.
// A removed root (nlink 0) is refused rather than resolved to its stale name.
//
// A root of "/" is different: no symlink may be travelled through at all.
// The bundle opens "/" as the root on purpose (asar 3.x+: openRootDir of the
// path's filesystem root, then openBeneath of every component) to learn
// whether a path runs through a link -- it maps ELOOP / ENOTDIR to its
// "symlink encountered" error and relies on the native side refusing ANY
// link on the way. Beneath "/" every link target is "in the root", so the
// in-root-links-are-fine rule above would answer that question wrong and let
// an op through a planted link (a/lnk -> ../secret) land outside the tree the
// caller meant. So under a "/" root: every pinned directory's kernel path
// must equal the path asked for (a link anywhere above the final component
// makes them differ -> ELOOP), and openBeneath never re-opens a final link
// through its realpath (O_NOFOLLOW's ELOOP / ENOTDIR surfaces).

const fs = require('fs');
const path = require('path');

function denied(msg) {
  return Object.assign(new Error(msg), { code: 'EACCES' });
}

// A root is either a raw directory fd (the 2.x/3.x contract, from openRootDir
// or from openBeneath(..., O_DIRECTORY)) or the legacy { __safeRoot } object
// the pre-2.x stub handed out, still accepted so nothing else breaks. An fd
// resolves to the kernel's path for it, and that path must still name the
// same directory inode right now -- otherwise (closed fd, a file, a removed
// root, a path swapped since) the op is refused with EACCES.
function rootPathOf(root) {
  if (typeof root === 'number') {
    if (!Number.isInteger(root) || root < 0 || root > 0x7fffffff) {
      throw denied('safe-fs: invalid root fd');
    }
    let real, st, now;
    try {
      real = fs.readlinkSync(PROC_FD + root);
      st = fs.fstatSync(root);
    } catch (_) {
      throw denied('safe-fs: root fd is not open (or /proc is not mounted)');
    }
    if (!path.isAbsolute(real) || !st.isDirectory() || st.nlink === 0) {
      throw denied('safe-fs: root fd is not a live directory');
    }
    try { now = fs.statSync(real); } catch (_) { now = null; }
    if (!now || now.dev !== st.dev || now.ino !== st.ino) {
      throw denied('safe-fs: root fd no longer matches its path');
    }
    return real;
  }
  if (!root || typeof root.__safeRoot !== 'string') {
    throw denied('safe-fs: a handle from openRootDir is required');
  }
  return root.__safeRoot;
}

// Join root + single-component segments and prove the result stays within the
// root, rejecting separators, '.', '..', NUL, and symlinked-ancestor escapes.
// finalNoFollow is for an op that never dereferences its final component
// (lstat, rmdir, an O_PATH|O_NOFOLLOW open): the realpath check then starts at
// the parent, so a final symlink -- even one pointing out of the root -- is
// the op's subject rather than a path it travels through. Without it the walk
// realpaths the link itself and refuses a link that is only being looked at.
function resolveBeneath(root, segments, finalNoFollow) {
  const base = rootPathOf(root);
  const segs = Array.isArray(segments) ? segments : [segments];
  for (const s of segs) {
    if (typeof s !== 'string' || s.length === 0 ||
        s === '.' || s === '..' ||
        s.indexOf('/') >= 0 || s.indexOf('\\') >= 0 || s.indexOf('\0') >= 0) {
      throw denied('safe-fs: unsafe path segment: ' + String(s));
    }
  }
  const target = path.resolve(base, ...segs);
  if (!isWithin(base, target)) {
    throw denied('safe-fs: path escapes root');
  }
  // Symlink defense: the nearest EXISTING ancestor must realpath within base,
  // so a symlink in the existing portion of the chain can't redirect the op.
  let cur = finalNoFollow && segs.length > 0 ? path.dirname(target) : target;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  let realCur;
  try { realCur = fs.realpathSync(cur); } catch (_) { realCur = cur; }
  if (!isWithin(base, realCur)) {
    throw denied('safe-fs: symlinked path escapes root');
  }
  return target;
}

async function openRootDir(rootPath) {
  if (typeof rootPath !== 'string' || !path.isAbsolute(rootPath)) {
    throw Object.assign(new Error('openRootDir: absolute path required'), { code: 'EINVAL' });
  }
  // realpath first: the root path itself may legitimately be a symlink (a
  // relocated ~/.config). Throws ENOENT if it doesn't exist -- the failure the
  // caller already handles. Then open the canonical directory O_NOFOLLOW, so
  // a link swapped in at its name since is refused rather than opened.
  //
  // Returns a RAW numeric fd, as the native module does. O_PATH is enough:
  // the bundle only ever fstats the root, closes it, or hands it back to
  // these functions -- it never reads, lists or fsyncs through it -- and
  // O_PATH needs no read permission on the root (a 0733 drop box still
  // opens). Pre-O_PATH kernels (EINVAL) fall back to a read open.
  const real = await fs.promises.realpath(rootPath);
  const c = fs.constants;
  const notDir = () => Object.assign(
    new Error('openRootDir: not a directory: ' + rootPath), { code: 'ENOTDIR' });
  let fd;
  try {
    try {
      fd = await openFd(real, O_PATH | c.O_DIRECTORY | c.O_NOFOLLOW);
    } catch (e) {
      if (!e || e.code !== 'EINVAL') throw e;
      fd = await openFd(real, c.O_RDONLY | c.O_DIRECTORY | c.O_NOFOLLOW);
    }
  } catch (e) {
    if (e && e.code === 'ENOTDIR') throw notDir();
    throw e;
  }
  try {
    if (!(await fdCall(fs.fstat, fd)).isDirectory()) throw notDir();
  } catch (e) {
    closeQuietly(fd);
    throw e;
  }
  return fd;
}

const PROC_FD = '/proc/self/fd/';

// The filesystem root is its own special case: base + sep would be "//",
// which no real path starts with, so a root of "/" (3.x opens one to probe
// whether a path runs through a link) would refuse every path beneath it.
function isWithin(base, p) {
  if (base === path.sep) return p.startsWith(path.sep);
  return p === base || p.startsWith(base + path.sep);
}

// Under a root of "/" no link may be traversed (see the header).
function linksForbidden(base) {
  return base === path.sep;
}

function symlinkEncountered(p) {
  return Object.assign(
    new Error('ELOOP: a symbolic link is in the path beneath a "/" root: \'' + p + '\''),
    { code: 'ELOOP', errno: -40, path: p });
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
// Returns { fd, real }; the caller owns the fd. lexical is the plain path the
// caller asked for (dirPath may be a /proc/self/fd/N/<name> anchor): under a
// "/" root the fd's kernel path must equal it, or a link was followed on the
// way -- ELOOP. The check is on the opened fd, so it is not check-then-use.
async function openDirBeneath(base, dirPath, lexical) {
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
    if (linksForbidden(base) && real !== path.resolve(lexical === undefined ? dirPath : lexical)) {
      throw symlinkEncountered(lexical === undefined ? dirPath : lexical);
    }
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
  const dir = await openDirBeneath(base, path.dirname(absPath), path.dirname(absPath));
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
  const o = opts || {};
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
        next = await openDirBeneath(base, p, path.join(dir.real, seg));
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

async function unlinkBeneath(root, segments) {
  const base = rootPathOf(root);
  const target = resolveBeneath(root, segments, true); // unlink(2) never follows the final name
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

// fileOnly (19.x, the 4th argument; the VM uploads rename passes
// { fileOnly: true }): the source must be a regular file, judged without
// following it, or the rename is refused with code EFTYPE -- the BSD errno the
// bundle maps to its "not a regular file" error. The source is then resolved
// with finalNoFollow, so a symlink source -- even one pointing out of the
// root -- is refused as EFTYPE (it is what is being renamed) rather than
// EACCES. The check is an lstat through the pinned parent right before the
// rename: check-then-act, so a file swapped for something else in between
// is still renamed (rename(2) moves the entry, it never follows or opens it).
async function renameBeneath(root, fromSegments, toSegments, fileOnly) {
  const base = rootPathOf(root);
  const onlyFile = fileOnly === true;
  const from = resolveBeneath(root, fromSegments, onlyFile);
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
      if (onlyFile && !(await fs.promises.lstat(fromP)).isFile()) {
        throw Object.assign(new Error('EFTYPE: not a regular file, rename \'' + from + '\''),
          { code: 'EFTYPE', syscall: 'rename', path: from });
      }
      await inheritReplacedMode(base, fromP, toP);
      return fs.promises.rename(fromP, toP);
    }));
}

// --- No-clobber ops (asar 5.x: SafeRoot.renameOntoFreeName / SafeRoot.link) ---
//
// Both reached unguarded through getClaudeNativeOrThrow. Neither result is
// read; the callers act on the error code alone.

function alreadyExists(target, syscall) {
  return Object.assign(
    new Error('EEXIST: file already exists, ' + syscall + ' \'' + target + '\''),
    { code: 'EEXIST', errno: -17, syscall, path: target });
}

// rename(2) that NEVER replaces its destination -- renameat2(RENAME_NOREPLACE)
// on the native side. The 5.x docs/projects import writes each file to a temp
// name, then lands it with this: EEXIST means the name is "taken" (the user's
// file stays untouched), ENOENT that the temp file vanished, EBUSY is retried,
// and any other code switches the rest of that import to writing in place.
// Both final components are the op's subjects, never followed: an existing
// symlink at the destination -- even one pointing out of the root -- is a
// taken name (EEXIST), not a path to realpath and refuse.
//
// Node has no renameat2, so for a regular file (or symlink) source this is
// link(2) + unlink(2): link() fails EEXIST atomically when the name is taken,
// and never follows a symlink source on Linux. The two steps are not one
// atomic rename -- for a moment both names exist (nlink 2), and a crash in
// between leaves the temp name behind (the caller sweeps its own stale temp
// files). If the unlink fails, the new name is taken back (only if it is still
// the same inode) and the error surfaces, so the caller never sees a "landed"
// file that also remains at its temp name -- that take-back is itself
// check-then-act (lstat, then unlink), so a file swapped in at the new name
// in between could be the one removed. Filesystems without hard links, and
// fs.protected_hardlinks refusing a file we do not own, fail EPERM: that
// surfaces as-is and never falls back to a clobbering rename(2). The 19.x
// SafeRoot retries only EBUSY off win32 (6 tries, 100 ms doubling to
// 3200 ms); EPERM / EACCES are retried only when process.platform is win32,
// so here EPERM reaches the caller at once, without a retry.
//
// A DIRECTORY source cannot be hard-linked, so it gets lstat-the-destination
// then rename(2). That is check-then-act: rename(2) will replace whatever
// shape-compatible entry appears at the destination between the check and
// the rename -- an EMPTY directory (a non-empty one fails ENOTEMPTY, a file
// ENOTDIR) -- and if the source itself is swapped for a FILE in that window,
// the rename moves that file and replaces a FILE created at the destination.
// No 5.x caller passes a directory.
async function renameBeneathOntoFreeName(root, fromSegments, toSegments) {
  const base = rootPathOf(root);
  const from = resolveBeneath(root, fromSegments, true);
  const to = resolveBeneath(root, toSegments, true);
  if (from === base || to === base) {
    throw denied('safe-fs: cannot rename the root itself');
  }
  await inPinnedParent(base, from, (fromP) =>
    inPinnedParent(base, to, async (toP) => {
      const src = await fs.promises.lstat(fromP); // a missing source is ENOENT
      if (src.isDirectory()) {
        try {
          await fs.promises.lstat(toP);
        } catch (e) {
          if (e && e.code === 'ENOENT') return fs.promises.rename(fromP, toP);
          throw e;
        }
        throw alreadyExists(to, 'rename');
      }
      await fs.promises.link(fromP, toP);
      try {
        await fs.promises.unlink(fromP);
      } catch (e) {
        try {
          const dst = await fs.promises.lstat(toP);
          if (dst.dev === src.dev && dst.ino === src.ino) await fs.promises.unlink(toP);
        } catch (_) { /* leave it: better a duplicate than a lost file */ }
        throw e;
      }
    }));
}

// link(2) beneath the root: a new name for an existing file. Fails EEXIST if
// the new name is taken (the 5.x branch copy ignores exactly that), never
// replaces it, and does not follow a symlink at the existing name (Linux
// link(2) links the symlink itself, as linkat without AT_SYMLINK_FOLLOW does).
// A directory source fails EPERM, from the kernel.
async function linkBeneath(root, existingSegments, newSegments) {
  const base = rootPathOf(root);
  const from = resolveBeneath(root, existingSegments, true);
  const to = resolveBeneath(root, newSegments, true);
  if (from === base || to === base) {
    throw denied('safe-fs: cannot link the root itself');
  }
  await inPinnedParent(base, from, (fromP) =>
    inPinnedParent(base, to, (toP) => fs.promises.link(fromP, toP)));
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

function numericFlags(flags) {
  if (flags == null) return FLAG_MAP.r;
  if (typeof flags === 'number') return flags;
  if (typeof flags === 'string' && Object.prototype.hasOwnProperty.call(FLAG_MAP, flags)) {
    return FLAG_MAP[flags];
  }
  throw denied('safe-fs: unsupported open flags: ' + String(flags));
}

// The bundle hard-codes one macOS open flag: 1074790400 = 0x40100000, Darwin's
// O_SEARCH (O_EXEC 0x40000000 | O_DIRECTORY 0x100000), for "open this
// directory only to look things up beneath it" (19.x, its traverse-only root
// open). Passed through as a number it means __O_SYNC plus an unused bit on
// Linux -- no O_DIRECTORY -- so a regular file opened instead of failing
// ENOTDIR, and a search-only (0300) directory failed EACCES on the read open.
// O_PATH | O_DIRECTORY is the Linux equivalent: directories only, no read
// permission needed, and the fd can only be used as a lookup anchor (which is
// all the bundle does with it -- it becomes the root of later *Beneath ops).
// openBeneath adds O_NOFOLLOW, so a final symlink is refused (ENOTDIR).
const DARWIN_O_SEARCH = 0x40100000;

function linuxFlags(nflags) {
  if ((nflags & DARWIN_O_SEARCH) === DARWIN_O_SEARCH) {
    return O_PATH | fs.constants.O_DIRECTORY;
  }
  return nflags;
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
  const nflags = linuxFlags(numericFlags(flags)) | fs.constants.O_NOFOLLOW;
  const fmode = mode == null ? 0o600 : mode;
  if (target === base) return openFdBeneath(base, base, nflags, fmode);
  try {
    return await inPinnedParent(base, target, (p) => openFdBeneath(base, p, nflags, fmode), closeQuietly);
  } catch (e) {
    if (!e || e.code !== 'ELOOP') throw e;
    // Under a "/" root a final link is the answer the caller is asking for
    // ("does this path run through a link?"), never something to follow.
    if (linksForbidden(base)) throw e;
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

// --- Read-side ops (asar 3.x: SafeRoot.stat / readdir / rmdir) ---
//
// The 3.x bundle reaches these unguarded through getClaudeNativeOrThrow, so a
// missing member surfaced as "X is not a function" from every SafeRoot that
// stats, lists or removes a directory. Same model as the write side: segments
// through resolveBeneath, the final component looked up through a pinned and
// verified parent fd, never followed, and the parent re-verified after the op.
// An empty segment list names the root itself, which has no parent of ours
// to pin -- it is pinned and verified directly instead (stat(".") and
// readdir() both reach the native call that way).

// lstat (bigint, for whole nanoseconds) the final component, unfollowed.
// lstat on "/proc/self/fd/N/<name>" follows the magic link to the pinned
// directory and stops there: the final component is never dereferenced.
async function lstatPinned(base, target) {
  if (target === base) {
    const dir = await openDirBeneath(base, base);
    try {
      return await fdCall(fs.fstat, dir.fd, { bigint: true });
    } finally {
      closeQuietly(dir.fd);
    }
  }
  return inPinnedParent(base, target, (p) => fs.promises.lstat(p, { bigint: true }));
}

const NS_PER_SEC = 1000000000n;

// The plain record the native module returns. The bundle's own Stats class
// copies dev/ino/mode/nlink/uid/gid/rdev/size/blksize/blocks and derives the
// *Ms times from *Sec + *Nsec, so those split fields are what matter -- a
// record without them gives NaN mtimes, and every "older than N days" sweep
// silently stops matching. Everything is a Number, never a bigint: callers
// compare Number(a.ino) !== b.ino against it. The *Ms fields and the
// is* booleans are extras for a caller that reads the record directly.
function statRecord(st) {
  const rec = {
    dev: Number(st.dev),
    ino: Number(st.ino),
    mode: Number(st.mode),
    nlink: Number(st.nlink),
    uid: Number(st.uid),
    gid: Number(st.gid),
    rdev: Number(st.rdev),
    size: Number(st.size),
    blksize: Number(st.blksize),
    blocks: Number(st.blocks),
    isFile: st.isFile(),
    isDirectory: st.isDirectory(),
    isSymbolicLink: st.isSymbolicLink(),
  };
  for (const k of ['atime', 'mtime', 'ctime', 'birthtime']) {
    const ns = st[k + 'Ns'];
    rec[k + 'Sec'] = Number(ns / NS_PER_SEC);
    rec[k + 'Nsec'] = Number(ns % NS_PER_SEC);
    rec[k + 'Ms'] = Number(ns) / 1e6;
  }
  return rec;
}

function kindOf(st) {
  if (st.isSymbolicLink()) return 'symlink';
  if (st.isDirectory()) return 'directory';
  if (st.isFile()) return 'file';
  return 'other';
}

async function lstatBeneath(root, segments) {
  const base = rootPathOf(root);
  const target = resolveBeneath(root, segments, true);
  return statRecord(await lstatPinned(base, target));
}

// Returns the KIND of the final component -- 'file', 'directory', 'symlink'
// or 'other' -- not a stat record, and does not follow a final symlink. The
// one 3.x consumer that reads the value probes whether a path runs through a
// link with `await statBeneath(root, segs) === "symlink"`; a following stat
// could never answer that. (Its other caller only tests for ENOENT.) Nothing
// is followed, so an out-of-root final link is reported, not escaped through.
async function statBeneath(root, segments) {
  const base = rootPathOf(root);
  const target = resolveBeneath(root, segments, true);
  return kindOf(await lstatPinned(base, target));
}

// Opens the final component O_PATH|O_NOFOLLOW -- a symlink is pinned as the
// link itself, never followed -- and returns { fd, isSymbolicLink, ...record }
// with a RAW numeric fd the caller fstats and then fs.close()s. (3.x only
// takes this path on win32; it is here so the member exists everywhere.)
// The fd is closed on every failure after the open.
async function statHandleBeneath(root, segments) {
  const base = rootPathOf(root);
  const target = resolveBeneath(root, segments, true);
  const describe = async (fd) => {
    try {
      const st = await fdCall(fs.fstat, fd, { bigint: true });
      await assertFdBeneath(base, fd);
      return { fd, ...statRecord(st) };
    } catch (e) {
      closeQuietly(fd);
      throw e;
    }
  };
  if (target === base) {
    const dir = await openDirBeneath(base, base);
    return describe(dir.fd);
  }
  return inPinnedParent(base, target,
    async (p) => describe(await openFd(p, O_PATH | fs.constants.O_NOFOLLOW)),
    (r) => closeQuietly(r.fd));
}

// Lists a directory beneath the root as { entries, truncated }. Entries are
// plain { name, isFile, isDirectory, isSymbolicLink } with BOOLEAN flags: the
// bundle reads them as properties (`if (e.isSymbolicLink) throw`), so a
// Dirent's methods -- always truthy -- would make every entry look like a
// link. truncated means more than maxEntries entries existed; at most
// maxEntries are returned (the caller trims to that anyway), and listing
// stops there instead of reading a huge directory to the end.
//
// The directory is opened O_PATH|O_DIRECTORY|O_NOFOLLOW beneath its pinned
// parent, so a symlink in its place fails (ELOOP / ENOTDIR, which the caller
// maps to its link error) rather than being listed through, and it is read
// back through "/proc/self/fd/N" -- the pinned inode, whatever has been
// swapped in at its name since.
async function readdirBeneath(root, segments, maxEntries) {
  const base = rootPathOf(root);
  const target = resolveBeneath(root, segments);
  const limit = maxEntries == null ? Infinity : maxEntries;
  const c = fs.constants;
  const list = async (fd) => {
    const entries = [];
    let truncated = false;
    // for-await closes the Dir on completion, break and throw alike.
    for await (const d of await fs.promises.opendir(PROC_FD + fd)) {
      if (entries.length >= limit) { truncated = true; break; }
      entries.push({
        name: d.name,
        isFile: d.isFile(),
        isDirectory: d.isDirectory(),
        isSymbolicLink: d.isSymbolicLink(),
      });
    }
    await assertFdBeneath(base, fd);
    return { entries, truncated };
  };
  if (target === base) {
    const { fd } = await openDirBeneath(base, base);
    try { return await list(fd); } finally { closeQuietly(fd); }
  }
  return inPinnedParent(base, target, async (p) => {
    const dfd = await openFd(p, O_PATH | c.O_DIRECTORY | c.O_NOFOLLOW);
    try { return await list(dfd); } finally { closeQuietly(dfd); }
  });
}

// rmdir does not follow its final component: a symlink there is ENOTDIR,
// never the directory it points at. ENOTEMPTY / ENOENT / ENOTDIR pass through
// unchanged; the caller tests those codes.
async function rmdirBeneath(root, segments) {
  const base = rootPathOf(root);
  const target = resolveBeneath(root, segments, true);
  if (target === base) throw denied('safe-fs: cannot remove the root itself');
  return inPinnedParent(base, target, (p) => fs.promises.rmdir(p));
}

// --- asar 19.x: post-open leaf check, symlink creation, mount and process probes ---

// The 19.x refusal shape: an Error whose message is "EMLINK: <token>" and whose
// code is EMLINK. The caller strips the "EMLINK: " prefix and parses the token
// (/^(handle|name)-links:(\d+)$/, or name-gone / name-other / name-not-regular)
// into its own "file has other names" / "name changed after open" error.
function emlink(token) {
  return Object.assign(new Error('EMLINK: ' + token), { code: 'EMLINK' });
}

// Throw the name-* refusal only while the opened file still has a name: once
// its link count is 0 it was deleted or renamed over after the open, which the
// caller treats as harmless (its writes go nowhere visible).
async function refuseIfStillLinked(fd, token) {
  const st = await fdCall(fs.fstat, fd, { bigint: true });
  if (st.nlink !== 0n) throw emlink(token);
}

// verifyLeafBeneath(root, segments, fd): after the 19.x bundle opens an
// EXISTING file through openBeneath (without allowMultiLink), it asks the
// native module to prove that the fd still is the single-named regular file
// at root/segments. On win32 the bundle runs the same check in JS (RLe); this
// is that check ported to Linux. The rules match RLe's except one mapping:
// RLe reports name-gone only for ENOENT / ENOTDIR, while this also reports it
// for ELOOP (under a "/" root a link above the name is ELOOP) -- both refuse,
// only the token differs. The caller's fd is the RAW number
// openBeneath returned; it is fstat'ed, never closed here. Resolves undefined.
//   - the fd is not a regular file, or has no names left: pass;
//   - the fd has more than one name: "handle-links:N" (a hard link could let
//     a write through this name reach a file somewhere else);
//   - nothing at the name (ENOENT, or ENOTDIR from a swapped parent, or
//     ELOOP from a link above it under a "/" root): "name-gone";
//   - a symlink or a non-file at the name: "name-not-regular" -- so a file
//     reached through an in-root symlink (which openBeneath follows) is
//     refused here, as the bundle's own win32 check refuses it;
//   - a different inode at the name: "name-other";
//   - the name's file has another link count: "name-links:N" (0: "name-gone").
// Every name-* refusal applies only while the fd still has a name (above).
// The name is looked up through a pinned parent and never followed. An escape
// is EACCES from resolveBeneath and surfaces unchanged; ELOOP / ENOTDIR are
// never thrown (the caller would map them to its path-escape error).
async function verifyLeafBeneath(root, segments, fd) {
  const handle = await fdCall(fs.fstat, fd, { bigint: true });
  if (!handle.isFile() || handle.nlink === 0n) return;
  if (handle.nlink > 1n) throw emlink('handle-links:' + handle.nlink);
  const base = rootPathOf(root);
  let leaf;
  try {
    const target = resolveBeneath(root, segments, true);
    leaf = await lstatPinned(base, target);
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR' || e.code === 'ELOOP')) {
      return refuseIfStillLinked(fd, 'name-gone');
    }
    throw e;
  }
  if (leaf.isSymbolicLink() || !leaf.isFile()) return refuseIfStillLinked(fd, 'name-not-regular');
  if (leaf.dev !== handle.dev || leaf.ino !== handle.ino) return refuseIfStillLinked(fd, 'name-other');
  if (leaf.nlink !== 1n) {
    return refuseIfStillLinked(fd, leaf.nlink === 0n ? 'name-gone' : 'name-links:' + leaf.nlink);
  }
}

// symlinkBeneath(root, segments, target): create a symlink named by segments,
// holding `target` verbatim (it is link CONTENT, never resolved or checked
// here -- the 19.x worktree copy filters link targets itself before it asks).
// The new name is the op's subject: resolved with finalNoFollow, created
// through a pinned parent, and symlink(2) never follows or replaces an
// existing entry, so a taken name -- even one taken by a link pointing out of
// the root -- fails EEXIST (the caller unlinks and retries on exactly that).
async function symlinkBeneath(root, segments, target) {
  if (typeof target !== 'string' || target.length === 0 || target.indexOf('\0') >= 0) {
    throw Object.assign(new Error('symlinkBeneath: a non-empty link target string is required'),
      { code: 'EINVAL' });
  }
  const base = rootPathOf(root);
  const p = resolveBeneath(root, segments, true);
  if (p === base) throw alreadyExists(p, 'symlink');
  await inPinnedParent(base, p, (lp) => fs.promises.symlink(target, lp));
}

// mountsInMacFolder(path): SYNCHRONOUS. The 19.x bundle calls it before an
// rm -rf by path (only when its "delete temp folders by path" switch is on)
// and refuses the delete with EBUSY "something is mounted in it" when the
// list is non-empty, null (it throws), or the call throws. So: every mount
// point AT or BENEATH the given path, from /proc/self/mountinfo (field 5,
// with the kernel's \NNN octal escapes decoded). Any doubt -- a relative
// path, an unreadable mountinfo -- is null, never [] (an empty list would
// let rm -rf walk into a mounted filesystem).
function decodeMountField(s) {
  return s.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
}

function mountsInMacFolder(folder) {
  if (typeof folder !== 'string' || !path.isAbsolute(folder)) return null;
  const dir = path.resolve(folder);
  // mountinfo lists kernel-canonical paths, so a folder reached through a
  // symlink (a relocated ~/.config, say) must also be matched by its realpath,
  // or a mount beneath it would read as "nothing mounted". A folder that does
  // not exist has nothing mounted beneath it; any other realpath failure is
  // doubt, so null.
  let real;
  try {
    real = fs.realpathSync(dir);
  } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    return null;
  }
  let text;
  try {
    text = fs.readFileSync('/proc/self/mountinfo', 'utf8');
  } catch (_) {
    return null;
  }
  const out = [];
  for (const line of text.split('\n')) {
    const fields = line.split(' ');
    if (fields.length < 5) continue;
    const mp = decodeMountField(fields[4]);
    if ((isWithin(dir, mp) || isWithin(real, mp)) && !out.includes(mp)) out.push(mp);
  }
  return out;
}

// anyProcessRunsFrom(path, exeName): "is a program under this folder running
// right now?", asked before an old Claude Code version folder is removed or a
// fixed-path copy is replaced. Always yes: fail-closed, the callers then keep
// the folder (a version that might be in use is never deleted). The cost is
// that old versions under userData/claude-code are not pruned by that path.
async function anyProcessRunsFrom(_folder, _exeName) {
  return true;
}

module.exports = {
  resolveBeneath,
  openRootDir,
  mkdirBeneath,
  unlinkBeneath,
  renameBeneath,
  renameBeneathOntoFreeName,
  linkBeneath,
  openBeneath,
  statBeneath,
  lstatBeneath,
  statHandleBeneath,
  readdirBeneath,
  rmdirBeneath,
  verifyLeafBeneath,
  symlinkBeneath,
  mountsInMacFolder,
  anyProcessRunsFrom,
};
