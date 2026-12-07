'use strict';

// ============================================================================
// BRIDGE SHELL SANDBOX (device_bash from a claude.ai chat)
// ============================================================================
// A claude.ai chat linked to this computer runs `device_bash` through Claude
// Desktop, which hands it to the swift addon's vm.spawn() as
//
//   vm.spawn(id, "rcw-<session>", "bash", ["-c", <script>],
//            "/sessions/rcw-<session>", env, mounts, ...)
//
// On macOS that lands in the Cowork VM: the connected folders appear at
// $HOME/mnt/<name>, nothing else on the machine is reachable, a folder in
// "rw" mode can be written but not deleted from, and "rwd" (after the user
// grants delete permission) can. Without this module the stub ran it as plain
// host bash in the install directory, with the user's HOME, D-Bus and network,
// and never mounted the folders (docs/FAQ.md, "device_bash").
//
// This module rebuilds the VM's shape with bubblewrap, always, and fails
// closed. It is separate from the opt-in CLAUDE_COWORK_SANDBOX profile in
// process_manager.js, which serves Cowork CLI sessions and keeps the host
// filesystem readable; that flag neither enables nor disables this one.
//
// Layout inside the sandbox (bwrap starts from an empty root):
//   /usr, /etc                read-only from the host; /bin, /lib... as on host
//   /proc                     fresh
//   /dev                      fresh and read-only; /dev/shm a capped tmpfs
//   /tmp, /var/tmp            private, capped tmpfs
//   /sessions/<name>          HOME: private, capped tmpfs; the working dir
//   /sessions/<name>/mnt  ->  symlink to /bridge/mnt
//   /bridge/mnt/<folder>      each connected folder, bound ro or rw by mode
//   /run/<resolver dir>       only when network is on, so DNS resolves
//   everything else           read-only (the root is remounted read-only last)
// No real home directory, no session bus, no display, no agent sockets.
// The environment is rebuilt from scratch (--clearenv).
//
// The folders sit outside HOME (reached through the mnt symlink) because
// Landlock rights are inherited down the directory tree: HOME needs full
// rights for caches and scratch files, and those must not leak onto an "rw"
// folder mounted beneath it.
//
// Folder names are the app's: the folder's own name (with its parent
// prepended, "parent--name", when two collide), any characters except "/",
// "\" and NUL. Only names that can't be one path component are refused.
//
// Mount modes are the app's grammar: ro, rw or rwd, optionally followed by
// "+hide" or "+hide+glob" with a `hide` list. The app sends a hide list when
// a connected folder contains something it protects (a credential folder,
// its own data, ~/Documents/Claude): the VM must keep those out of reach.
// Each hidden folder gets an empty, read-only, mode-000 tmpfs on top; each
// hidden file gets /dev/null bound over it (unreadable in the sandbox). Both
// are mount points, so they can't be removed or renamed. Hidden paths are
// resolved through the folder's own open descriptor, never followed through
// a symbolic link; a glob entry ("match": "leaf-glob") is expanded against
// the folder's contents when the call starts. An unknown mode, a malformed
// hide entry or more than MAX_HIDDEN items refuses the folder. A folder with
// delete rights that hides something inside a subfolder runs without them,
// so the subfolder can't be renamed out from under its cover.
//
// Which folder gets mounted: the path the app sends must already be the real
// path. The one difference allowed is the home prefix spelled as the passwd
// home (/home/u) when the real home is elsewhere (/var/home/u); below it, no
// component may be a symbolic link. Otherwise a chat with delete permission on
// folder A could swap a connected A/sub for a link and have the next call
// mount the link's target. Each folder is opened (O_PATH|O_NOFOLLOW) and
// checked through /proc/self/fd, and bwrap binds the directory that open
// descriptor holds (--bind-fd; bwrap re-checks the inode after mounting), so
// a swap after the check can't redirect the mount.
//
// Deletes: Landlock, applied by a small Python helper inside the sandbox just
// before it execs bash. "rw" folders get write/create/truncate but not
// remove-file, remove-dir or cross-directory rename; "rwd" folders get
// everything. If any folder is "rw" and Landlock or python3 is unavailable,
// the spawn is refused rather than run without delete protection.
//
// Network: off (--unshare-net) unless the user opts in. With it on, the
// sandbox shares this computer's network namespace: it reaches the internet,
// the LAN (a NAS, a router's admin page) and every service listening on
// localhost (a local AI server, a TTS service on 127.0.0.1:3000). Abstract
// Unix sockets live in the network namespace too; where the kernel offers
// Landlock ABI 6 the helper scopes them, so the sandbox can't connect to ones
// created outside it (an X11 or D-Bus abstract socket, for instance). Opt-ins
// live in $XDG_CONFIG_HOME/claude-cowork/bridge.json, read on every spawn:
//   { "network": true,
//     "readOnlyFiles": ["~/.clasprc.json"],
//     "refuse": ["~/dev/claude-warden"] }
// readOnlyFiles are bound read-only at the same path under the sandbox HOME,
// so `~/.clasprc.json` still resolves for a tool run in the sandbox.
// Like folders, they must be real paths with no symbolic link below the home
// prefix. The file carries a safety list, so if it exists but can't be read
// or parsed, or "refuse" is malformed, the call is refused.
//
// Protected places come in three tiers (lists below). Never mounted: the
// opt-in file's folder, the app's own state, this install (wherever it was
// put), credential stores and signed-in apps; a folder that is, sits inside,
// or contains one is refused. Hidden: Claude Desktop's own folders and the
// user's "refuse" entries; connecting one (or something inside it) is
// refused, and a folder that contains one gets it hidden. Read-only: places where a written file
// later runs as the user, and folders on $PATH; a folder that is or contains
// one (or, for the list, sits inside one) is mounted read-only. So a chat
// can't edit its own opt-ins or plant code for the next login.
//
// Size limits: each in-memory filesystem has a cap (constants below), so one
// command can't fill RAM through /tmp. Processes' own memory and count are not
// capped; that needs a cgroup, which this module does not set up.
//
// Differences from the VM that remain: Landlock refuses a delete with
// "Permission denied" (EACCES), not "Operation not permitted"; there is no
// per-host egress allowlist (network is all or nothing); and the sandbox's
// PID 1 is bwrap.

const fs = require('fs');
const os = require('os');
const path = require('path');

const BRIDGE_PROCESS_NAME_RE = /^rcw-[a-z0-9]{1,28}$/;
const BRIDGE_MOUNT_ROOT = '/bridge/mnt';
const BRIDGE_PATH = '/usr/local/bin:/usr/bin:/bin';
const PYTHON_CANDIDATES = ['/usr/bin/python3', '/usr/libexec/platform-python'];
const BASH_PATH = '/usr/bin/bash';
// $1: highest descriptor to keep; the rest is the command to exec. A number
// listed under /proc/self/fd is closed unless it is <= $1 (the glob's own
// directory fd is gone by the time its name is tried; that close fails
// quietly). Exit 127 when bwrap is not on PATH, as a failed exec would.
const CLOSE_INHERITED_FDS_THEN_EXEC = 'keep=$1; shift; '
  + 'for f in /proc/self/fd/*; do n=${f##*/}; case $n in (*[!0-9]*|"") continue;; esac; '
  + 'if [ "$n" -gt "$keep" ]; then eval "exec $n>&-" 2>/dev/null; fi; done; '
  + 'exec "$@"';

