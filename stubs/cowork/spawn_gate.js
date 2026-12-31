'use strict';

// ============================================================================
// Spawn gate: where the bundle's Helpers/disclaimer wrap meets our admission
// ============================================================================
//
// The asar runs its children through a macOS helper, `Helpers/disclaimer
// [--flags] -- <cmd> [args...]`. That helper does not exist here, so the gate
// recognises a spawn of its path, reads the real command out of argv and asks
// the exec capability registry. What the registry admits runs; what it refuses
// falls through to the helper path, which is a stub that exits 127 (main
// process) or is missing (workers). The gate holds no policy: see
// resolveDisclaimerCommand in exec_capability_registry.js.
//
// It sits on ChildProcess.prototype.spawn and the spawn_sync binding, the two
// functions every child_process API ends in, for two reasons:
//
//  1. asar 19.x installs a hook at that same level. For a target that is a
//     shebang script it rewrites the spawn to `<helper> --ports-only -- <argv>`.
//     An interception of child_process.spawn() sits above that hook and never
//     sees the rewrite, so npx, xdg-open and every wrapper script ended in the
//     exit-127 stub. The hook calls whatever spawn it found when it loaded, and
//     we load first, so from here the rewrite is just another wrapped command.
//  2. The bundle's utility processes (shell-path, file-index, heavy-work, ...)
//     do not load frame-fix-wrapper.js. The same gate goes in there through
//     worker_entry.js, so a worker's git or login shell passes the same
//     registry. Patching the wrap out of the worker bundles would also make
//     them spawn, but past the registry.

const path = require('path');

const WORKER_ENTRY_ENV = 'COWORK_WORKER_ENTRY';
const BUNDLE_SCRIPT = /\/\.vite\/build\/(?:.+\/)?[^/]+\.c?js$/;

function helperPath(resourcesPath) {
  return path.join(path.dirname(resourcesPath), 'Helpers', 'disclaimer');
}

function pathFromEnvPairs(envPairs) {
  if (!Array.isArray(envPairs)) return undefined;
  const pair = envPairs.find((p) => typeof p === 'string' && p.startsWith('PATH='));
  return pair && pair.slice(5);
}

function createSpawnGate({ disclaimerBin, registry }) {
  // `options` is what child_process hands the binding: file, args (args[0] is
  // argv[0]) and envPairs. They are swapped for the call and put back after,
  // because the 19.x hook and Node itself read them again.
  function run(options, eligible, spawn) {
    if (!options || options.file !== disclaimerBin || !Array.isArray(options.args) ||
        !eligible(options.args)) {
      return spawn();
    }
    const admitted = registry.resolveDisclaimerCommand(options.args.slice(1), {
      pathEnv: pathFromEnvPairs(options.envPairs),
    });
    if (!admitted) return spawn();
    const { file, args } = options;
    options.file = admitted.cmd;
    options.args = [admitted.argv0, ...admitted.rest];
    try {
      return spawn();
    } finally {
      options.file = file;
      options.args = args;
    }
  }

  const always = () => true;
  // Synchronous calls: only what the 19.x hook rerouted, meaning a script the
  // caller spawned directly. The bundle's own synchronous wraps have never run
  // here -- one is an `rm -rf` of its lock folder -- and stay refused.
  const rerouted = (args) => args[1] === '--ports-only' && args[2] === '--';

  function install({ asynchronous, synchronous }) {
    if (asynchronous) {
      const spawn = asynchronous.spawn;
      asynchronous.spawn = function(options) {
        return run(options, always, () => spawn.call(this, options));
      };
    }
    if (synchronous) {
      const spawn = synchronous.spawn;
      synchronous.spawn = function(options) {
        return run(options, rerouted, () => spawn.call(this, options));
      };
    }
  }

  return Object.freeze({ install });
}

// Install in this process. Must run before the bundle loads.
function installSpawnGate({ disclaimerBin, registry }) {
  let synchronous = null;
  try {
    synchronous = process.binding('spawn_sync');
  } catch (e) {
    // The bundle's hook uses the same binding, so without it there is nothing
    // to undo; without this gate a rerouted script stays refused.
    console.warn('[spawn-gate] no spawn_sync binding: ' + (e && e.message));
  }
  createSpawnGate({ disclaimerBin, registry }).install({
    asynchronous: require('child_process').ChildProcess.prototype,
    synchronous,
  });
}

// node-pty's spawn(file, args, options), for the pty-host worker behind the
// built-in terminal. It forks in native code, so the gate above never sees it.
// The path comes from the main process, whose resourcesPath differs from the
// worker's, so the helper is recognised by its place in the bundle layout.
// A refused command still runs the stub, and the terminal reports its exit.
function gatePtySpawn(spawn, registry) {
  return function(file, args, options) {
    if (typeof file === 'string' && file.endsWith('/Helpers/disclaimer') && Array.isArray(args)) {
      const admitted = registry.resolveDisclaimerCommand(args, {
        pathEnv: options && options.env && options.env.PATH,
      });
      if (admitted) return spawn.call(this, admitted.cmd, admitted.rest, options);
    }
    return spawn.apply(this, arguments);
  };
}

// utilityProcess.fork() that starts the bundle's own workers through
// worker_entry.js. Any other script is forked untouched.
function gateWorkerFork(fork, workerEntry) {
  return function(modulePath, args, options) {
    if (typeof modulePath !== 'string' || !BUNDLE_SCRIPT.test(modulePath)) {
      return fork.apply(this, arguments);
    }
    // Electron accepts fork(modulePath, options) as well.
    const forkArgs = Array.isArray(args) ? args : [];
    const forkOptions = Array.isArray(args) || args == null ? options : args;
    return fork.call(this, workerEntry, forkArgs, {
      ...forkOptions,
      env: { ...((forkOptions && forkOptions.env) || process.env), [WORKER_ENTRY_ENV]: modulePath },
    });
  };
}

module.exports = Object.freeze({
  WORKER_ENTRY_ENV,
  createSpawnGate,
  gatePtySpawn,
  gateWorkerFork,
  helperPath,
  installSpawnGate,
});
