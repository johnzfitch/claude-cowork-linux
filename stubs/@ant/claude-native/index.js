/**
 * Linux stub for @ant/claude-native
 *
 * This module intercepts require('@ant/claude-native') to prevent
 * the Mach-O binary from being loaded on Linux.
 *
 * Critical: Registers IPC handlers that the renderer expects.
 * Without these handlers, the app fails silently because the
 * native module init code never runs.
 *
 * Missing handlers identified from loader-trace.log:
 * - LocalAgentModeSessions_$_getAll
 * - ClaudeCode_$_prepare
 * - ClaudeVM_$_download/getDownloadStatus/getRunningStatus/start
 * - WindowControl_$_setThemeMode
 * - QuickEntry_$_setRecentChats
 * - Account_$_setAccountDetails
 * - DesktopIntl_$_getInitialLocale/requestLocaleChange
 */

const { ipcMain } = require('electron');
const EventEmitter = require('events');
const path = require('path');
const fs = require('fs');
const { createDirs } = require('../../../cowork/dirs.js');
const { redactCredentials } = require('../../../cowork/credential_classifier.js');
const safeFs = require('./safe_fs.js');

const LOG_PREFIX = '[claude-native-stub]';
const DIRS = global.__coworkDirs || createDirs();

function log(...args) {
  console.log(LOG_PREFIX, ...args);
}

function trace(category, msg, data = null) {
  const safeMsg = typeof msg === 'string' ? redactCredentials(msg) : msg;
  // trace() runs before the real work of showNotification, revealInFinder and
  // the rest, so it must never throw: if redaction ever leaves text that is
  // not JSON, keep the redacted string instead.
  let safeData = null;
  if (data != null) {
    const redacted = redactCredentials(JSON.stringify(data));
    try { safeData = JSON.parse(redacted); } catch (_) { safeData = redacted; }
  }
  const entry = {
    ts: new Date().toISOString(),
    cat: category,
    msg: safeMsg,
    data: safeData,
  };
  // Write to trace file if CLAUDE_NATIVE_TRACE is set
  if (process.env.CLAUDE_NATIVE_TRACE) {
    const logDir = process.env.CLAUDE_LOG_DIR ||
      DIRS.coworkLogsDir;
    try {
      fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
      fs.appendFileSync(
        path.join(logDir, 'claude-native-trace.log'),
        JSON.stringify(entry) + '\n',
        { mode: 0o600 }
      );
    } catch (e) {}
  }
}

function canonicalizeResolvableHostPath(hostPath) {
  if (typeof hostPath !== 'string' || !path.isAbsolute(hostPath)) {
    return hostPath;
  }
  try {
    return fs.realpathSync(hostPath);
  } catch (_) {
    return hostPath;
  }
}

// ============================================================
// System, process and file helpers (asar 19.x)
// ============================================================

const PROC_DIR = '/proc';
const MOUNTINFO_FILE = '/proc/self/mountinfo';
const MOUNTINFO_MOUNT_POINT_FIELD = 4;
const MOUNTINFO_OCTAL_ESCAPE = /\\([0-7]{3})/g;
const NUMERIC_DIR_NAME = /^\d+$/;
const OCTAL_RADIX = 8;

/**
 * Whether any process on the machine runs an executable from a folder.
 *
 * The bundle asks before it replaces or deletes a fixed-path copy of Claude
 * Code, so the folder of a running binary is left alone. The `name` argument
 * (the binary's file name) is deliberately not required to match: any process
 * running from the folder keeps it, which errs on the side of not deleting.
 * Processes whose /proc/<pid>/exe cannot be read (another user's, or ended
 * during the scan) are skipped.
 *
 * @param {string} dir Folder the executables would run from; resolved to an absolute path.
 * @param {string} name File name the bundle expects to run there; informational only.
 * @returns {Promise<boolean>} True if at least one readable process runs from `dir` or beneath it.
 */
async function anyProcessRunsFrom(dir, name) {
  if (typeof dir !== 'string' || dir === '') {
    return false;
  }
  const root = path.resolve(dir);
  const entries = await fs.promises.readdir(PROC_DIR);
  for (const entry of entries) {
    if (!NUMERIC_DIR_NAME.test(entry)) {
      continue;
    }
    let executable;
    try {
      executable = await fs.promises.readlink(path.join(PROC_DIR, entry, 'exe'));
    } catch (_) {
      continue;
    }
    if (executable === root || executable.startsWith(root + path.sep)) {
      return true;
    }
  }
  return false;
}