// Size caps (bytes) for the sandbox's in-memory filesystems.
const MIB = 1024 * 1024;
const TMP_SIZE = 512 * MIB; //      /tmp
const VAR_TMP_SIZE = 64 * MIB; //   /var/tmp
const HOME_SIZE = 512 * MIB; //     /sessions, which holds the sandbox HOME
const SHM_SIZE = 64 * MIB; //       /dev/shm
const HIDE_SIZE = 4096; //          each hidden folder's stand-in (read-only, empty)

// Most items one folder may hide (after glob expansion); more refuses it.
const MAX_HIDDEN = 256;

// Bubblewrap options this plan uses and the release that added each (checked
// in bubblewrap's git history): --remount-ro 0.1.2, --perms 0.5.0 (applies to
// --tmpfs), --size 0.7.0 (from then on --perms and --size may both precede one
// --tmpfs), --disable-userns 0.8.0, --bind-fd/--ro-bind-fd 0.10.0. The probe
// below refuses device_bash on anything that lacks one of them.
const MIN_BWRAP_VERSION = '0.10.0';

// Linux open(2) flag, not exposed by Node: same value on x86_64 and aarch64.
const O_PATH = fs.constants.O_PATH || 0o10000000;

// Landlock ABI that added scoping of abstract Unix sockets.
const LANDLOCK_SCOPE_ABI = 6;

// Protected places, relative to the real home. Entries under .config,
// .local/share and .local/state also count under $XDG_CONFIG_HOME,
// $XDG_DATA_HOME and $XDG_STATE_HOME when those are set, and each entry also
// counts at its real path when it is a symbolic link (a dotfile manager's
// ~/.config -> ~/dotfiles/config).
//
// Never mounted: a folder that is, sits inside, or contains one of these is
// refused. Reading them leaks secrets or the app's own state. "Contains"
// refuses rather than hides, because the folders that contain these are
// configuration folders, and this list can't name every secret in them.
const NEVER_RELATIVE = [
  // Keys, tokens and credential stores.
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.password-store', '.pki',
  '.netrc', '.git-credentials', '.config/git', // git's credential store may be .config/git/credentials
  '.cargo', '.gradle', '.m2', '.android', '.terraform.d', // registry tokens, adbkey
  '.config/gcloud', '.config/gh', '.config/op', '.config/hub', '.config/rclone',
  '.config/github-copilot', '.config/containers', '.local/share/containers',
  '.local/share/keyrings', '.local/share/kwalletd',
  // Browser profiles and other signed-in apps.
  '.mozilla', '.config/google-chrome', '.config/chromium', '.config/BraveSoftware',
  '.config/microsoft-edge', '.config/vivaldi',
  '.var', // Flatpak apps' own data, Flatpak browsers' profiles included
  '.steam', '.local/share/Steam',
  // What Claude Desktop itself protects, and this compat layer.
  '.claude', '.config/Claude', '.config/powershell', '.local/share/claude', '.local/state/claude',
  '.config/claude-cowork', '.local/state/claude-cowork',
  '.local/share/claude-desktop', '.local/share/claude-cowork-linux',
];

// Never mounted, but hidden (not refused) inside a folder that contains them:
// Claude Desktop's own folders, which ~/Documents holds. The app asks for them
// to be hidden too; this covers an app build that doesn't. Entries of the
// user's "refuse" list in bridge.json behave the same way.
const HIDE_RELATIVE = ['Claude', 'Documents/Claude'];

// Mounted read-only only: a file written here runs later as the user (PATH
// folders, toolchains, login and session autostart, user services, desktop
// and shell plug-ins). Reading them is harmless. A folder that is, sits
// inside, or contains one of these is mounted read-only, whatever the app
// asked for. So is a folder that is or contains a folder on $PATH.
const READ_ONLY_RELATIVE = [
  'bin', '.local/bin', '.npm-global', '.pyenv', '.nvm', '.bun', '.deno', '.rustup',
  '.local/share/pnpm',
  '.local/lib', // npm-global packages (the Electron that launches this app), Python user site
  '.config/autostart', '.config/autostart-scripts', '.config/plasma-workspace',
  '.config/systemd', '.local/share/systemd', '.config/environment.d',
  '.local/share/applications', '.local/share/dbus-1', '.local/share/flatpak',
  '.local/share/plasma', '.local/share/kwin', '.local/share/kio', '.local/share/konsole',
  '.local/share/kservices5', '.local/share/kservices6', '.local/share/bash-completion',
  '.bashrc.d', '.config/fish', '.oh-my-zsh', '.vim', '.config/nvim', '.local/share/nvim',
  '.emacs.d',
];
// Same, outside home: Homebrew on Linux (Bazzite's PATH includes its bin).
const READ_ONLY_ABSOLUTE = ['/home/linuxbrew/.linuxbrew'];
const OUTPUTS_ROOT_RELATIVE = '.config/Claude/remote-bash-outputs'; // see mountPolicy

// bridge.json keys this module reads; anything else is logged and ignored.
const BRIDGE_JSON_KEYS = ['network', 'readOnlyFiles', 'refuse'];

// Env the app may pass that is safe and useful inside the sandbox: the git
// settings it sends so commits in a connected folder don't fight locks.
const ALLOWED_APP_ENV_RE = /^GIT_(OPTIONAL_LOCKS|CONFIG_COUNT|CONFIG_KEY_\d{1,2}|CONFIG_VALUE_\d{1,2})$/;

