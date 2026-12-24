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
// Process memory footprints (asar 2.9939.x process-memory sampler)
//
// The app calls readProcessFootprints(pids) and chains .finally()/.catch()
// on the result, so it must return a Promise. The resolved array is indexed
// by position against `pids`; each slot is
// { footprintBytes, commitBytes, creationTime } or null when unreadable.
// It never rejects: a rejection nulls the whole batch app-side.
//
// footprintBytes ~ macOS phys_footprint: private anonymous resident memory
// plus swapped-out pages (RssAnon + VmSwap from /proc/<pid>/status). VmRSS
// is deliberately not used — the app already gets rssBytes from ps.
// commitBytes is a Windows commit-charge concept; null (the app treats null
// as "absent"). creationTime is left null: readProcessCreationTime is not
// provided, so the app's pid-reuse check stays disarmed either way.
// ============================================================

function readProcessFootprint(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  let status;
  try {
    status = fs.readFileSync('/proc/' + pid + '/status', 'utf8');
  } catch (_) {
    return null;
  }
  const kb = (field) => {
    const m = status.match(new RegExp('^' + field + ':\\s+(\\d+)\\s+kB', 'm'));
    return m ? Number(m[1]) : null;
  };
  const rssAnonKb = kb('RssAnon');
  if (rssAnonKb === null) return null; // kernel thread or pre-4.5 kernel
  const swapKb = kb('VmSwap') || 0;
  return {
    footprintBytes: (rssAnonKb + swapKb) * 1024,
    commitBytes: null,
    creationTime: null,
  };
}

function readProcessFootprints(pids) {
  const list = Array.isArray(pids) ? pids : [];
  return Promise.resolve(list.map((pid) => readProcessFootprint(pid)));
}

// ============================================================
// Code signature verification (asar 5.x)
//
// Reached as maybeGetClaudeNative()?.verifyCodeSignature(path[, _, pkg]) --
// only the getter is optional, so a missing member threw. Two consumers:
//   - the updater chains .catch() on the RESULT, so this must return a Promise;
//     it accepts only { ok: true, signerSha256 } from a known signer;
//   - the in-app browser's native-messaging host check (platform hard-coded
//     "darwin", so it runs here) falls back to { ok: false, error:
//     "unavailable" } itself when there is no verdict, and refuses the host.
// There is no code-signing authority to ask on Linux, so this FAILS CLOSED with
// exactly that fallback verdict: never ok, no signerSha256, no numeric status
// (looked up in a per-platform table), never "timeout" (which starts a retry
// backoff), and it never throws or rejects.
// ============================================================

function verifyCodeSignature(_filePath, _options, _packageName) {
  return Promise.resolve({ ok: false, error: 'unavailable' });
}

// ============================================================
// Optional add-on calls (asar 19.x)
//
// Reached as LOADER()?.NAME(...), where LOADER is the bundle's lazy native
// loader -- `is` in the main chunks, re-exported as `Vwn` and friends, `un` in
// heavyWorkWorker -- which returns null when the add-on is absent (the off-mac
// case), so the optional chain yields undefined. Because this stub module IS
// present, every member it lacked threw instead, from "Something went wrong"
// on sending a Code message (getFrontmostAppInfo) to unhandled rejections at
// launch. Each one in OPTIONAL_ADDON_CALLS returns undefined: exactly what
// the absent add-on gives. Four do not, because their callers use the result
// itself: three answer [] and readMacSessionState answers null (both below).
//
// How the list was derived (asar 19.39161.7), to redo on a new asar: take
// every `X()?.NAME(` call in .vite/build where X is one of the native loaders
// above and NAME is an export string of the macOS claude-native-binding.node
// (read with `strings`, never loaded), minus what this stub already exports.
// Before adding a name, grep for a `typeof ....NAME` capability check and
// read what the caller does with the result: undefined is only right where
// the result itself is optional-chained or ??-defaulted. Two shapes are not:
// readMacSessionState (null, see below) and the three that are used as
// arrays (OPTIONAL_ADDON_ARRAY_CALLS). Do NOT add
// treeFill or copyWake: the bundle tests them with typeof to decide whether
// a whole native family is available (defining one makes the rest of that
// unimplemented family mandatory). cloneAt and swapAt stay absent too: every
// caller is typeof-guarded or catches and falls back (a plugin copy falls
// back to a link), or is win32/VM-only.
// ============================================================