/**
 * Turns the octal escapes the kernel writes into /proc/self/mountinfo back into
 * characters (`\040` space, `\011` tab, `\012` newline, `\134` backslash).
 *
 * @param {string} field One whitespace-separated mountinfo field.
 * @returns {string} The field with every three-digit octal escape decoded.
 */
function decodeMountinfoField(field) {
  return field.replace(MOUNTINFO_OCTAL_ESCAPE, (_, octal) => String.fromCharCode(parseInt(octal, OCTAL_RADIX)));
}

/**
 * Mount points at or beneath a folder, read from /proc/self/mountinfo.
 *
 * The bundle calls this synchronously and throws if the answer is null, so
 * the result is always an array. A folder that does not exist has nothing
 * mounted beneath it. An unreadable mountinfo throws, as no honest answer
 * can be given then.
 *
 * @param {string} dir Folder to look in; symbolic links are resolved first.
 * @returns {string[]} Mount points equal to or beneath the resolved folder; empty when there are none.
 */
function mountsInMacFolder(dir) {
  let root;
  try {
    root = fs.realpathSync(dir);
  } catch (_) {
    return [];
  }
  const prefix = root === path.sep ? root : root + path.sep;
  const mountPoints = [];
  for (const line of fs.readFileSync(MOUNTINFO_FILE, 'utf8').split('\n')) {
    const field = line.split(' ')[MOUNTINFO_MOUNT_POINT_FIELD];
    if (field === undefined) {
      continue;
    }
    const mountPoint = decodeMountinfoField(field);
    if (mountPoint === root || mountPoint.startsWith(prefix)) {
      mountPoints.push(mountPoint);
    }
  }
  return [...new Set(mountPoints)];
}

/**
 * Error for a macOS add-on call that Linux cannot carry out. Members whose
 * callers catch failures throw or reject with it, so the caller takes its own
 * "unavailable" path instead of trusting a made-up answer.
 *
 * @returns {Error} Error with code ENOSYS; its message starts with the code, as the add-on's own errors do.
 */
function notOnLinux() {
  return Object.assign(new Error('ENOSYS: not available on Linux'), { code: 'ENOSYS' });
}

/**
 * Error for a hardware-key call; Linux has no hardware-backed key store. The
 * bundle classifies key errors by message, not code: the device registry maps
 * the "hardwareKeyUnavailable:" prefix to "no_tpm" and takes its keyless path,
 * and the umber-finch check maps it to its "unavailable" result.
 *
 * @returns {Error} Error with code ENOSYS and a message starting with "hardwareKeyUnavailable:".
 */
function noHardwareKey() {
  return Object.assign(new Error('hardwareKeyUnavailable: no hardware-backed key store on Linux'),
    { code: 'ENOSYS' });
}

// ============================================================
// Keyboard constants (used by the app)
// ============================================================

const KeyboardKeys = {
  ESCAPE: 27,
  ENTER: 13,
  TAB: 9,
  BACKSPACE: 8,
  DELETE: 46,
  ARROW_UP: 38,
  ARROW_DOWN: 40,
  ARROW_LEFT: 37,
  ARROW_RIGHT: 39,
};

// ============================================================
// Auth request stub - falls back to system browser
//
// OAUTH COMPLIANCE:
// This class satisfies the IPC contract for @ant/claude-native's
// AuthRequest. It performs exactly ONE action: open a URL in the
// user's default browser via xdg-open.
//
// What this stub DOES:
//   - Opens the Anthropic OAuth URL in the system browser
//
// What this stub DOES NOT do:
//   - Intercept, capture, or process the OAuth callback
//   - Read, store, or forward any tokens or credentials
//   - Register any deep-link / protocol handler (claude://)
//   - Communicate with any server or external service
//
// The OAuth callback is handled entirely by the unmodified Claude
// Desktop renderer code, which manages its own session with
// Anthropic's servers. isAvailable() returns false to signal that
// no native auth window is available — the renderer falls back to
// its own browser-based OAuth flow.
// ============================================================

class AuthRequest extends EventEmitter {
  constructor() {
    super();
  }