// ---------------------------------------------------------------------------
// Landlock helper (runs inside the sandbox as `python3 -I -S -c HELPER spec`)
// ---------------------------------------------------------------------------
// Kept as a string so it needs no file on disk inside app.asar. Syscall
// numbers 444-446 are the same on x86_64 and aarch64. Struct layouts are from
// include/uapi/linux/landlock.h: landlock_ruleset_attr is three __u64
// (handled_access_fs, handled_access_net since ABI 4, scoped since ABI 6);
// landlock_path_beneath_attr is packed __u64 + __s32. Packed with struct, not
// ctypes.Structure (Python 3.15 warns about packed Structures).
const LANDLOCK_HELPER = String.raw`
import ctypes, json, os, struct, sys
spec = json.loads(sys.argv[1]); argv = sys.argv[2:]
def die(msg):
    sys.stderr.write("[bridge-sandbox] " + msg + "\n"); sys.stderr.flush(); os._exit(126)
no_delete = spec.get("noDelete") or []
scope_unix = bool(spec.get("scopeAbstractUnix"))
if not no_delete and not scope_unix:
    os.execv(argv[0], argv)
libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long
abi = libc.syscall(444, None, ctypes.c_size_t(0), ctypes.c_uint32(1))
if no_delete and abi == 1:
    # ABI 1 refuses every rename or link across folders once a ruleset is in
    # force, in rwd folders and scratch space too (REFER arrived with ABI 2).
    die("delete protection needs Landlock ABI 2 (Linux 5.19 or newer) and this kernel offers ABI 1; refusing to run with a read-write folder")
if no_delete and abi < 1:
    die("delete protection needs Landlock, which this kernel does not offer (" + os.strerror(ctypes.get_errno()) + "); refusing to run with a read-write folder")
if scope_unix and abi < 6:
    die("the network is on but this kernel can't scope abstract Unix sockets (Landlock ABI " + str(max(abi, 0)) + ", needs 6); refusing to run")
B = lambda n: 1 << n
WRITE, RMDIR, RMFILE = B(1), B(4), B(5)
MAKE = B(6) | B(7) | B(8) | B(9) | B(10) | B(11) | B(12)
REFER = B(13)
TRUNC = B(14) if abi >= 3 else 0
HANDLED = (WRITE | RMDIR | RMFILE | MAKE | REFER | TRUNC) if no_delete else 0
FULL = HANDLED
NODELETE = WRITE | MAKE | TRUNC
DEVICE = WRITE | TRUNC
SCOPE_ABSTRACT_UNIX_SOCKET = 1
if scope_unix:
    attr = struct.pack("=QQQ", HANDLED, 0, SCOPE_ABSTRACT_UNIX_SOCKET)
else:
    attr = struct.pack("=Q", HANDLED)
rfd = libc.syscall(444, ctypes.create_string_buffer(attr, len(attr)), ctypes.c_size_t(len(attr)), ctypes.c_uint32(0))
if rfd < 0:
    die("landlock_create_ruleset failed: " + os.strerror(ctypes.get_errno()))
def allow(p, rights):
    fd = os.open(p, os.O_PATH | os.O_CLOEXEC)
    try:
        rule = ctypes.create_string_buffer(struct.pack("=Qi", rights & HANDLED, fd), 12)
        if libc.syscall(445, ctypes.c_int(rfd), ctypes.c_int(1), rule, ctypes.c_uint32(0)) != 0:
            die("landlock_add_rule failed for " + p + ": " + os.strerror(ctypes.get_errno()))
    finally:
        os.close(fd)
if no_delete:
    for p in spec.get("full", []): allow(p, FULL)
    for p in no_delete: allow(p, NODELETE)
    for p in spec.get("device", []): allow(p, DEVICE)
if libc.prctl(38, 1, 0, 0, 0) != 0:
    die("PR_SET_NO_NEW_PRIVS failed: " + os.strerror(ctypes.get_errno()))
if libc.syscall(446, ctypes.c_int(rfd), ctypes.c_uint32(0)) != 0:
    die("landlock_restrict_self failed: " + os.strerror(ctypes.get_errno()))
os.close(rfd)
os.execv(argv[0], argv)
`;

// Prints the kernel's Landlock ABI (0 or less: none). Run on the host.
const LANDLOCK_ABI_PROBE = 'import ctypes;l=ctypes.CDLL(None,use_errno=True);l.syscall.restype=ctypes.c_long;print(l.syscall(444,None,ctypes.c_size_t(0),ctypes.c_uint32(1)))';

// ---------------------------------------------------------------------------
// Recognising a bridge spawn
// ---------------------------------------------------------------------------

function isBridgeProcessName(name) {
  return typeof name === 'string' && name.startsWith('rcw-');
}

// null: not a bridge spawn. { ok: true, script }: a well-formed one.
// { ok: false, reason }: claims to be one but isn't shaped like device_bash;
// refused rather than run some other way.
function classifyBridgeSpawn({ processName, command, args, options }) {
  if (!isBridgeProcessName(processName)) return null;
  if (!BRIDGE_PROCESS_NAME_RE.test(processName)) {
    return { ok: false, reason: 'malformed bridge process name' };
  }
  if (command !== 'bash' && command !== '/bin/bash' && command !== BASH_PATH) {
    return { ok: false, reason: 'bridge spawn is not bash' };
  }
  if (!Array.isArray(args) || args.length !== 2 || args[0] !== '-c' || typeof args[1] !== 'string') {
    return { ok: false, reason: 'bridge spawn is not `bash -c <script>`' };
  }
  const cwd = typeof options === 'string' ? options : (options && options.cwd);
  if (cwd !== undefined && cwd !== '/sessions/' + processName) {
    return { ok: false, reason: 'bridge spawn cwd does not match its session' };
  }
  return { ok: true, script: args[1] };
}

// ---------------------------------------------------------------------------
// Host-side resolution (filesystem questions go through `fsops` for tests)
// ---------------------------------------------------------------------------

const realFsOps = {
  realpath: (p) => fs.realpathSync(p),
  stat: (p) => fs.statSync(p),
  readFile: (p) => fs.readFileSync(p, 'utf8'),
  exists: (p) => fs.existsSync(p),
  lstat: (p) => fs.lstatSync(p),
  readlink: (p) => fs.readlinkSync(p),
  // Opens p without following a final symbolic link and reports what was
  // opened: its kind and the kernel's path for it (/proc/self/fd), which has
  // every link resolved. O_PATH needs no read permission and never blocks on
  // a FIFO. The caller owns fd.
  openNoFollow: (p) => {
    const fd = fs.openSync(p, O_PATH | fs.constants.O_NOFOLLOW);
    try {
      const st = fs.fstatSync(fd);
      const kind = st.isSymbolicLink() ? 'symlink' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
      return { fd, kind, real: fs.readlinkSync('/proc/self/fd/' + fd) };
    } catch (e) {
      fs.closeSync(fd);
      throw e;
    }
  },
  close: (fd) => fs.closeSync(fd),
  // What sits at `rel` inside the directory held by `fd` (an O_PATH fd from
  // openNoFollow): 'dir', 'file', 'symlink', 'other', or null if nothing.
  // Walks through /proc/self/fd/<fd>, so it looks inside that exact folder.
  kindIn: (fd, rel) => {
    let st;
    try { st = fs.lstatSync('/proc/self/fd/' + fd + '/' + rel); } catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return null;
      throw e;
    }
    return st.isSymbolicLink() ? 'symlink' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
  },
  // Names in the directory at `rel` ('' for the folder itself) inside `fd`.
  readdirIn: (fd, rel) => fs.readdirSync('/proc/self/fd/' + fd + (rel ? '/' + rel : '')),
};

function within(child, parent) {
  return child === parent || child.startsWith(parent.endsWith('/') ? parent : parent + '/');
}

// A path as written, plus its real path when that differs (a symbolic link
// somewhere on it). For a path that doesn't exist yet, the real path of its
// nearest existing folder plus the rest: with ~/.config -> ~/dotfiles/config,
// a missing ~/.config/autostart is also ~/dotfiles/config/autostart, so it is
// protected before anything creates it.
function pathVariants(p, { realHome, passwdHome = realHome, fsops = realFsOps }) {
  const written = expectedRealPath(p, { realHome, passwdHome });
  let real = null;
  const rest = [];
  for (let cur = written; ;) {
    try { real = path.join(fsops.realpath(cur), ...rest); break; } catch (_) { /* missing: try its parent */ }
    const up = path.dirname(cur);
    if (up === cur) break;
    rest.unshift(path.basename(cur));
    cur = up;
  }
  return real && real !== written ? [written, real] : [written];
}

