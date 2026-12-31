const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// Regression coverage for issue #132: a claude-code-vm root that holds a
// binary which cannot run on Linux (a stale macOS Mach-O build, a dangling
// symlink, or a corrupt/partial download) must NOT be selected for spawn --
// doing so surfaces as "Claude Code process exited with code 127". The
// resolver should skip such entries and fall through to the native Linux
// binary (CLAUDE_CODE_PATH / ~/.local/bin/claude).

// The first 20 bytes of a little-endian ELF; e_machine is the last two.
function elfHeader(machine) {
  const header = Buffer.alloc(20);
  header.set([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01]);
  header.writeUInt16LE(machine, 18);
  return header;
}
const X86_64 = 62;
const AARCH64 = 183;
const onArm = os.machine() === 'aarch64';
const ELF_MAGIC = elfHeader(onArm ? AARCH64 : X86_64);
const FOREIGN_ELF = elfHeader(onArm ? X86_64 : AARCH64);
const MACHO_MAGIC = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00]);      // Mach-O 64-bit

function stageStub(t) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-binresolve-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const tempHome = path.join(tempRoot, 'home');
  const tempRepoRoot = path.join(tempRoot, 'packed-app');
  const tempStubDir = path.join(tempRepoRoot, 'stubs', '@ant', 'claude-swift', 'js');
  const modulePath = path.join(tempStubDir, 'index.js');

  fs.mkdirSync(tempStubDir, { recursive: true });
  fs.mkdirSync(tempHome, { recursive: true });
  const repoRoot = path.join(__dirname, '..', '..', '..');
  // The stub requires ../../../../cowork relative to its js/ dir, so cowork
  // must sit at the temp repo root as a sibling of stubs/.
  fs.cpSync(path.join(repoRoot, 'stubs', 'cowork'), path.join(tempRepoRoot, 'cowork'), { recursive: true });
  fs.copyFileSync(
    path.join(repoRoot, 'stubs', '@ant', 'claude-swift', 'js', 'index.js'),
    modulePath,
  );
  return { tempHome, tempRepoRoot, modulePath };
}

function writeBinary(p, magic) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, magic);
  fs.chmodSync(p, 0o755);
}

