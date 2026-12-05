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
//   /proc, /dev, /tmp         fresh; /tmp and /var/tmp are private tmpfs
//   /sessions/<name>          HOME: private tmpfs, the shell's working dir
//   /sessions/<name>/mnt  ->  symlink to /bridge/mnt
//   /bridge/mnt/<folder>      each connected folder, bound ro or rw by mode
//   /run/<resolver dir>       only when network is on, so DNS resolves
// No real home directory, no session bus, no display, no agent sockets.
// The environment is rebuilt from scratch (--clearenv).
//
// The folders sit outside HOME (reached through the mnt symlink) because
// Landlock rights are inherited down the directory tree: HOME needs full
// rights for caches and scratch files, and those must not leak onto an "rw"
// folder mounted beneath it.
//
// Deletes: Landlock, applied by a small Python helper inside the sandbox just
// before it execs bash. "rw" folders get write/create/truncate but not
// remove-file, remove-dir or cross-directory rename; "rwd" folders get
// everything. If any folder is "rw" and Landlock or python3 is unavailable,
// the spawn is refused rather than run without delete protection.
//
// Network: off (--unshare-net) unless the user opts in. Opt-ins live in
// $XDG_CONFIG_HOME/claude-cowork/bridge.json, read on every spawn:
//   { "network": true,
//     "readOnlyFiles": ["~/.clasprc-medical.json"] }
// readOnlyFiles are bound read-only at the same path under the sandbox HOME,
// so `~/.clasprc-medical.json` still resolves for a tool run in the sandbox.
// No connected folder may be, contain, or sit inside the opt-in file's folder,
// the app's own state, this install, or the usual credential stores (see
// PROTECTED_RELATIVE), so a chat can't edit its own opt-ins.
//
// Differences from the VM that remain: Landlock refuses a delete with
// "Permission denied" (EACCES), not "Operation not permitted"; there is no
// per-host egress allowlist (network is all or nothing); and the sandbox's
// PID 1 is bwrap, whose command line names the folders' host paths.

const fs = require('fs');
const os = require('os');
const path = require('path');

const BRIDGE_PROCESS_NAME_RE = /^rcw-[a-z0-9]{1,28}$/;
const BRIDGE_MOUNT_ROOT = '/bridge/mnt';
const BRIDGE_PATH = '/usr/local/bin:/usr/bin:/bin';
const PYTHON_CANDIDATES = ['/usr/bin/python3', '/usr/libexec/platform-python'];
const BASH_PATH = '/usr/bin/bash';

// Paths under the real home that a connected folder may not be, contain, or
// sit inside. Credential stores, the desktop app's state, this compat layer's
// install, logs and the bridge opt-in file itself.
const PROTECTED_RELATIVE = [
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.password-store',
  '.pki', '.mozilla', '.local/share/keyrings', '.local/share/kwalletd',
  '.config/Claude', '.config/gcloud', '.config/gh', '.config/op',
  '.config/google-chrome', '.config/chromium', '.config/BraveSoftware',
  '.config/microsoft-edge', '.config/vivaldi',
  '.config/claude-cowork', '.local/state/claude-cowork',
  '.local/share/claude-desktop', '.local/share/claude-cowork-linux',
  '.netrc', '.git-credentials',
];

// Env the app may pass that is safe and useful inside the sandbox: the git
// settings it sends so commits in a connected folder don't fight locks.
const ALLOWED_APP_ENV_RE = /^GIT_(OPTIONAL_LOCKS|CONFIG_COUNT|CONFIG_KEY_\d{1,2}|CONFIG_VALUE_\d{1,2})$/;