// Where the code this app runs lives on disk, so a chat can't be handed a
// writable view of the sandbox itself. NEVER_RELATIVE names only the default
// install folder; CLAUDE_INSTALL_DIR and a checkout run with ./launch.sh put
// it anywhere. Found from this file's own location: the folder that holds
// app.asar (or, unpacked, the tree this file is in), or the folder above it
// that launch.sh rebuilds the app from at each start (it holds launch.sh and
// stubs/cowork). Returns one absolute path, or null when even the narrowest
// answer would be the home folder or something above it.
const APP_ROOT_SEARCH_DEPTH = 8; // an AppImage layout puts app.asar 7 folders down
function appCodeLocation({ moduleDir = __dirname, realHome, fsops = realFsOps }) {
  const parts = moduleDir.split('/');
  const i = parts.findIndex((part) => part.endsWith('.asar'));
  const asarFile = i > 0 ? parts.slice(0, i + 1).join('/') : null;
  const start = path.dirname(asarFile || moduleDir);
  const tooBroad = (dir) => dir === '/' || within(realHome, dir);
  let found = start;
  for (let dir = start, n = 0; n < APP_ROOT_SEARCH_DEPTH && !tooBroad(dir); dir = path.dirname(dir), n++) {
    let isRoot = false;
    try { isRoot = fsops.exists(path.join(dir, 'launch.sh')) && fsops.exists(path.join(dir, 'stubs', 'cowork')); } catch (_) { /* not it */ }
    if (isRoot) { found = dir; break; }
  }
  if (!tooBroad(found)) return found;
  return asarFile && !tooBroad(asarFile) ? asarFile : null;
}

// The protected places for one call, as absolute paths: { realHome, never,
// hide, refuse, readOnly, pathDirs }. `refuse` is the user's list from
// bridge.json (absolute paths); `optionsDir` is bridge.json's folder and
// `optionsFile` the file it really is when bridge.json is a symbolic link;
// `appDir` is appCodeLocation()'s answer.
function buildProtection({
  realHome, passwdHome = realHome, env = {}, fsops = realFsOps,
  refuse = [], optionsDir = null, optionsFile = null, appDir = null,
}) {
  const ctx = { realHome, passwdHome, fsops };
  const xdg = [];
  for (const [prefix, key] of [['.config/', 'XDG_CONFIG_HOME'], ['.local/share/', 'XDG_DATA_HOME'], ['.local/state/', 'XDG_STATE_HOME']]) {
    if (typeof env[key] === 'string' && path.isAbsolute(env[key])) xdg.push([prefix, env[key]]);
  }
  const expand = (rel) => {
    const out = [path.join(realHome, rel)];
    for (const [prefix, base] of xdg) if (rel.startsWith(prefix)) out.push(path.join(base, rel.slice(prefix.length)));
    return out;
  };
  const resolveAll = (abs) => [...new Set(abs.flatMap((p) => pathVariants(p, ctx)))];
  const pathDirs = (typeof env.PATH === 'string' ? env.PATH.split(':') : []).filter((p) => path.isAbsolute(p));
  return {
    realHome,
    never: resolveAll([...NEVER_RELATIVE.flatMap(expand), ...[optionsDir, optionsFile, appDir].filter(Boolean)]),
    hide: resolveAll(HIDE_RELATIVE.flatMap(expand)),
    refuse: resolveAll(refuse),
    readOnly: resolveAll([...READ_ONLY_RELATIVE.flatMap(expand), ...READ_ONLY_ABSOLUTE]),
    pathDirs: resolveAll(pathDirs),
    outputsRoots: resolveAll(expand(OUTPUTS_ROOT_RELATIVE)),
  };
}

// Claude Desktop's own per-chat scratch folders for device_bash
// (userData/remote-bash-outputs/<session>, mounted as "outputs"). They live
// inside the protected app state; exactly one session folder below this root
// may be mounted, never the root or anything else under ~/.config/Claude.
// Like the lists above it follows $XDG_CONFIG_HOME, as the app's own
// folder does. The user's "refuse" list still applies to it.

// What may happen to a folder at this real path: { refused: reason }, or
// { readOnly: reason | null, hide: [paths relative to the folder] }.
function mountPolicy(realPath, prot) {
  const { realHome } = prot;
  if (realPath === '/' || realPath === realHome) return { refused: 'too broad' };
  if (realPath.split('/').filter(Boolean).length < 3) return { refused: 'too broad' };
  if (prot.outputsRoots.includes(path.dirname(realPath))) {
    if (prot.refuse.some((p) => within(realPath, p))) return { refused: 'refused in bridge.json' };
    return { readOnly: null, hide: prot.refuse.filter((p) => within(p, realPath)).map((p) => path.relative(realPath, p)) };
  }
  for (const p of prot.never) {
    if (within(realPath, p)) return { refused: 'inside a protected location' };
    if (within(p, realPath)) return { refused: 'contains a protected location' };
  }
  for (const p of prot.refuse) if (within(realPath, p)) return { refused: 'refused in bridge.json' };
  for (const p of prot.hide) if (within(realPath, p)) return { refused: 'inside a protected location' };
  const hide = new Set();
  for (const p of [...prot.hide, ...prot.refuse]) if (within(p, realPath)) hide.add(path.relative(realPath, p));
  let readOnly = null;
  if (prot.readOnly.some((p) => within(realPath, p) || within(p, realPath))) readOnly = 'a file written there could run later as you';
  else if (prot.pathDirs.some((p) => within(p, realPath))) readOnly = 'it is or holds a folder on PATH';
  return { readOnly, hide: [...hide] };
}

// A name the app can send for a connected folder becomes one path component
// under /bridge/mnt: anything but "/", "\" and NUL (the app's own rule), no
// control characters (they'd garble logs), not "." or "..", at most 255
// bytes (a file name's limit).
function validMountName(name) {
  return typeof name === 'string' && name !== '' && name !== '.' && name !== '..'
    && !/[/\\\x00-\x1f\x7f]/.test(name) && Buffer.byteLength(name, 'utf8') <= 255;
}

// "ro" | "rw" | "rwd", optionally "+hide" or "+hide+glob" (the app's
// grammar). { base, hides } or null for anything else.
function parseMountMode(mode) {
  const m = /^(ro|rw|rwd)(\+hide(\+glob)?)?$/.exec(typeof mode === 'string' ? mode : '');
  return m ? { base: m[1], hides: !!m[2] } : null;
}

// Case-insensitive match of one name against a leaf glob (* and ?).
function globToRegExp(glob) {
  const body = glob.split('').map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[\\^$.|+(){}[\]]/g, '\\$&'))).join('');
  return new RegExp('^' + body + '$', 'is');
}