  start(url, _callbackUrl) {

    const ALLOWED_AUTH_ORIGINS = [
      'https://claude.ai', 'https://auth.anthropic.com',
      'https://accounts.anthropic.com', 'https://console.anthropic.com',
    ];
    let parsedUrl;
    try { parsedUrl = new URL(url); } catch (_) {
      this.emit('error', new Error('Malformed auth URL'));
      return;
    }
    if (!ALLOWED_AUTH_ORIGINS.includes(parsedUrl.origin)) {
      console.error('[claude-native] Blocked non-Anthropic auth URL:', parsedUrl.origin);
      this.emit('error', new Error('Auth URL origin not in allowlist: ' + parsedUrl.origin));
      return;
    }


    const { execFile } = require('child_process');
    execFile('xdg-open', [url], (err) => {
      if (err) console.error('[claude-native] Failed to open browser:', err.message);
    });

    // Signal that native auth is unavailable — the renderer handles
    // the OAuth callback itself. We never see the token.
    setTimeout(() => {
      this.emit('error', new Error('Authentication via system browser - callback handled by renderer'));
    }, 100);
  }

  cancel() {
    this.emit('cancelled');
  }

  static isAvailable() {
    return false; // No native auth window — renderer handles OAuth directly
  }
}

// ============================================================
// Native binding stub
// The real module loads a .node file - we provide JS equivalents
// ============================================================

