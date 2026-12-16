// The audit lists native members a Claude Desktop bundle calls that our
// stubs lack. These tests use small synthetic bundles, never the real one.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const auditScript = path.join(__dirname, '..', '..', 'tools', 'asar-stub-audit.cjs');
const { auditBundle } = require(auditScript);

const NATIVE_MAIN = 'function mwe(){return require("@ant/claude-native")}'
  + 'function Zo(){return mwe()}Zo()?.foo();Zo()?.bar();exports.cwn=Zo;';
// Qo is reused for an unrelated purpose here, so it must not be matched.
const NATIVE_OTHER = 't.cwn()?.baz();Qo().safeParse(x)';
const SWIFT_MAIN = 'async function rT(e){return(await import("@ant/claude-swift")).default}exports.T7=rT;';
const SWIFT_OTHER = '(await t.T7("now")).desktop.isAssistiveToolOn';

function nativeSources() {
  return new Map([['main.js', NATIVE_MAIN], ['other.js', NATIVE_OTHER]]);
}

test('native members are found through loader aliases and exports, never by local name', () => {
  const result = auditBundle(nativeSources(), { foo() {} }, {}, new Set());
  assert.deepEqual(result.missing, ['native.bar', 'native.baz']);
});

test('accepted absent native members are not reported', () => {
  const result = auditBundle(nativeSources(), { foo() {} }, {}, new Set(['bar', 'baz']));
  assert.deepEqual(result.missing, []);
});

test('swift sub-members are reported when the object exists without them', () => {
  const sources = new Map([['main.js', SWIFT_MAIN], ['other.js', SWIFT_OTHER]]);
  const result = auditBundle(sources, {}, { desktop: {} }, new Set());
  assert.deepEqual(result.missing, ['swift.desktop.isAssistiveToolOn']);
});

test('swift members bound with let are matched within the window', () => {
  const sources = new Map([
    ['main.js', SWIFT_MAIN],
    ['other.js', 'let v=await t.T7("now");v.vm.start();v.gone()'],
  ]);
  const result = auditBundle(sources, {}, { vm: { start() {} } }, new Set());
  assert.deepEqual(result.missing, ['swift.gone']);
});

test('accepted absent swift members accept dotted keys', () => {
  const sources = new Map([['main.js', SWIFT_MAIN], ['other.js', SWIFT_OTHER]]);
  const result = auditBundle(sources, {}, { desktop: {} }, new Set(['desktop.isAssistiveToolOn']));
  assert.deepEqual(result.missing, []);
});

test('native members used through a local binding of the loader are matched', () => {
  const sources = new Map([
    ['main.js', 'function mwe(){return require("@ant/claude-native")}function Zo(){return mwe()}'
      + 'function Qo(){let e=Zo();return e}exports.cwn=Zo;let r=Qo();try{await r.fooBeneath(e)}catch{}'],
    ['other.js', 'let n=t.cwn();n.barBeneath(1);n.have(2)'],
  ]);
  const result = auditBundle(sources, { have() {} }, {}, new Set());
  assert.deepEqual(result.missing, ['native.barBeneath', 'native.fooBeneath']);
});

test('generic leaves are ignored only under an existing parent', () => {
  const sources = new Map([
    ['main.js', SWIFT_MAIN],
    ['other.js', 'let v=await t.T7("now");v.vm.x;v.missingList.map(f)'],
  ]);
  const result = auditBundle(sources, {}, { vm: {} }, new Set());
  assert.deepEqual(result.missing, ['swift.missingList']);
});

test('native binding hits require call or typeof syntax', () => {
  const sources = new Map([
    ['main.js', 'function mwe(){return require("@ant/claude-native")}function Zo(){return mwe()}'
      + 'function Qo(){let e=Zo();return e}let r=Qo();r.realFn();let x=r.pid;typeof r?.probe;r?.opt?.(1)'],
  ]);
  const result = auditBundle(sources, {}, {}, new Set());
  assert.deepEqual(result.missing, ['native.opt', 'native.probe', 'native.realFn']);
});

test('generic names are never reported while real missing members still are', () => {
  const sources = new Map([
    ['main.js', NATIVE_MAIN.replace('Zo()?.bar();', 'Zo()?.then();Zo()?.realGap();')],
    ['other.js', 'let v=await t.T7("now");v.length;v.vm.x;v.gone.forEach(f);v.gone()'],
    ['swift.js', SWIFT_MAIN],
  ]);
  const result = auditBundle(sources, { foo() {} }, { vm: {} }, new Set());
  assert.deepEqual(result.missing, ['native.realGap', 'swift.gone']);
});

function runCli(args) {
  return spawnSync(process.execPath, [auditScript, ...args], { encoding: 'utf8', timeout: 30000 });
}

test('CLI exits 2 with a message for a missing directory', () => {
  const result = runCli([path.join(os.tmpdir(), 'cowork-audit-does-not-exist')]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Usage/);
});

test('CLI audits the real stubs and exits 1 listing a missing member', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'main.js'), NATIVE_MAIN.replace('Zo()?.bar();', 'Zo()?.noSuchMemberXyz();'));
  const result = runCli([dir]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^native\.noSuchMemberXyz$/m);
});

test('CLI skips the known false positives listed in the ignore file', (t) => {
  // The ignore file names hits that are not native members at all (array and
  // string methods, Electron window methods, result-object fields). A real
  // gap next to them must still be reported.
  const ignoreFile = path.join(__dirname, '..', '..', 'tools', 'asar-stub-audit-ignore.json');
  const ignored = JSON.parse(fs.readFileSync(ignoreFile, 'utf8'));
  const nativeNames = Object.keys(ignored)
    .filter((key) => key.startsWith('native.'))
    .map((key) => key.slice('native.'.length));
  assert.equal(nativeNames.length > 0, true);
  for (const [key, reason] of Object.entries(ignored)) {
    assert.match(key, /^(native|swift)\./, `${key} needs a native. or swift. prefix`);
    assert.equal(typeof reason === 'string' && reason.length > 0, true, `${key} needs a reason`);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = nativeNames.map((name) => `Zo()?.${name}();`).join('');
  fs.writeFileSync(path.join(dir, 'main.js'), NATIVE_MAIN.replace('Zo()?.foo();Zo()?.bar();', `${calls}Zo()?.noSuchMemberXyz();`));
  const result = runCli([dir]);
  assert.equal(result.status, 1);
  assert.deepEqual(result.stdout.trim().split('\n'), ['native.noSuchMemberXyz']);
});