// ---------------------------------------------------------------------------
// Landlock helper (runs inside the sandbox as `python3 -I -S -c HELPER spec`)
// ---------------------------------------------------------------------------
// Kept as a string so it needs no file on disk inside app.asar. Syscall
// numbers 444-446 are the same on x86_64 and aarch64.
const LANDLOCK_HELPER = String.raw`
import ctypes, json, os, struct, sys
spec = json.loads(sys.argv[1]); argv = sys.argv[2:]
def die(msg):
    sys.stderr.write("[bridge-sandbox] " + msg + "\n"); sys.stderr.flush(); os._exit(126)
if not spec.get("needed"):
    os.execv(argv[0], argv)
libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long
abi = libc.syscall(444, None, ctypes.c_size_t(0), ctypes.c_uint32(1))
if abi < 1:
    die("delete protection needs Landlock, which this kernel does not offer (" + os.strerror(ctypes.get_errno()) + "); refusing to run with a read-write folder")
B = lambda n: 1 << n
WRITE, RMDIR, RMFILE = B(1), B(4), B(5)
MAKE = B(6) | B(7) | B(8) | B(9) | B(10) | B(11) | B(12)
REFER = B(13) if abi >= 2 else 0
TRUNC = B(14) if abi >= 3 else 0
HANDLED = WRITE | RMDIR | RMFILE | MAKE | REFER | TRUNC
FULL = HANDLED
NODELETE = WRITE | MAKE | TRUNC
DEVICE = WRITE | TRUNC
class Attr(ctypes.Structure):
    _fields_ = [("handled_access_fs", ctypes.c_uint64)]
attr = Attr(HANDLED)
rfd = libc.syscall(444, ctypes.byref(attr), ctypes.c_size_t(ctypes.sizeof(attr)), ctypes.c_uint32(0))
if rfd < 0:
    die("landlock_create_ruleset failed: " + os.strerror(ctypes.get_errno()))
def allow(p, rights):
    fd = os.open(p, os.O_PATH | os.O_CLOEXEC)
    try:
        # struct landlock_path_beneath_attr is packed: u64 + s32, 12 bytes.
        rule = ctypes.create_string_buffer(struct.pack("=Qi", rights & HANDLED, fd), 12)
        if libc.syscall(445, ctypes.c_int(rfd), ctypes.c_int(1), rule, ctypes.c_uint32(0)) != 0:
            die("landlock_add_rule failed for " + p + ": " + os.strerror(ctypes.get_errno()))
    finally:
        os.close(fd)
for p in spec.get("full", []): allow(p, FULL)
for p in spec.get("noDelete", []): allow(p, NODELETE)
for p in spec.get("device", []): allow(p, DEVICE)
if libc.prctl(38, 1, 0, 0, 0) != 0:
    die("PR_SET_NO_NEW_PRIVS failed: " + os.strerror(ctypes.get_errno()))
if libc.syscall(446, ctypes.c_int(rfd), ctypes.c_uint32(0)) != 0:
    die("landlock_restrict_self failed: " + os.strerror(ctypes.get_errno()))
os.close(rfd)
os.execv(argv[0], argv)
`;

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
};

function within(child, parent) {
  return child === parent || child.startsWith(parent.endsWith('/') ? parent : parent + '/');
}

function protectedPaths(realHome) {
  return PROTECTED_RELATIVE.map((rel) => path.join(realHome, rel));
}

// Claude Desktop's own per-chat scratch folders for device_bash
// (userData/remote-bash-outputs/<session>, mounted as "outputs"). They live
// inside the protected app state; exactly one session folder below this root
// may be mounted, never the root or anything else under ~/.config/Claude.
const OUTPUTS_ROOT_RELATIVE = '.config/Claude/remote-bash-outputs';

// Why a host path may not be connected, or null if it may.
function mountRefusal(realPath, realHome) {
  if (realPath === '/' || realPath === realHome) return 'too broad';
  if (realPath.split('/').filter(Boolean).length < 3) return 'too broad';
  const outputsRoot = path.join(realHome, OUTPUTS_ROOT_RELATIVE);
  if (path.dirname(realPath) === outputsRoot) return null;
  for (const p of protectedPaths(realHome)) {
    if (within(realPath, p)) return 'inside a protected location';
    if (within(p, realPath)) return 'contains a protected location';
  }
  return null;
}