const nativeStub = {
  // Platform detection
  platform: 'darwin',   // Spoofed for Cowork support
  arch: 'arm64',        // Spoofed for Cowork support

  // System integration stubs
  getSystemTheme: () => 'dark',
  setDockBadge: (text) => { trace('NATIVE', 'setDockBadge', { text }); },
  showNotification: (title, body) => {
    trace('NATIVE', 'showNotification', { title, body });
    // Could use notify-send or node-notifier here
  },

  // File system integration
  revealInFinder: (filePath) => {
    trace('NATIVE', 'revealInFinder', { path: filePath });
    // xdg-open on Linux — open the directory itself when given a directory,
    // otherwise reveal the nearest existing parent for missing files.
    const { spawn } = require('child_process');
    let revealDir = filePath;
    try {
      const stats = fs.statSync(filePath);
      revealDir = stats.isDirectory()
        ? canonicalizeResolvableHostPath(filePath)
        : canonicalizeResolvableHostPath(path.dirname(filePath));
    } catch (_) {
      // Only fall back to immediate parent, not arbitrary ancestors
      const parentDir = path.dirname(filePath);
      try {
        fs.accessSync(parentDir, fs.constants.R_OK);
        revealDir = parentDir;
      } catch (_) {
        console.error('[claude-native] revealInFinder: target and parent missing:', filePath);
        return; // Don't open unrelated directories
      }
    }
    spawn('xdg-open', [revealDir], { detached: true, stdio: 'ignore' });
  },

  // Accessibility — deny by default (Linux has no TCC prompt)
  isAccessibilityEnabled: () => false,
  requestAccessibilityPermission: () => Promise.resolve(false),

  // Screen capture — deny by default (Linux has no TCC prompt)
  hasScreenCapturePermission: () => false,
  requestScreenCapturePermission: () => Promise.resolve(false),

  // macOS page guards and menu hooks (asar 19.x). The add-on hooks AppKit so
  // pages cannot open menus, print dialogs or file panels, or receive dropped
  // folders, without the user's consent. Linux has no such hook, so every
  // guard reports false ("not in place") instead of claiming a protection
  // that does not exist; the app logs that and carries on.

  /** Keeps an AppKit key equivalent for a menu item; false leaves Electron's accelerator in charge. */
  keepMenuKey: (label, key) => false,
  /** Whether the data folder may be opened in Finder; nothing to configure on Linux. */
  setMacDataFolderOpen: (allowed) => { trace('guard', 'setMacDataFolderOpen ignored on Linux', { allowed }); },
  /** Guard against page-initiated context menus; false: not in place. */
  setMacPageMenuGuard: (enabled) => false,
  /** Guard against page-initiated print dialogs; false: not in place. */
  setMacPagePrintGuard: (enabled) => false,
  /** Confirmation before pages receive uploaded folders; false: not in place. */
  setFolderUploadGuard: (enabled, onRequest) => false,
  /** Guard that stops hiding a window from answering its file dialog; false: not in place. */
  setMacFilePanelGuard: (enabled) => false,
  /** Check that keeps a hung network share from freezing a file panel; false: not in place. */
  setMacPanelFolderLook: (enabled) => false,
  /** Fix that keeps a window in front of the focused one drawing; "no-add-on" is the asar's own "unavailable" state. */
  setMacCoveredCheck: (enabled) => 'no-add-on',
  /** Turns macOS's low-memory pause of background apps on or off; false: Linux has no such pause to switch. */
  setMacLowMemoryPause: (enabled) => false,

  /**
   * Forced exit if quitting stalls. Ignored: on Linux the wrapper's
   * gracefulQuit() already ends the process with app.exit().
   */
  exitWithin: (exitCode, timeoutMs) => { trace('quit', 'exitWithin ignored on Linux', { exitCode, timeoutMs }); },

  /** Memory footprint per pid; one null per pid since Linux has no equivalent here. */
  readProcessFootprints: (pids) => Promise.resolve((Array.isArray(pids) ? pids : []).map(() => null)),

  // macOS window, page and input calls (asar 19.x). They query AppKit, the window
  // server or the event tap, which have no Linux equivalent. Each member answers in
  // the shape its caller expects for "unavailable": null where the caller logs
  // "no value", false where it reports "not supported", an empty array where it
  // spreads the result, and undefined where the result is ignored. Nothing is
  // claimed as restored, kept or allowed.

  /** Print title and orientation allowance; nothing to allow on Linux. */
  allowMacPagePrint: (title, landscape) => undefined,
  /** Print events the caller spreads into its list; no AppKit print events here. */
  sendMacPagePrintEvent: (event) => [],
  /** Whether a window can be brought back unseen; no AppKit restore, so false. */
  canRestoreWindowUnseen: (handle) => false,
  /** Space id of a window; null, which the caller logs as "no Space". */
  getWindowSpaceId: (handle) => null,
  /** Moves a window back to a Space; false: not supported. */
  restoreWindowToSpace: (handle, spaceId) => false,
  /** Restores a window to full screen; false: not supported. */
  restoreWindowToFullScreen: (handle) => false,
  /** Whether another app is full screen; null, so the caller's `?? true` default applies. */
  isOtherAppFullscreen: () => null,
  /** Keeps a window shown; false, the caller logs that it could not be honoured. */
  keepWindowShown: (handle) => false,
  /** Share of a window that is uncovered, 0 to 1; null so the caller can check typeof number. */
  windowUncoveredShare: (handle) => null,
  /** Releases AppKit buffers of a window; nothing to release on Linux. */
  freeMacWindowBuffers: (handle) => undefined,
  /** Frontmost app details; null when the window server offers none. */
  getFrontmostAppInfo: () => null,
  /** Milliseconds since the last input event; null, as no input clock is read here. */
  currentInputAgeMs: () => null,
  /** Whether the last hot key came from this process; false, nothing is tracked. */
  hotKeyWasPostedByThisProcess: () => false,
  /** Text lookup mode switch; false: not supported. */
  setMacTextLookupMode: (mode) => false,
  /** Text lookup timings; nothing is measured, so undefined. */
  takeMacTextLookupTimes: () => undefined,
  /** Pointer lock while a drag is in flight; no pointer guard on Linux. */
  guardMacPointerLocation: () => undefined,
  /** Seconds since a pointer drop; null, as no drop is tracked. */
  secondsSinceMacPointerDrop: () => null,
  /** Hides the system pointer for computer use; false: not supported. */
  cuSetSystemPointerHidden: (hidden) => false,
  /** Adds the macOS Help search entry; nothing to add on Linux. */
  addMacHelpSearch: () => undefined,
  /** Clipboard change counts; null, as the clipboard is not sampled here. */
  readMacClipboardCounts: () => null,
  /** Whether the file panel is ready; false, no AppKit file panel exists. */
  readyMacFilePanel: () => false,
  /** Records the start of a file panel; nothing to record on Linux. */
  macFilePanelBegan: (stamp) => undefined,
  /** Answer for a folder in the file panel; undefined: the caller keeps its default path. */
  macFolderAnswers: (folderPath) => undefined,
  /** Notes a folder the user picked; nothing to note on Linux. */
  noteFolder: (folderPath) => undefined,
  /** Answer to a folder upload prompt; only reached if the upload guard were on, so nothing to do. */
  answerFolderUpload: (requestId, answer) => undefined,
  /** Milliseconds the machine has been awake; CLOCK_MONOTONIC stops during suspend, so this is the real clock. */
  awakeMilliseconds: () => Number(process.hrtime.bigint() / 1000000n),

  // macOS system, process and file calls (asar 19.x). Members with a Linux
  // source (/proc) answer for real; the rest return the value their caller
  // treats as "unavailable". Members the bundle feature-detects and that must
  // stay missing are listed with their reasons in absent.json.

  /** Which launcher started the app; null, which the caller records as "failed". */
  readMacLauncher: () => null,
  /** Hardware UUID; undefined, so no device identifier is handed out and the caller skips the hashed id. */
  readMacPlatformUuid: () => undefined,
  /** Main-thread wait states per pid; none are read on Linux. */
  readThreadWaits: (pids) => [],
  /** Value from a binary plist; null, so the caller uses its own fallback. */
  parsePlistValue: (buffer, key, flag) => null,
  /** Advisory lock on a file; the caller's own "unavailable" answer. */
  lockFile: (filePath) => 'unavailable',
  /** Ends a child stopped by suspend; 'skipped', as the caller only acts on 'ended'. */
  endChildIfSuspended: (pid, ms) => 'skipped',
  /** Whether any process runs from a folder; reads /proc/<pid>/exe. */
  anyProcessRunsFrom,
  /** Mount points at or beneath a folder; reads /proc/self/mountinfo. */
  mountsInMacFolder,
  /**
   * Apple code signature check. Linux cannot evaluate a designated requirement,
   * so every call gets the bundle's own "unavailable" form ({ ok: false,
   * error: 'unavailable' }, as in its `?? {ok:!1,error:"unavailable"}` fallback)
   * and never ok: true. The Claude Code caller (Ulo) only checks a fixed-path
   * copy of claude.app/Contents/MacOS/claude under userData; ok: false makes it
   * start Claude Code from the install instead, so the Linux CLI is not blocked.
   * Other callers (Android tools, Windows updater) read `error` as "no verdict".
   */
  verifyCodeSignature: (filePath, requirement, timeoutMs, flag) =>
    Promise.resolve({ ok: false, error: 'unavailable' }),

  // macOS process, job and tree calls (asar 19.x). Image read-ahead and the
  // stall watch use Mach APIs with no Linux counterpart. Each answers "nothing
  // read" or fails with ENOSYS where the caller catches it; the job and tree
  // readers the bundle feature-detects are listed in absent.json.

  /** Pages of a process image in use; null, which the caller reads as no ranges. */
  processImagePagesInUse: (pid) => Promise.resolve(null),
  /** Reads a process image ahead; null, which the caller logs as no outcome (`?.outcome`). */
  readProcessImageAhead: (pid, imageBytes, ranges) => Promise.resolve(null),
  /** Reads the app's own image ahead; rejects, which the caller records as "failed". */
  readOwnImageAhead: (ranges) => Promise.reject(notOnLinux()),
  /** Main-thread stall watch beat; throws, so the caller switches the watch off instead of trusting it. */
  stallWatchBeat: (deadlineMs) => {
    throw notOnLinux();
  },

  // macOS file calls (asar 19.x): APFS clones and block sharing, iCloud
  // materialisation, fd-relative tree removal and content versions. The
  // callers catch failures, so the work calls reject with ENOSYS instead of
  // claiming it was done; content versions resolve null ("no version").

  /** Removes a tree beneath an opened root; rejects, and the caller's .catch() leaves the folder. */
  removeTreeAt: (rootFd, name) => Promise.reject(notOnLinux()),
  /** Blocks held by build folders (Simulator build disk); rejects, the caller's .catch() skips the report. */
  heldBlocksAt: (fds, limit) => Promise.reject(notOnLinux()),
  /** Shares identical blocks between Simulator build clones; rejects, the caller logs the failure. */
  shareBlocksAt: (fd, options) => Promise.reject(notOnLinux()),
  /** Downloads an iCloud dataless file; rejects, and the caller reads the ENOSYS code from the message. */
  materializeDatalessFile: (volPath) => Promise.reject(notOnLinux()),
  /** Content version of a file at a path; null, so the caller records no version. */
  contentVersionAt: (filePath) => Promise.resolve(null),
  /** Content version of an opened file; null, never equal to a recorded version, so no change is excused. */
  contentVersionOf: (filePath) => Promise.resolve(null),

  // macOS hardware key and attestation calls (asar 19.x). Linux has no Secure
  // Enclave and no attested Mach channel, so no key, signature or attested
  // answer is ever handed out. The key calls reject with a
  // "hardwareKeyUnavailable:" message, which the device registry reads as
  // "no_tpm" (keyless device) and the umber-finch check as "unavailable"; any
  // other message makes the registry fail the device lookup. The attested
  // request rejects with ENOSYS, which pairing logs as "native call threw".
  // All reject rather than throw, because some callers pass the promise
  // straight into a wrapper that only catches rejections.

  /** Creates or loads a Secure Enclave key; rejects, so the device registry goes keyless. */
  hardwareKeyGetOrCreate: (tag, afterFirstUnlock) => Promise.reject(noHardwareKey()),
  /** Signs with a Secure Enclave key; rejects, so nothing is ever signed. */
  hardwareKeySign: (tag, payload) => Promise.reject(noHardwareKey()),
  /** Request to a partner over an attested Mach channel; rejects, the caller reports "native call threw". */
  attestedMachRequest: (service, teamId, body) => Promise.reject(notOnLinux()),
  /** Login session state; null (unknown), so protected data counts as shut, as without the call. */
  readMacSessionState: () => null,

  // Other macOS calls (asar 19.x): the page picker hook, a CPU probe and the
  // first-frame fill. Nothing is allowed, claimed or painted on Linux.

  /** Re-sends the events of a page's picker; nothing to send on Linux, and the caller ignores the result. */
  sendMacPagePickerEvents: () => undefined,
  /** Allows a page's picker to open; nothing to allow on Linux. */
  allowMacPagePicker: () => undefined,
  /** Whether the CPU lacks SSE4.2; false (not known to lack it), the same answer the caller gives on a throw. */
  cpuLacksSse42: () => false,
  /** Paints a hidden window's background; throws, so the caller logs that nothing was painted. */
  fillWindow: (handle, rgb) => {
    throw notOnLinux();
  },
};