// The app's hide list for one folder -> [{ rel, kind: 'dir' | 'file' }] of
// items that exist now, or { refused: reason }. Every component is checked
// with lstat through the folder's fd: a missing item has nothing to hide, and
// a symbolic link on the way is skipped (inside the sandbox it can only lead
// to places the sandbox already shows).
function resolveHidden(fd, hide, fsops, log, name) {
  if (hide === undefined) return { hidden: [] };
  if (!Array.isArray(hide)) return { refused: 'hide list is not a list' };
  const out = new Map();
  for (const entry of hide) {
    const rel = entry && typeof entry === 'object' ? entry.path : undefined;
    const glob = entry && typeof entry === 'object' && entry.match === 'leaf-glob';
    if (entry && typeof entry === 'object' && entry.match !== undefined && !glob) {
      return { refused: 'unknown hide match "' + String(entry.match) + '"' };
    }
    if (typeof rel !== 'string' || rel === '' || rel.includes('\0')) return { refused: 'malformed hide entry' };
    const parts = rel.split('/');
    if (parts.some((p) => p === '' || p === '.' || p === '..')) return { refused: 'malformed hide entry' };
    const parentParts = parts.slice(0, -1);
    let blocked = false;
    for (let i = 1; i <= parentParts.length; i += 1) {
      const k = fsops.kindIn(fd, parentParts.slice(0, i).join('/'));
      if (k !== 'dir') { blocked = true; if (k === 'symlink') log('mount ' + name + ': hidden item ' + rel + ' is behind a symbolic link; skipped'); break; }
    }
    if (blocked) continue;
    const leaves = [];
    if (glob) {
      const re = globToRegExp(parts[parts.length - 1]);
      // A folder that can't be listed may still hold a matching file that
      // opens by name (an execute-only folder), so it is not "no matches".
      let names;
      try { names = fsops.readdirIn(fd, parentParts.join('/')); } catch (e) {
        return { refused: 'cannot list ' + (parentParts.join('/') || 'the folder') + ' to apply a hide pattern (' + (e && e.code ? e.code : 'error') + ')' };
      }
      for (const n of names) if (re.test(n)) leaves.push(n);
    } else {
      leaves.push(parts[parts.length - 1]);
    }
    for (const leaf of leaves) {
      const itemRel = [...parentParts, leaf].join('/');
      const k = fsops.kindIn(fd, itemRel);
      if (k === null) continue;
      if (k === 'symlink') { log('mount ' + name + ': hidden item ' + itemRel + ' is a symbolic link; skipped'); continue; }
      out.set(itemRel, { rel: itemRel, kind: k === 'dir' ? 'dir' : 'file' });
      if (out.size > MAX_HIDDEN) return { refused: 'more than ' + MAX_HIDDEN + ' hidden items' };
    }
  }
  return { hidden: dropCovered([...out.values()], (h) => h.rel) };
}

// Items to cover, minus those inside a folder that is covered too: its cover
// is an empty read-only tmpfs, so there is nothing left in it to mount over
// (bwrap would fail the whole command trying).
function dropCovered(items, pathOf) {
  const dirs = items.filter((h) => h.kind === 'dir').map((h) => pathOf(h) + '/');
  return items.filter((h) => !dirs.some((d) => pathOf(h).startsWith(d)));
}

// The real path a sent path must have: itself, except that a passwd-home
// prefix (/home/u) is swapped for the real home (/var/home/u).
function expectedRealPath(p, { realHome, passwdHome }) {
  const normal = path.resolve('/', p);
  if (passwdHome && passwdHome !== realHome && within(normal, passwdHome)) {
    return realHome + normal.slice(passwdHome.length);
  }
  return normal;
}

const NEXT_CANDIDATE = new Set(['ENOENT', 'ENOTDIR']);

// Opens the object the sent path names, provided its real path is exactly
// the expected one and it is of the wanted kind ('dir' or 'file').
// { fd, real } on success (caller closes fd); { missing: true } when nothing
// is there (try another spelling); { refused: reason } otherwise.
function openExact(sentPath, want, ctx) {
  const expected = expectedRealPath(sentPath, ctx);
  let opened;
  try {
    opened = ctx.fsops.openNoFollow(expected);
  } catch (e) {
    if (e && NEXT_CANDIDATE.has(e.code)) return { missing: true };
    return { refused: 'cannot open (' + (e && e.code ? e.code : 'error') + ')' };
  }
  const close = () => { try { ctx.fsops.close(opened.fd); } catch (_) { /* already gone */ } };
  if (opened.kind === 'symlink') { close(); return { refused: 'is a symbolic link' }; }
  if (opened.real !== expected) { close(); return { refused: 'path contains a symbolic link' }; }
  if (opened.kind !== want) { close(); return { missing: true, wrongKind: opened.kind }; }
  return { fd: opened.fd, real: expected };
}

// additionalMounts as the app sends it: { name: { path, mode, optional } },
// path root-relative ("var/home/u/proj") since Desktop 1.569; older builds
// sent home-relative paths. Returns { mounts, failed }; every mount carries an
// open fd (O_PATH) that the caller must close. `protection` comes from
// buildProtection; without one, the built-in lists under realHome apply.
function resolveBridgeMounts(additionalMounts, { realHome, passwdHome = realHome, fsops = realFsOps, log = () => {}, protection = null }) {
  const mounts = [];
  const failed = [];
  if (!additionalMounts || typeof additionalMounts !== 'object') return { mounts, failed };
  const ctx = { realHome, passwdHome, fsops, protection: protection || buildProtection({ realHome, passwdHome, fsops }) };
  try {
    for (const [name, info] of Object.entries(additionalMounts)) {
      const m = resolveOneMount(name, info, ctx, log);
      if (m) mounts.push(m);
      else failed.push(String(name));
    }
  } catch (e) {
    closeAll(fsops, mounts.map((m) => m.fd));
    throw e;
  }
  return { mounts, failed };
}

// One connected folder: { name, hostPath, mode, fd, hidden } or null (logged).
function resolveOneMount(name, info, ctx, log) {
  const rel = info && typeof info === 'object' ? info.path : info;
  if (!validMountName(name)) {
    log('mount refused (bad name)');
    return null;
  }
  const rawMode = info && typeof info === 'object' ? info.mode : 'ro';
  const parsed = parseMountMode(rawMode);
  if (!parsed) {
    log('mount ' + name + ' refused (unknown mode "' + String(rawMode) + '")');
    return null;
  }
  let mode = parsed.base;
  const appHide = info && typeof info === 'object' ? info.hide : undefined;
  if (typeof rel !== 'string' || rel === '' || rel.split('/').includes('..')) {
    log('mount ' + name + ' refused (bad path)');
    return null;
  }
  const candidates = path.isAbsolute(rel) ? [rel] : ['/' + rel, path.join(ctx.realHome, rel)];
  let found = null;
  let refused = null;
  for (const c of candidates) {
    const r = openExact(c, 'dir', ctx);
    if (r.refused) { refused = r.refused; break; }
    if (r.missing) continue;
    found = r;
    break;
  }
  if (!found) {
    log('mount ' + name + (refused ? ' refused (' + refused + ')' : ' skipped (not a directory on this computer)'));
    return null;
  }
  const policy = mountPolicy(found.real, ctx.protection);
  if (policy.refused) {
    closeAll(ctx.fsops, [found.fd]);
    log('mount ' + name + ' refused (' + policy.refused + ')');
    return null;
  }
  if (policy.readOnly && mode !== 'ro') {
    log('mount ' + name + ': read-only (' + policy.readOnly + ')');
    mode = 'ro';
  }
  // Our own hides join the app's list; a malformed app list still refuses.
  const ours = policy.hide.map((p) => ({ path: p }));
  const hideList = !ours.length ? appHide : appHide === undefined ? ours : Array.isArray(appHide) ? appHide.concat(ours) : appHide;
  let hidden;
  try {
    const h = resolveHidden(found.fd, hideList, ctx.fsops, log, name);
    if (h.refused) {
      closeAll(ctx.fsops, [found.fd]);
      log('mount ' + name + ' refused (' + h.refused + ')');
      return null;
    }
    hidden = h.hidden;
  } catch (e) {
    closeAll(ctx.fsops, [found.fd]);
    throw e;
  }
  // A cover is a mount point, so it can't be moved, but a subfolder holding
  // one can: with delete rights a chat could rename it and the next call
  // would find nothing to hide. Without delete rights (rw) it can't.
  if (mode === 'rwd' && hidden.some((x) => x.rel.includes('/'))) {
    log('mount ' + name + ': hides an item inside a subfolder; delete rights dropped (rw)');
    return { name, hostPath: found.real, mode: 'rw', fd: found.fd, hidden };
  }
  return { name, hostPath: found.real, mode, fd: found.fd, hidden };
}