function normalizeMode(mode) {
  return mode === 'ro' || mode === 'rw' || mode === 'rwd' ? mode : 'ro';
}

// additionalMounts as the app sends it: { name: { path, mode, optional } },
// path root-relative ("var/home/u/proj") since Desktop 1.569; older builds
// sent home-relative paths. Returns { mounts, failed }.
function resolveBridgeMounts(additionalMounts, { realHome, fsops = realFsOps, log = () => {} }) {
  const mounts = [];
  const failed = [];
  if (!additionalMounts || typeof additionalMounts !== 'object') return { mounts, failed };
  for (const [name, info] of Object.entries(additionalMounts)) {
    const rel = info && typeof info === 'object' ? info.path : info;
    const mode = normalizeMode(info && typeof info === 'object' ? info.mode : undefined);
    if (typeof name !== 'string' || !/^[A-Za-z0-9._ -]{1,128}$/.test(name) || name === '.' || name === '..') {
      log('mount refused (bad name)');
      failed.push(String(name));
      continue;
    }
    if (typeof rel !== 'string' || rel === '' || rel.split('/').includes('..')) {
      log('mount ' + name + ' refused (bad path)');
      failed.push(name);
      continue;
    }
    const candidates = path.isAbsolute(rel) ? [rel] : ['/' + rel, path.join(realHome, rel)];
    let real = null;
    for (const c of candidates) {
      try {
        const r = fsops.realpath(c);
        if (fsops.stat(r).isDirectory()) { real = r; break; }
      } catch (_) { /* try the next form */ }
    }
    if (!real) {
      log('mount ' + name + ' skipped (not a directory on this computer)');
      failed.push(name);
      continue;
    }
    const why = mountRefusal(real, realHome);
    if (why) {
      log('mount ' + name + ' refused (' + why + ')');
      failed.push(name);
      continue;
    }
    mounts.push({ name, hostPath: real, mode });
  }
  return { mounts, failed };
}