// ============================================================
// Window management stubs
// ============================================================

function focus_window(handle) {
  // Could implement with xdotool or wmctrl
  log('focus_window not implemented on Linux');
  return false;
}

function get_active_window_handle() {
  // Could implement with xdotool
  return null;
}

// ============================================================
// Preferences stubs (Linux uses different config systems)
// ============================================================

function read_plist_value(domain, key) {
  return null;
}

function read_cf_pref_value(domain, key) {
  return null;
}

function read_registry_values(request) {
  return null;
}

function write_registry_value(request) {
  return false;
}

function get_app_info_for_file(filePath) {
  const resolvedPath = canonicalizeResolvableHostPath(filePath);
  const fallbackName = path.basename(resolvedPath || filePath || '');
  const info = {
    path: resolvedPath,
    name: fallbackName,
    displayName: fallbackName,
  };
  if (typeof resolvedPath !== 'string' || resolvedPath.length === 0) {
    return info;
  }
  try {
    const { execFileSync } = require('child_process');
    const mimeType = execFileSync('xdg-mime', ['query', 'filetype', resolvedPath], {
      encoding: 'utf-8',
      timeout: 2000,
    }).trim();
    if (mimeType) {
      info.mimeType = mimeType;
      try {
        const desktopFile = execFileSync('xdg-mime', ['query', 'default', mimeType], {
          encoding: 'utf-8',
          timeout: 2000,
        }).trim();
        if (desktopFile) {
          const desktopId = desktopFile.replace(/\.desktop$/i, '');
          info.desktopFile = desktopFile;
          info.id = desktopId;
          info.bundleIdentifier = desktopId;
          info.name = desktopId;
          info.displayName = desktopId;
        }
      } catch (_) {}
    }
  } catch (_) {}
  return info;
}

// ============================================================
// Module initialization
// ============================================================

// NOTE: this module registers no IPC handlers. Linux overrides are installed
// by frame-fix-wrapper.js from cowork/ipc_overrides.js.

log('claude-native stub loaded successfully');

// ============================================================
// Module exports
// ============================================================

module.exports = {
  // Keyboard constants
  KeyboardKeys,

  // Auth
  AuthRequest,

  // Window management (snake_case and camelCase)
  focus_window,
  focusWindow: focus_window,
  get_active_window_handle,
  getActiveWindowHandle: get_active_window_handle,

  // Preferences (snake_case and camelCase)
  read_plist_value,
  readPlistValue: read_plist_value,
  read_cf_pref_value,
  readCfPrefValue: read_cf_pref_value,
  read_registry_values,
  readRegistryValues: read_registry_values,
  write_registry_value,
  writeRegistryValue: write_registry_value,
  get_app_info_for_file,
  getAppInfoForFile: get_app_info_for_file,

  // safe-fs containment API (asar 1.22209.x): openRootDir + *Beneath ops.
  ...safeFs,

  // Native stub functions
  ...nativeStub,
};

module.exports.default = module.exports;
