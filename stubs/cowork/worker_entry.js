'use strict';

// Entry point for the bundle's utility processes (see spawn_gate.js). Installs
// the spawn gate, then runs the worker script Electron was asked to start.
//
// A worker sees the real platform and the real process.resourcesPath, where no
// Helpers/disclaimer exists. If the gate cannot be installed the worker still
// starts, and its wrapped spawns fail with ENOENT.

const os = require('os');
const {
  WORKER_ENTRY_ENV, helperPath, installSpawnGate,
} = require('./spawn_gate.js');
const { createExecCapabilityRegistry } = require('./exec_capability_registry.js');

const script = process.env[WORKER_ENTRY_ENV];
delete process.env[WORKER_ENTRY_ENV];

try {
  installSpawnGate({
    disclaimerBin: helperPath(process.resourcesPath),
    registry: createExecCapabilityRegistry({ homedir: os.userInfo().homedir }),
  });
} catch (e) {
  console.error('[spawn-gate] not installed in this worker: ' + (e && e.message));
}

process.argv[1] = script;
require(script);