// Run resolveClaudeBinaryPath() in a child process so DIRS picks up our
// temp HOME/XDG_CONFIG_HOME at module-load time.
function resolveInChild({ tempHome, tempRepoRoot, modulePath }, extraEnv = {}, preamble = '') {
  // Exit immediately after resolving so the stub's async event/log noise
  // doesn't append to our marker on stdout.
  const script = `
    ${preamble}
    const addon = require(${JSON.stringify(modulePath)});
    const r = addon.resolveClaudeBinaryPath();
    process.stdout.write('<<RESOLVED>>' + r + '<<END>>');
    process.exit(0);
  `;
  const child = spawnSync(process.execPath, ['-e', script], {
    cwd: tempRepoRoot,
    env: {
      ...process.env,
      HOME: tempHome,
      XDG_CONFIG_HOME: path.join(tempHome, '.config'),
      XDG_DATA_HOME: path.join(tempHome, '.local', 'share'),
      ...extraEnv,
    },
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const m = /<<RESOLVED>>([\s\S]*?)<<END>>/.exec(child.stdout);
  assert.ok(m, 'resolver produced no output: ' + child.stdout);
  return m[1];
}

test('a Mach-O binary in claude-code-vm is skipped in favor of CLAUDE_CODE_PATH', (t) => {
  const ctx = stageStub(t);
  const vmBin = path.join(ctx.tempHome, '.config', 'Claude', 'claude-code-vm', '1.0.0', 'claude');
  writeBinary(vmBin, MACHO_MAGIC);

  const nativeBin = path.join(ctx.tempHome, '.local', 'bin', 'claude');
  writeBinary(nativeBin, ELF_MAGIC);

  const resolved = resolveInChild(ctx, { CLAUDE_CODE_PATH: nativeBin });
  assert.equal(resolved, nativeBin, 'should not select the Mach-O claude-code-vm binary');
});

test('a symlink in claude-code-vm is rejected (symlinks are banned)', (t) => {
  const ctx = stageStub(t);
  const vmDir = path.join(ctx.tempHome, '.config', 'Claude', 'claude-code-vm', '1.0.0');
  fs.mkdirSync(vmDir, { recursive: true });
  // The link resolves to a real, runnable ELF, so the only reason to reject it
  // is the symlink ban itself (lstat) -- this guards "real full paths only".
  const elfTarget = path.join(vmDir, 'claude.real');
  writeBinary(elfTarget, ELF_MAGIC);
  fs.symlinkSync(elfTarget, path.join(vmDir, 'claude'));

  const nativeBin = path.join(ctx.tempHome, '.local', 'bin', 'claude');
  writeBinary(nativeBin, ELF_MAGIC);

  const resolved = resolveInChild(ctx, { CLAUDE_CODE_PATH: nativeBin });
  assert.equal(resolved, nativeBin, 'a symlinked claude-code-vm entry must be rejected');
});

test('a dangling symlink in claude-code-vm is skipped', (t) => {
  const ctx = stageStub(t);
  const vmDir = path.join(ctx.tempHome, '.config', 'Claude', 'claude-code-vm', '1.0.0');
  fs.mkdirSync(vmDir, { recursive: true });
  fs.symlinkSync(path.join(ctx.tempHome, 'does-not-exist'), path.join(vmDir, 'claude'));

  const nativeBin = path.join(ctx.tempHome, '.local', 'bin', 'claude');
  writeBinary(nativeBin, ELF_MAGIC);

  const resolved = resolveInChild(ctx, { CLAUDE_CODE_PATH: nativeBin });
  assert.equal(resolved, nativeBin, 'should not select a dangling symlink');
});

test('a valid Linux ELF in claude-code-vm is preferred', (t) => {
  const ctx = stageStub(t);
  const vmBin = path.join(ctx.tempHome, '.config', 'Claude', 'claude-code-vm', '2.0.0', 'claude');
  writeBinary(vmBin, ELF_MAGIC);

  const resolved = resolveInChild(ctx);
  assert.equal(resolved, vmBin, 'a runnable Linux binary in claude-code-vm should win');
});

// The asar is told it runs on arm64 and downloads the CLI for that. Preferring
// it on x86_64 failed every session with "spawn ENOEXEC". The spoof is applied
// here too: process.arch must not be what decides.
test('an ELF for another CPU in claude-code-vm is skipped', (t) => {
  const ctx = stageStub(t);
  const vmBin = path.join(ctx.tempHome, '.config', 'Claude', 'claude-code-vm', '2.0.0', 'claude');
  const nativeBin = path.join(ctx.tempHome, 'native', 'claude');
  writeBinary(vmBin, FOREIGN_ELF);
  writeBinary(nativeBin, ELF_MAGIC);

  const spoof = "Object.defineProperty(process, 'arch', { value: 'arm64' });";
  const resolved = resolveInChild(ctx, { CLAUDE_CODE_PATH: nativeBin }, spoof);
  assert.equal(resolved, nativeBin);
});

// Installs that none of the fixed paths cover (nvm, volta, a custom prefix)
// only show up on PATH. The resolver used to hand back the bare name
// "claude" there; it now resolves it to an absolute path with `which`, so
// the trace log and the spawn see the binary that actually runs.
test('a claude found only on PATH is returned as an absolute path', (t) => {
  // Absolute candidates outside any home directory would win over PATH;
  // a host that has one cannot exercise this fallback.
  const fixedCandidates = [
    '/usr/local/bin/claude',
    '/usr/bin/claude',
    '/snap/bin/claude',
    '/home/linuxbrew/.linuxbrew/bin/claude',
  ];
  const present = fixedCandidates.find((p) => fs.existsSync(p));
  if (present) {
    t.skip(`host has ${present}, which the resolver prefers over PATH`);
    return;
  }

  const ctx = stageStub(t);
  const pathDir = path.join(ctx.tempHome, 'opt', 'node-v22', 'bin');
  const onPath = path.join(pathDir, 'claude');
  writeBinary(onPath, Buffer.from('#!/bin/sh\nexit 0\n'));

  // The resolver reads the home directory from the password database, so
  // point that at the temp home too; otherwise the real ~/.local/bin/claude
  // of whoever runs the suite would be found first.
  const resolved = resolveInChild(ctx, {
    PATH: pathDir + ':/usr/bin:/bin',
    CLAUDE_CODE_PATH: '',
  }, `global.__coworkPasswdHomedir = ${JSON.stringify(ctx.tempHome)};`);
  assert.equal(resolved, onPath);
});