function closeAll(fsops, fds) {
  for (const fd of fds) {
    try { fsops.close(fd); } catch (_) { /* already closed */ }
  }
}

// $XDG_CONFIG_HOME/claude-cowork/bridge.json -> { network, readOnlyFiles,
// refuse, optionsDir, optionsFile, source }. readOnlyFiles resolved to [{ hostPath,
// homeRelative, fd }] (caller closes fd); an invalid one is dropped with a
// log line, never widened. refuse: absolute paths. The file holds a safety
// list, so a file that exists but can't be read or parsed, or a malformed
// "refuse", throws (the call is refused) instead of falling back.
function loadBridgeOptions({ realHome, passwdHome = realHome, env = process.env, fsops = realFsOps, log = () => {} }) {
  const base = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME : path.join(realHome, '.config');
  const file = path.join(base, 'claude-cowork', 'bridge.json');
  const shown = within(file, realHome) ? '~/' + path.relative(realHome, file) : file;
  const bad = (why) => new Error(shown + ' ' + why + '; fix or remove it');
  const result = { network: false, readOnlyFiles: [], refuse: [], optionsDir: path.dirname(file), optionsFile: null, source: null };
  let raw;
  try { raw = fsops.readFile(file); } catch (e) {
    if (e && NEXT_CANDIDATE.has(e.code)) return result;
    throw bad('can\'t be read (' + (e && e.code ? e.code : 'error') + ')');
  }
  let cfg;
  try { cfg = JSON.parse(raw); } catch (e) { throw bad('is not valid JSON (' + e.message + ')'); }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw bad('must hold a JSON object');
  for (const k of Object.keys(cfg)) if (!BRIDGE_JSON_KEYS.includes(k)) log('bridge.json: unknown key "' + k + '" ignored');
  result.source = file;
  // bridge.json may itself be a symbolic link (a dotfile manager's). The
  // file it leads to is the one a chat must not be able to edit.
  try { result.optionsFile = fsops.realpath(file); } catch (_) { throw bad('can\'t be resolved'); }
  result.network = cfg.network === true;
  if (cfg.refuse !== undefined) {
    if (!Array.isArray(cfg.refuse)) throw bad('has a "refuse" that is not a list');
    for (const entry of cfg.refuse) {
      const p = typeof entry === 'string' ? expandHomePath(entry, realHome) : null;
      if (!p || p.includes('\0') || p.split('/').includes('..')) {
        throw bad('has a "refuse" entry that is not an absolute or ~/ path (' + JSON.stringify(entry) + ')');
      }
      result.refuse.push(path.resolve(p));
    }
  }
  const list = Array.isArray(cfg.readOnlyFiles) ? cfg.readOnlyFiles : [];
  const ctx = {
    realHome, passwdHome, fsops, optionsDir: path.dirname(file),
    refuse: result.refuse.flatMap((p) => pathVariants(p, { realHome, passwdHome, fsops })),
  };
  try {
    for (const entry of list) {
      const f = resolveOneFile(entry, ctx, log);
      if (f) result.readOnlyFiles.push(f);
    }
  } catch (e) {
    closeAll(fsops, result.readOnlyFiles.map((f) => f.fd));
    throw e;
  }
  return result;
}

// One readOnlyFiles entry: { hostPath, homeRelative, fd } or null (logged).
function resolveOneFile(entry, ctx, log) {
  if (typeof entry !== 'string' || entry === '') return null;
  const { realHome } = ctx;
  const expanded = expandHomePath(entry, realHome);
  if (!expanded || expanded.split('/').includes('..')) {
    log('readOnlyFiles: ' + entry + ' is not an absolute or ~/ path; skipped');
    return null;
  }
  const r = openExact(expanded, 'file', ctx);
  if (r.refused) { log('readOnlyFiles: ' + entry + ' ' + r.refused + '; skipped'); return null; }
  if (r.missing) {
    log('readOnlyFiles: ' + entry + (r.wrongKind ? ' is not a file' : ' not found') + '; skipped');
    return null;
  }
  const real = r.real;
  if (!within(real, realHome) || real === realHome) {
    closeAll(ctx.fsops, [r.fd]);
    log('readOnlyFiles: ' + entry + ' is outside the home folder; skipped');
    return null;
  }
  if (within(real, path.join(realHome, '.config/Claude')) || within(real, ctx.optionsDir)) {
    closeAll(ctx.fsops, [r.fd]);
    log('readOnlyFiles: ' + entry + ' is app state; skipped');
    return null;
  }
  if ((ctx.refuse || []).some((p) => within(real, p))) {
    closeAll(ctx.fsops, [r.fd]);
    log('readOnlyFiles: ' + entry + ' is refused in bridge.json; skipped');
    return null;
  }
  return { hostPath: real, homeRelative: path.relative(realHome, real), fd: r.fd };
}

// "~", "~/x" or an absolute path -> absolute path; anything else, or any
// ".." component, -> null.
function expandHomePath(entry, realHome) {
  if (entry.split('/').includes('..')) return null;
  if (entry === '~') return realHome;
  if (entry.startsWith('~/')) return path.join(realHome, entry.slice(2));
  return path.isAbsolute(entry) ? entry : null;
}

function findPython(fsops = realFsOps) {
  for (const p of PYTHON_CANDIDATES) {
    try { if (fsops.exists(p)) return p; } catch (_) { /* next */ }
  }
  return null;
}

// Top-level host entries the sandbox mirrors: usr-merged symlinks stay
// symlinks, real directories are bound read-only.
function rootEntries(fsops = realFsOps) {
  const out = [];
  for (const name of ['bin', 'sbin', 'lib', 'lib64', 'lib32']) {
    const p = '/' + name;
    let st;
    try { st = fsops.lstat(p); } catch (_) { continue; }
    if (st.isSymbolicLink()) out.push({ kind: 'symlink', target: fsops.readlink(p), path: p });
    else if (st.isDirectory()) out.push({ kind: 'ro', path: p });
  }
  return out;
}

// When /etc/resolv.conf points outside /etc (systemd-resolved: ../run/...),
// that directory must be visible for DNS to work with the network on.
function resolverDir(fsops = realFsOps) {
  try {
    const real = fsops.realpath('/etc/resolv.conf');
    if (!within(real, '/etc')) return path.dirname(real);
  } catch (_) { /* no resolver file: nothing to bind */ }
  return null;
}