const OPTIONAL_ADDON_CALLS = [
  // macOS UI / window / input
  'keepMenuKey', 'setMacDataFolderOpen', 'setMacPagePrintGuard', 'setMacPageMenuGuard',
  'setFolderUploadGuard', 'readyMacFilePanel', 'allowMacPagePrint', 'answerFolderUpload',
  'canRestoreWindowUnseen', 'cuSetSystemPointerHidden', 'currentInputAgeMs',
  'freeMacWindowBuffers', 'getFrontmostAppInfo', 'getWindowSpaceId', 'isOtherAppFullscreen',
  'keepWindowShown', 'readMacClipboardCounts', 'readMacLauncher', 'readMacPlatformUuid',
  'restoreWindowToFullScreen', 'restoreWindowToSpace',
  'sendMacPagePrintEvent', 'setMacCoveredCheck', 'setMacFilePanelGuard', 'setMacLowMemoryPause',
  'setMacPanelFolderLook', 'setMacTextLookupMode', 'takeMacTextLookupTimes', 'windowUncoveredShare',
  'allowMacPagePicker', 'sendMacPagePickerEvents',
  'getDisplayUuid', 'isSpeakerMuted', 'keepWindowInCycle', 'lockScreen', 'watchPlayingSound', // 19.56994.1
  // process / file / diagnostics
  'contentVersionAt', 'contentVersionOf', 'cpuLacksSse42', 'endChildIfSuspended', 'exitWithin',
  'lockFile', 'parsePlistValue', 'processImagePagesInUse', 'readProcessImageAhead',
  'umberFinchNow', 'changeMark', 'changesSince',
  // Windows-only
  'isWindowsTokenElevated', 'shortPathName',
];
const macOnlyAddonCalls = {};
for (const name of OPTIONAL_ADDON_CALLS) {
  macOnlyAddonCalls[name] = function () { return undefined; };
}

// Reached through the loader too, but the RESULT is used as an array without
// a guard of its own, so undefined would throw where the absent add-on (a null
// loader) never gets that far:
//   enumRegistrySubkeys / enumRegistryValues -- for-of, .includes, .flatMap and
//     `LOADER()?.enumRegistryValues(...).find(...)` (one site with no try);
//   readThreadWaits -- `[a, b, c] = await LOADER().readThreadWaits([...])`.
// A fresh empty array, returned synchronously (the registry sites do not
// await; `await []` serves the thread-wait sites), means "nothing found".
const OPTIONAL_ADDON_ARRAY_CALLS = [
  'enumRegistrySubkeys', 'enumRegistryValues', 'readThreadWaits',
];
for (const name of OPTIONAL_ADDON_ARRAY_CALLS) {
  macOnlyAddonCalls[name] = function () { return []; };
}

// readMacSessionState() answers null, not undefined. Two consumers (19.x):
//   - the screen-lock check (7 call sites in 19.39161.7: global shortcuts,
//     Quick Entry, the dictation hotkey, the caps-lock trigger, ...) reads it as
//       e = LOADER(); return !e || typeof e.readMacSessionState != "function"
//         ? null : e.readMacSessionState()
//     and then tests `=== null` ("could not read: treat the session as
//     locked") before dereferencing `.hasSessionDictionary` -- undefined
//     passes that test and throws a TypeError in every one of them. null is
//     exactly what the probe returns when the add-on is absent.
//   - telemetry reads `LOADER()?.readMacSessionState()?.onConsole`, which
//     needs the member to exist and gives undefined for null.
macOnlyAddonCalls.readMacSessionState = function () { return null; };

// Work the add-on would carry out, whose callers take any answer as "done":
// the device registry reads `await LOADER()?.hardwareKeyGetOrCreate(...)` as a
// key that now exists. These reject, so nothing is ever reported as created,
// signed, attested, shared or removed. The key calls need their own message:
// the registry maps the "hardwareKeyUnavailable:" prefix to "no_tpm" (a device
// without a hardware key) and fails the device lookup on any other. The others
// lead with the errno, which their callers parse out of the message.
function rejectOnLinux(message) {
  return () => Promise.reject(Object.assign(new Error(message), { code: 'ENOSYS' }));
}
for (const name of ['hardwareKeyGetOrCreate', 'hardwareKeySign']) {
  macOnlyAddonCalls[name] = rejectOnLinux('hardwareKeyUnavailable: no hardware-backed key store on Linux');
}
for (const name of [
  'attestedMachRequest', 'heldBlocksAt', 'materializeDatalessFile', 'removeTreeAt', 'shareBlocksAt',
]) {
  macOnlyAddonCalls[name] = rejectOnLinux('ENOSYS: not available on Linux');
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

  // Process memory sampler
  readProcessFootprints,

  // Code signature verification (asar 5.x): always "unavailable", fails closed
  verifyCodeSignature,

  // optional add-on calls (asar 19.x): answer as the absent add-on would
  ...macOnlyAddonCalls,

  // safe-fs containment API (asar 1.22209.x): openRootDir + *Beneath ops.
  ...safeFs,

  // Native stub functions
  ...nativeStub,
};

module.exports.default = module.exports;
