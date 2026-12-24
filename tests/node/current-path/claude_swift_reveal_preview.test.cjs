// desktop.revealFile() used to call nautilus --select and otherwise fall back
// to xdg-open on the folder, which never selects the file on KDE, Xfce or
// Cinnamon. It now asks the freedesktop FileManager1 D-Bus service, which
// Dolphin, Nautilus, Thunar and Nemo all implement.
//
// The tests record every execFile call instead of running a desktop tool,
// and make chosen tools "fail" to walk the fallback chain.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const repoRoot = path.join(__dirname, '..', '..', '..');

function createPackedStub(t) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-reveal-'));
  t.after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
  const stubDir = path.join(tempRoot, 'stubs', '@ant', 'claude-swift', 'js');
  fs.mkdirSync(stubDir, { recursive: true });
  fs.cpSync(path.join(repoRoot, 'stubs', 'cowork'), path.join(tempRoot, 'cowork'), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'stubs', '@ant', 'claude-swift', 'js', 'index.js'), path.join(stubDir, 'index.js'));
  return { tempRoot, modulePath: path.join(stubDir, 'index.js') };
}

// Runs `call` against the stub with execFile replaced by a recorder. Every
// command listed in `failing` reports an error to its callback, as a missing
// or refusing tool would. Prints the recorded calls as JSON.
function runWithRecordedExecFile(tempRoot, modulePath, failing, call, stderr = '') {
  const script = `
    const childProcess = require('child_process');
    const calls = [];
    const failing = new Set(${JSON.stringify(failing)});
    childProcess.execFile = (command, args, callback) => {
      calls.push({ command, args });
      setImmediate(() => callback(
        failing.has(command) ? new Error(command + ' failed') : null, '', ${JSON.stringify(stderr)}));
    };
    const addon = require(${JSON.stringify(modulePath)});
    Promise.resolve(${call}).then((result) => {
      setTimeout(() => {
        console.log(JSON.stringify({ result, calls }));
        process.exit(0);
      }, 50);
    });
  `;
  const child = spawnSync(process.execPath, ['-e', script], {
    cwd: tempRoot,
    env: { ...process.env, HOME: tempRoot },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout.trim().split('\n').pop());
}

test('revealFile selects the file through the FileManager1 D-Bus service', (t) => {
  const { tempRoot, modulePath } = createPackedStub(t);
  // A space in the name checks that the path is sent as an encoded file URL,
  // which is what FileManager1.ShowItems expects.
  const target = path.join(tempRoot, 'Project Notes', 'draft one.md');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'x');

  const { result, calls } = runWithRecordedExecFile(
    tempRoot, modulePath, [], `addon.desktop.revealFile(${JSON.stringify(target)})`);

  assert.equal(result, true);
  assert.equal(calls.length, 1, 'no fallback when the file manager answered');
  assert.equal(calls[0].command, 'dbus-send');
  assert.ok(calls[0].args.includes('org.freedesktop.FileManager1.ShowItems'));
  const realTarget = fs.realpathSync(target);
  assert.ok(
    calls[0].args.includes('array:string:' + require('url').pathToFileURL(realTarget).href),
    'the item must be the encoded file:// URL of the target');
  assert.ok(calls[0].args.some((arg) => arg.includes('%20')), 'spaces must be percent-encoded');
});

test('revealFile opens the containing folder when no FileManager1 service answers', (t) => {
  const { tempRoot, modulePath } = createPackedStub(t);
  const target = path.join(tempRoot, 'notes.md');
  fs.writeFileSync(target, 'x');

  const { calls } = runWithRecordedExecFile(
    tempRoot, modulePath, ['dbus-send'], `addon.desktop.revealFile(${JSON.stringify(target)})`);

  assert.deepEqual(calls.map((c) => c.command), ['dbus-send', 'xdg-open']);
  // dbus-send only reports a missing service when it waits for the reply.
  assert.ok(calls[0].args.includes('--print-reply'));
  assert.deepEqual(calls[1].args, [fs.realpathSync(tempRoot)]);
});

test('revealFile leaves a slow file manager to finish on its own', (t) => {
  const { tempRoot, modulePath } = createPackedStub(t);
  const target = path.join(tempRoot, 'notes.md');
  fs.writeFileSync(target, 'x');

  const { calls } = runWithRecordedExecFile(
    tempRoot, modulePath, ['dbus-send'], `addon.desktop.revealFile(${JSON.stringify(target)})`,
    'Error org.freedesktop.DBus.Error.NoReply: Did not receive a reply.\n');

  assert.deepEqual(calls.map((c) => c.command), ['dbus-send'], 'xdg-open would open a second window');
});

test('revealFile keeps a path with commas a single ShowItems item', (t) => {
  const { tempRoot, modulePath } = createPackedStub(t);
  // dbus-send splits array:string: values at commas. Unencoded, this name
  // would turn into two items, the second one a path chosen by whoever named
  // the file (session files come from the agent and count as untrusted).
  const target = path.join(tempRoot, 'a,file:,etc,passwd.md');
  fs.writeFileSync(target, 'x');

  const { calls } = runWithRecordedExecFile(
    tempRoot, modulePath, [], `addon.desktop.revealFile(${JSON.stringify(target)})`);

  const item = calls[0].args.find((arg) => arg.startsWith('array:string:'));
  assert.ok(item, 'ShowItems needs an array:string: argument');
  assert.ok(!item.slice('array:string:'.length).includes(','), 'no raw comma may reach dbus-send');
  assert.ok(item.endsWith('/a%2Cfile:%2Cetc%2Cpasswd.md'), item);
});

test('previewFile only uses viewers, never a launcher that runs files', (t) => {
  const { tempRoot, modulePath } = createPackedStub(t);
  const target = path.join(tempRoot, 'notes.md');
  fs.writeFileSync(target, 'x');
  const realTarget = fs.realpathSync(target);

  const gnome = runWithRecordedExecFile(
    tempRoot, modulePath, [], `addon.desktop.previewFile(${JSON.stringify(target)})`);
  assert.deepEqual(gnome.calls.map((c) => c.command), ['gnome-sushi']);

  // Without gnome-sushi, xdg-open is the only fallback. `kioclient exec`
  // was considered for KDE and rejected: it runs .desktop and executable
  // files instead of showing them, and previewed files may come from a session.
  const other = runWithRecordedExecFile(
    tempRoot, modulePath, ['gnome-sushi'], `addon.desktop.previewFile(${JSON.stringify(target)})`);
  assert.deepEqual(other.calls.map((c) => c.command), ['gnome-sushi', 'xdg-open']);
  assert.deepEqual(other.calls[1].args, [realTarget]);
});