// "refuse" entries that sit inside what every sandbox shows (/usr, /etc, the
// real top-level folders, the resolver's folder with the network on) ->
// [{ path, kind: 'dir' | 'file' }] to cover there. An entry that is one of
// those folders, or holds one, can't be honoured: that throws.
function systemCovers(refuse, shown, fsops = realFsOps) {
  const out = new Map();
  for (const p of refuse) {
    const needed = shown.find((base) => within(base, p));
    if (needed) throw new Error('bridge.json refuses ' + p + ', but the sandbox can\'t run without ' + needed + '; remove that entry');
    if (!shown.some((base) => within(p, base))) continue;
    let st;
    try { st = fsops.lstat(p); } catch (_) { continue; } // nothing there to see
    if (st.isSymbolicLink()) continue; // the path it leads to is in the list too
    out.set(p, { path: p, kind: st.isDirectory() ? 'dir' : 'file' });
  }
  return dropCovered([...out.values()], (h) => h.path);
}

// ---------------------------------------------------------------------------
// The plan (pure given its inputs)
// ---------------------------------------------------------------------------
// mounts and options.readOnlyFiles carry open host fds; the plan passes them
// to bwrap as fds 3, 4, ... (plan.passFds, in that order) and binds by fd.
function buildBridgeSandbox({
  processName, script, mounts, options, appEnv,
  user, lang, python, roots, resolver, scopeAbstractUnix = false, systemHidden = [],
}) {
  const home = '/sessions/' + processName;
  const passFds = [];
  const childFd = (hostFd, what) => {
    if (!Number.isInteger(hostFd) || hostFd < 0) throw new Error('internal: no open descriptor for ' + what);
    passFds.push(hostFd);
    return String(2 + passFds.length);
  };
  const args = [
    '--unshare-user', '--disable-userns',
    '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-cgroup-try',
    '--new-session', '--die-with-parent',
    '--clearenv',
    '--ro-bind', '/usr', '/usr',
    '--ro-bind', '/etc', '/etc',
  ];
  if (!options.network) args.splice(args.indexOf('--new-session'), 0, '--unshare-net');
  for (const r of roots) {
    if (r.kind === 'symlink') args.push('--symlink', r.target, r.path);
    else args.push('--ro-bind', r.path, r.path);
  }
  args.push('--proc', '/proc', '--dev', '/dev',
    '--size', String(SHM_SIZE), '--tmpfs', '/dev/shm', '--remount-ro', '/dev',
    '--size', String(TMP_SIZE), '--tmpfs', '/tmp',
    '--dir', '/var', '--size', String(VAR_TMP_SIZE), '--tmpfs', '/var/tmp',
    '--dir', '/run');
  if (options.network && resolver) args.push('--ro-bind', resolver, resolver);
  const cover = (at, kind) => (kind === 'dir'
    ? ['--perms', '0000', '--size', String(HIDE_SIZE), '--tmpfs', at, '--remount-ro', at]
    : ['--ro-bind', '/dev/null', at]);
  // The user's "refuse" entries inside the folders bound above.
  for (const h of systemHidden) args.push(...cover(h.path, h.kind));

  args.push('--size', String(HOME_SIZE), '--tmpfs', '/sessions', '--dir', home);
  args.push('--dir', BRIDGE_MOUNT_ROOT, '--symlink', BRIDGE_MOUNT_ROOT, home + '/mnt');
  const full = [home, '/tmp', '/var/tmp', '/dev/shm'];
  const noDelete = [];
  for (const m of mounts) {
    const dest = BRIDGE_MOUNT_ROOT + '/' + m.name;
    args.push(m.mode === 'ro' ? '--ro-bind-fd' : '--bind-fd', childFd(m.fd, 'folder ' + m.name), dest);
    // Items the app hides inside this folder: covered by mounts, so they
    // can't be read, written, removed or renamed from inside the sandbox.
    for (const h of m.hidden || []) {
      args.push(...cover(dest + '/' + h.rel, h.kind));
    }
    if (m.mode === 'rwd') full.push(dest);
    else if (m.mode === 'rw') noDelete.push(dest);
  }
  for (const f of options.readOnlyFiles || []) {
    const dest = path.join(home, f.homeRelative);
    args.push('--dir', path.dirname(dest), '--ro-bind-fd', childFd(f.fd, 'file ~/' + f.homeRelative), dest);
  }
  // Last setup step: nothing else on the sandbox's root may be written
  // (it is an uncapped tmpfs holding /var, /run, /bridge).
  args.push('--remount-ro', '/');
  args.push('--chdir', home);

  const env = {
    HOME: home,
    USER: user,
    LOGNAME: user,
    PATH: BRIDGE_PATH,
    SHELL: BASH_PATH,
    TERM: 'dumb',
    TMPDIR: '/tmp',
    LANG: lang || 'C.UTF-8',
  };
  for (const [k, v] of Object.entries(appEnv || {})) {
    if (ALLOWED_APP_ENV_RE.test(k) && typeof v === 'string') env[k] = v;
  }
  for (const [k, v] of Object.entries(env)) args.push('--setenv', k, v);

  const scope = !!(scopeAbstractUnix && options.network);
  const deleteGuard = noDelete.length > 0;
  const needHelper = deleteGuard || scope;
  if (needHelper && !python) throw new Error('internal: the Landlock helper needs python3');
  const landlockSpec = { noDelete, full, device: ['/dev', '/proc'], scopeAbstractUnix: scope };
  if (needHelper) {
    args.push('--', python, '-I', '-S', '-c', LANDLOCK_HELPER, JSON.stringify(landlockSpec), BASH_PATH, '-c', script);
  } else {
    args.push('--', BASH_PATH, '-c', script);
  }
  // bwrap is started through bash, which first closes every descriptor above
  // the ones handed over on purpose (stdio and passFds, 0..2+n). bwrap keeps
  // whatever it inherits open across its own exec, so without this any fd the
  // app inherited without O_CLOEXEC -- from the desktop session, a terminal,
  // a service manager -- reached the sandbox, where /proc/self/fd/<n> leads
  // back to the host file or directory it holds.
  return {
    command: BASH_PATH,
    args: ['-c', CLOSE_INHERITED_FDS_THEN_EXEC, 'bridge-sandbox', String(2 + passFds.length), 'bwrap', ...args],
    passFds,
    summary: {
      home,
      network: !!options.network,
      landlock: deleteGuard,
      scopedAbstractUnix: scope,
      mounts: mounts.map((m) => m.name + ':' + m.mode + ((m.hidden || []).length ? '+' + m.hidden.length + 'hidden' : '')),
      readOnlyFiles: (options.readOnlyFiles || []).map((f) => '~/' + f.homeRelative),
    },
  };
}

// ---------------------------------------------------------------------------
// Host probes (cached for the life of the process)
// ---------------------------------------------------------------------------