// $XDG_CONFIG_HOME/claude-cowork/bridge.json -> { network, readOnlyFiles }
// readOnlyFiles resolved to [{ hostPath, homeRelative }]; anything invalid is
// dropped with a log line, never widened.
function loadBridgeOptions({ realHome, env = process.env, fsops = realFsOps, log = () => {} }) {
  const base = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME : path.join(realHome, '.config');
  const file = path.join(base, 'claude-cowork', 'bridge.json');
  const result = { network: false, readOnlyFiles: [], source: null };
  let raw;
  try { raw = fsops.readFile(file); } catch (_) { return result; }
  let cfg;
  try { cfg = JSON.parse(raw); } catch (e) {
    log('bridge.json unreadable (' + e.message + '); using defaults');
    return result;
  }
  result.source = file;
  result.network = cfg && cfg.network === true;
  const list = cfg && Array.isArray(cfg.readOnlyFiles) ? cfg.readOnlyFiles : [];
  for (const entry of list) {
    if (typeof entry !== 'string') continue;
    const expanded = entry === '~' || entry.startsWith('~/') ? path.join(realHome, entry.slice(2)) : entry;
    let real;
    try { real = fsops.realpath(expanded); } catch (_) {
      log('readOnlyFiles: ' + entry + ' not found; skipped');
      continue;
    }
    let st;
    try { st = fsops.stat(real); } catch (_) { continue; }
    if (!st.isFile()) { log('readOnlyFiles: ' + entry + ' is not a file; skipped'); continue; }
    if (!within(real, realHome) || real === realHome) {
      log('readOnlyFiles: ' + entry + ' is outside the home folder; skipped');
      continue;
    }
    const homeRelative = path.relative(realHome, real);
    if (within(real, path.join(realHome, '.config/Claude')) || within(real, path.dirname(file))) {
      log('readOnlyFiles: ' + entry + ' is app state; skipped');
      continue;
    }
    result.readOnlyFiles.push({ hostPath: real, homeRelative });
  }
  return result;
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

// ---------------------------------------------------------------------------
// The plan (pure given its inputs)
// ---------------------------------------------------------------------------
function buildBridgeSandbox({
  processName, script, mounts, options, appEnv,
  user, lang, python, roots, resolver,
}) {
  const home = '/sessions/' + processName;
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
  args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/var', '--tmpfs', '/var/tmp', '--dir', '/run');
  if (options.network && resolver) args.push('--ro-bind', resolver, resolver);

  args.push('--tmpfs', '/sessions', '--dir', home);
  args.push('--dir', BRIDGE_MOUNT_ROOT, '--symlink', BRIDGE_MOUNT_ROOT, home + '/mnt');
  const full = [home, '/tmp', '/var/tmp'];
  const noDelete = [];
  for (const m of mounts) {
    const dest = BRIDGE_MOUNT_ROOT + '/' + m.name;
    args.push(m.mode === 'ro' ? '--ro-bind' : '--bind', m.hostPath, dest);
    if (m.mode === 'rwd') full.push(dest);
    else if (m.mode === 'rw') noDelete.push(dest);
  }
  for (const f of options.readOnlyFiles || []) {
    const dest = path.join(home, f.homeRelative);
    args.push('--dir', path.dirname(dest), '--ro-bind', f.hostPath, dest);
  }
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

  const needLandlock = noDelete.length > 0;
  const landlockSpec = { needed: needLandlock, full, noDelete, device: ['/dev', '/proc'] };
  if (needLandlock) {
    args.push('--', python, '-I', '-S', '-c', LANDLOCK_HELPER, JSON.stringify(landlockSpec), BASH_PATH, '-c', script);
  } else {
    args.push('--', BASH_PATH, '-c', script);
  }
  return {
    command: 'bwrap',
    args,
    summary: {
      home,
      network: !!options.network,
      landlock: needLandlock,
      mounts: mounts.map((m) => m.name + ':' + m.mode),
      readOnlyFiles: (options.readOnlyFiles || []).map((f) => '~/' + f.homeRelative),
    },
  };
}

// Host-side wrapper: resolve everything, then build. Throws with a message a
// user can act on when the sandbox can't be built; never falls back.
function planBridgeSpawn({
  processName, script, additionalMounts, appEnv,
  homedir = global.__coworkPasswdHomedir || os.userInfo().homedir,
  env = process.env, fsops = realFsOps, bwrapAvailable, log = () => {},
}) {
  if (typeof bwrapAvailable === 'function' && !bwrapAvailable()) {
    throw new Error('device_bash needs bubblewrap (bwrap), which is missing or cannot create namespaces here; refusing to run it unsandboxed');
  }
  let realHome;
  try { realHome = fsops.realpath(homedir); } catch (_) { realHome = homedir; }
  const { mounts, failed } = resolveBridgeMounts(additionalMounts, { realHome, fsops, log });
  const options = loadBridgeOptions({ realHome, env, fsops, log });
  const needsPython = mounts.some((m) => m.mode === 'rw');
  const python = needsPython ? findPython(fsops) : null;
  if (needsPython && !python) {
    throw new Error('device_bash delete protection needs python3 at /usr/bin/python3; refusing to run with a read-write folder');
  }
  let user = 'user';
  try { user = os.userInfo().username || user; } catch (_) { /* keep default */ }
  const plan = buildBridgeSandbox({
    processName, script, mounts, options, appEnv,
    user, lang: env.LANG, python,
    roots: rootEntries(fsops), resolver: resolverDir(fsops),
  });
  plan.failedMounts = failed;
  plan.optionsSource = options.source;
  return plan;
}

module.exports = {
  BRIDGE_MOUNT_ROOT,
  BRIDGE_PROCESS_NAME_RE,
  LANDLOCK_HELPER,
  PROTECTED_RELATIVE,
  buildBridgeSandbox,
  classifyBridgeSpawn,
  isBridgeProcessName,
  loadBridgeOptions,
  mountRefusal,
  planBridgeSpawn,
  resolveBridgeMounts,
};