function firstLine(s) {
  return String(s || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
}

let cachedProbe = null;

// Runs the same bwrap options a real call uses (one read-only folder bound by
// fd, with one hidden folder and one hidden file inside it; `true` as the
// script). { ok: true } or { ok: false, reason }. Only a
// success is cached, so a fixed machine works without restarting the app.
function probeBridgeSandbox({ spawnSync = require('child_process').spawnSync, fsops = realFsOps, refresh = false } = {}) {
  if (cachedProbe && !refresh) return cachedProbe;
  let probeFd = null;
  let result;
  try {
    probeFd = fsops.openNoFollow('/').fd;
    const plan = buildBridgeSandbox({
      processName: 'rcw-probe', script: 'true',
      // One hidden folder and one hidden file, as the app's hide lists ask.
      mounts: [{ name: 'probe', hostPath: '/', mode: 'ro', fd: probeFd,
        hidden: [{ rel: 'usr', kind: 'dir' }, { rel: 'etc/passwd', kind: 'file' }] }],
      options: { network: false, readOnlyFiles: [] },
      appEnv: {}, user: 'probe', lang: 'C.UTF-8', python: null,
      roots: rootEntries(fsops), resolver: null,
    });
    const r = spawnSync(plan.command, plan.args, {
      stdio: ['ignore', 'ignore', 'pipe', ...plan.passFds],
      encoding: 'utf8', timeout: 15000, cwd: '/', env: { PATH: '/usr/bin:/bin' },
    });
    if ((r.error && r.error.code === 'ENOENT') || r.status === 127) {
      result = { ok: false, reason: 'bubblewrap (bwrap) is not installed' };
    } else if (r.error || r.status !== 0) {
      const why = firstLine(r.stderr) || (r.error ? r.error.message : 'exit ' + r.status);
      result = { ok: false, reason: 'bubblewrap ' + MIN_BWRAP_VERSION + ' or newer with unprivileged user namespaces is needed, and the probe failed: ' + why };
    } else {
      result = { ok: true };
    }
  } catch (e) {
    result = { ok: false, reason: 'the sandbox probe could not run: ' + (e && e.message ? e.message : String(e)) };
  } finally {
    if (probeFd !== null) { try { fsops.close(probeFd); } catch (_) { /* gone */ } }
  }
  cachedProbe = result.ok ? result : null;
  return result;
}

let cachedAbi;

// The kernel's Landlock ABI version, asked through python3 on the host; 0 if
// Landlock or python3 is unavailable.
function probeLandlockAbi(python, { spawnSync = require('child_process').spawnSync } = {}) {
  if (!python) return 0;
  if (cachedAbi !== undefined) return cachedAbi;
  let abi = 0;
  try {
    const r = spawnSync(python, ['-I', '-S', '-c', LANDLOCK_ABI_PROBE], { encoding: 'utf8', timeout: 10000, env: { PATH: '/usr/bin:/bin' } });
    const n = Number(String(r.stdout || '').trim());
    if (Number.isInteger(n) && n > 0) abi = n;
  } catch (_) { /* treat as no Landlock */ }
  cachedAbi = abi;
  return abi;
}

// ---------------------------------------------------------------------------
// Host-side wrapper: resolve everything, then build. Throws with a message a
// user can act on when the sandbox can't be built; never falls back. The
// returned plan holds open fds: spawn with stdio [..., ...plan.passFds], then
// call plan.release() (also on any error).
// ---------------------------------------------------------------------------
function planBridgeSpawn({
  processName, script, additionalMounts, appEnv,
  homedir = global.__coworkPasswdHomedir || os.userInfo().homedir,
  env = process.env, fsops = realFsOps,
  sandboxProbe = probeBridgeSandbox, landlockAbi, log = () => {},
  moduleDir = __dirname,
}) {
  const probe = sandboxProbe();
  if (!probe || !probe.ok) {
    throw new Error('device_bash runs only inside its sandbox, which can\'t be built here: '
      + ((probe && probe.reason) || 'bubblewrap (bwrap) is missing or cannot create namespaces'));
  }
  let realHome;
  try { realHome = fsops.realpath(homedir); } catch (_) { realHome = homedir; }
  const opened = [];
  const release = () => {
    while (opened.length) {
      const fd = opened.pop();
      try { fsops.close(fd); } catch (_) { /* already closed */ }
    }
  };
  try {
    const options = loadBridgeOptions({ realHome, passwdHome: homedir, env, fsops, log });
    for (const f of options.readOnlyFiles) opened.push(f.fd);
    const protection = buildProtection({
      realHome, passwdHome: homedir, env, fsops, refuse: options.refuse,
      optionsDir: options.optionsDir, optionsFile: options.optionsFile,
      appDir: appCodeLocation({ moduleDir, realHome, fsops }),
    });
    const { mounts, failed } = resolveBridgeMounts(additionalMounts, { realHome, passwdHome: homedir, fsops, log, protection });
    for (const m of mounts) opened.push(m.fd);

    const python = findPython(fsops);
    const needsDeleteGuard = mounts.some((m) => m.mode === 'rw');
    if (needsDeleteGuard && !python) {
      throw new Error('device_bash delete protection needs python3 at /usr/bin/python3; refusing to run with a read-write folder');
    }
    let scopeAbstractUnix = false;
    if (options.network) {
      const abi = typeof landlockAbi === 'number' ? landlockAbi : probeLandlockAbi(python);
      scopeAbstractUnix = abi >= LANDLOCK_SCOPE_ABI && !!python;
      if (!scopeAbstractUnix) {
        log('network is on but abstract Unix sockets are not scoped (needs Landlock ABI '
          + LANDLOCK_SCOPE_ABI + ' and python3; this kernel offers ABI ' + (abi > 0 ? abi : 'none') + ')');
      }
    }
    let user = 'user';
    try { user = os.userInfo().username || user; } catch (_) { /* keep default */ }
    const roots = rootEntries(fsops);
    const resolver = resolverDir(fsops);
    const shown = ['/usr', '/etc', ...roots.filter((r) => r.kind === 'ro').map((r) => r.path), ...(options.network && resolver ? [resolver] : [])];
    const plan = buildBridgeSandbox({
      processName, script, mounts, options, appEnv,
      user, lang: env.LANG, python, scopeAbstractUnix,
      roots, resolver, systemHidden: systemCovers(protection.refuse, shown, fsops),
    });
    plan.failedMounts = failed;
    plan.optionsSource = options.source;
    plan.release = release;
    return plan;
  } catch (e) {
    release();
    throw e;
  }
}

module.exports = {
  BRIDGE_MOUNT_ROOT,
  BRIDGE_PROCESS_NAME_RE,
  HIDE_RELATIVE,
  HIDE_SIZE,
  HOME_SIZE,
  LANDLOCK_HELPER,
  LANDLOCK_SCOPE_ABI,
  MAX_HIDDEN,
  MIN_BWRAP_VERSION,
  NEVER_RELATIVE,
  READ_ONLY_ABSOLUTE,
  READ_ONLY_RELATIVE,
  SHM_SIZE,
  TMP_SIZE,
  VAR_TMP_SIZE,
  buildBridgeSandbox,
  appCodeLocation,
  buildProtection,
  systemCovers,
  classifyBridgeSpawn,
  expectedRealPath,
  isBridgeProcessName,
  loadBridgeOptions,
  mountPolicy,
  parseMountMode,
  pathVariants,
  planBridgeSpawn,
  probeBridgeSandbox,
  probeLandlockAbi,
  realFsOps,
  resolveBridgeMounts,
  validMountName,
};
