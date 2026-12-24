#!/usr/bin/env node
// Static audit: lists native / swift members that a Claude Desktop bundle
// calls but our stubs do not provide ("x is not a function" at runtime).
//
// Usage: node tests/tools/asar-stub-audit.cjs <extracted .vite/build dir>
// Exit codes: 0 nothing missing, 1 members missing, 2 usage error.

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const IDENT = '[A-Za-z_$][\\w$]*';
const LET_WINDOW = 1500;
const BODY_WINDOW = 400;
const NATIVE_REQUIRE = 'require("@ant/claude-native")';
const SWIFT_IMPORT = 'import("@ant/claude-swift")';
// Names that are never native members: promise/array/string/geometry members hit through reused variable names.
const GENERIC_NAMES = new Set([
  'length', 'width', 'height', 'x', 'y', 'message', 'startsWith', 't', 'then', 'catch', 'finally',
  'map', 'filter', 'push', 'forEach',
]);
const IGNORE_FILE = 'asar-stub-audit-ignore.json';
const EXIT_MISSING = 1;
const EXIT_USAGE = 2;

/**
 * Escapes a string for literal use inside a RegExp.
 *
 * @param {string} text Raw text, typically a minified identifier containing `$`.
 * @returns {string} Text safe to embed in a RegExp source.
 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Collects the `exports.<name>=<alias>` names for a set of local aliases.
 *
 * @param {string} source Bundle chunk source.
 * @param {Set<string>} aliases Local function names the exports must point at.
 * @returns {string[]} Exported names that resolve to one of the aliases.
 */
function findExportNames(source, aliases) {
  const names = [];
  const pattern = new RegExp(`exports\\.(${IDENT})=(${IDENT})(?![\\w$])`, 'g');
  for (const match of source.matchAll(pattern)) {
    if (aliases.has(match[2])) {
      names.push(match[1]);
    }
  }
  return names;
}

/**
 * Finds the local function names that return a loader's result, directly or
 * by calling another such function (fixpoint over the chunk).
 *
 * @param {string} source Bundle chunk source.
 * @param {Set<string>} seeds Functions already known to return the loaded module.
 * @returns {Set<string>} Seeds plus every function whose body calls one of them.
 */
function expandAliases(source, seeds) {
  const aliases = new Set(seeds);
  const declarations = [...source.matchAll(new RegExp(`function (${IDENT})\\([^)]*\\)\\{`, 'g'))];
  let grew = true;
  while (grew) {
    grew = false;
    const known = new RegExp(`(?<![\\w$.])(?:${[...aliases].map(escapeRegExp).join('|')})\\(`);
    for (const declaration of declarations) {
      const name = declaration[1];
      if (aliases.has(name)) {
        continue;
      }
      const start = declaration.index + declaration[0].length;
      const rest = source.slice(start, start + BODY_WINDOW);
      const nextFunction = rest.indexOf('function ');
      const body = nextFunction === -1 ? rest : rest.slice(0, nextFunction);
      if (known.test(body)) {
        aliases.add(name);
        grew = true;
      }
    }
  }
  return aliases;
}

/**
 * Finds the nearest `function NAME(` declared before a position.
 *
 * @param {string} source Bundle chunk source.
 * @param {number} position Offset inside the function body.
 * @returns {string} Function name, or '' when none precedes the position.
 */
function enclosingFunctionName(source, position) {
  const before = source.slice(0, position);
  const matches = [...before.matchAll(new RegExp(`function (${IDENT})\\(`, 'g'))];
  return matches.length === 0 ? '' : matches[matches.length - 1][1];
}

/**
 * Locates the native loader aliases and their export names in all chunks.
 *
 * @param {Map<string, string>} sources Chunk file name to source.
 * @returns {{local: Map<string, Set<string>>, exported: Set<string>}} Per-chunk
 *   local aliases (only chunks that contain the loader) and all export names.
 */
function findNativeLoaders(sources) {
  const local = new Map();
  const exported = new Set();
  for (const [file, source] of sources) {
    const loader = source.match(new RegExp(`function (${IDENT})\\(\\)\\{return ${escapeRegExp(NATIVE_REQUIRE)}\\}`));
    if (loader === null) {
      continue;
    }
    const aliases = expandAliases(source, new Set([loader[1]]));
    local.set(file, aliases);
    findExportNames(source, aliases).forEach((name) => exported.add(name));
  }
  return { local, exported };
}

/**
 * Locates the swift loader aliases and their export names in all chunks.
 *
 * @param {Map<string, string>} sources Chunk file name to source.
 * @returns {{local: Map<string, Set<string>>, exported: Set<string>}} Same shape as findNativeLoaders.
 */
function findSwiftLoaders(sources) {
  const local = new Map();
  const exported = new Set();
  for (const [file, source] of sources) {
    const position = source.indexOf(SWIFT_IMPORT);
    const name = position === -1 ? '' : enclosingFunctionName(source, position);
    if (name === '') {
      continue;
    }
    const aliases = new Set([name]);
    local.set(file, aliases);
    findExportNames(source, aliases).forEach((exportName) => exported.add(exportName));
  }
  return { local, exported };
}

/**
 * Builds the regex source matching a call to a loader alias.
 *
 * @param {string} file Chunk being scanned.
 * @param {{local: Map<string, Set<string>>, exported: Set<string>}} loaders Loader info.
 * @returns {string} Regex source (no groups) for the call callee, or '' if the chunk cannot call any loader.
 */
function calleePattern(file, loaders) {
  const alternatives = [];
  const anyOf = (names) => `(?:${[...names].map(escapeRegExp).join('|')})`;
  const own = loaders.local.get(file);
  if (own !== undefined) {
    alternatives.push(`(?<![\\w$.])${anyOf(own)}`);
  }
  if (loaders.exported.size > 0) {
    // The lookbehind keeps this linear on long word runs (embedded base64).
    alternatives.push(`(?<![\\w$])[\\w$]+\\.${anyOf(loaders.exported)}`);
  }
  return alternatives.length === 0 ? '' : `(?:${alternatives.join('|')})`;
}

/**
 * Collects `v.member(.sub)?` uses of a variable within the window following its binding.
 *
 * @param {string} source Chunk source.
 * @param {number} start Offset just after the binding expression.
 * @param {string} variable Name of the bound variable.
 * @returns {string[]} Dotted member paths used on the variable.
 */
function collectBoundUses(source, start, variable) {
  const window = source.slice(start, start + LET_WINDOW);
  const uses = new RegExp(`(?<![\\w$.])${escapeRegExp(variable)}(\\??\\.${IDENT}(?:\\??\\.${IDENT})?)`, 'g');
  const paths = [];
  for (const use of window.matchAll(uses)) {
    paths.push(...leadingMemberPath(use[1]));
  }
  return paths;
}

/**
 * Collects members of a bound variable that are called or function-tested (`typeof`) within the window.
 * Native members are functions, so plain property reads are result-object noise and are skipped.
 *
 * @param {string} source Chunk source.
 * @param {number} start Offset just after the binding expression.
 * @param {string} variable Name of the bound variable.
 * @returns {string[]} Member names used as `v.m(`, `v.m?.(`, `v?.m(`, `v?.m?.(`, `typeof v.m` or `typeof v?.m`.
 */
function collectBoundCalls(source, start, variable) {
  const window = source.slice(start, start + LET_WINDOW);
  const name = escapeRegExp(variable);
  const call = new RegExp(`(?<![\\w$.])${name}\\??\\.(${IDENT})(?:\\?\\.)?\\(`, 'g');
  const test = new RegExp(`typeof\\s+${name}\\??\\.(${IDENT})`, 'g');
  return [...window.matchAll(call), ...window.matchAll(test)].map((match) => match[1]);
}

/**
 * Collects native members used by a chunk.
 *
 * @param {string} file Chunk name.
 * @param {string} source Chunk source.
 * @param {{local: Map<string, Set<string>>, exported: Set<string>}} loaders Native loader info.
 * @returns {Set<string>} Member names called on the native module.
 */
function collectNativeMembers(file, source, loaders) {
  const callee = calleePattern(file, loaders);
  const members = new Set();
  if (callee === '') {
    return members;
  }
  for (const match of source.matchAll(new RegExp(`${callee}\\(\\)\\??\\.(${IDENT})`, 'g'))) {
    members.add(match[1]);
  }
  const bound = new RegExp(`(?:let|const|var) (${IDENT})=${callee}\\(\\)`, 'g');
  for (const match of source.matchAll(bound)) {
    collectBoundCalls(source, match.index + match[0].length, match[1]).forEach((name) => members.add(name));
  }
  return members;
}

/**
 * Collects `member` / `member.sub` pairs from text following a swift instance reference.
 *
 * @param {string} text Source starting directly after the instance expression.
 * @returns {string[]} Dotted names like `desktop.isAssistiveToolOn` or `nativeGroup`.
 */
function leadingMemberPath(text) {
  const match = text.match(new RegExp(`^\\??\\.(${IDENT})(?:\\??\\.(${IDENT}))?`));
  if (match === null) {
    return [];
  }
  return [match[2] === undefined ? match[1] : `${match[1]}.${match[2]}`];
}

/**
 * Collects swift members used by a chunk, from inline awaits and `let v=await` bindings.
 *
 * @param {string} file Chunk name.
 * @param {string} source Chunk source.
 * @param {{local: Map<string, Set<string>>, exported: Set<string>}} loaders Swift loader info.
 * @returns {Set<string>} Dotted member paths (`member` or `member.sub`).
 */
function collectSwiftMembers(file, source, loaders) {
  const callee = calleePattern(file, loaders);
  const paths = new Set();
  if (callee === '') {
    return paths;
  }
  const inline = new RegExp(`\\(await ${callee}\\("(?:now|afterLaunch)"\\)\\)`, 'g');
  for (const match of source.matchAll(inline)) {
    leadingMemberPath(source.slice(match.index + match[0].length)).forEach((p) => paths.add(p));
  }
  const bound = new RegExp(`(?:let|const|var) (${IDENT})=await ${callee}\\([^)]*\\)`, 'g');
  for (const match of source.matchAll(bound)) {
    collectBoundUses(source, match.index + match[0].length, match[1]).forEach((p) => paths.add(p));
  }
  return paths;
}

/**
 * Tells whether a swift member path is provided by the instance.
 *
 * @param {object} instance The swift stub singleton.
 * @param {string} dotted `member` or `member.sub`.
 * @returns {boolean} True when the member (and sub-member of object-valued members) exists.
 */
function swiftHas(instance, dotted) {
  const [member, sub] = dotted.split('.');
  if (!(member in instance)) {
    return false;
  }
  const value = instance[member];
  if (sub === undefined || value === null || typeof value !== 'object') {
    return true;
  }
  return sub in value;
}

/**
 * Audits bundle chunks against the stubs.
 *
 * @param {Map<string, string>} sources Chunk file name to its source text.
 * @param {object} nativeExports The claude-native stub's module object.
 * @param {object} swiftInstance The claude-swift stub's singleton instance.
 * @param {Set<string>} acceptedAbsent Members deliberately absent: bare (`keychain`,
 *   `desktop.isAssistiveToolOn`) or prefixed (`native.keychain`, `swift.desktop.x`).
 * @returns {{missing: string[]}} Sorted `native.<member>` / `swift.<member>[.<sub>]` entries that are
 *   called by the bundle, absent from the stubs and not accepted. Empty means no gaps.
 */
function auditBundle(sources, nativeExports, swiftInstance, acceptedAbsent) {
  const nativeLoaders = findNativeLoaders(sources);
  const swiftLoaders = findSwiftLoaders(sources);
  const missing = new Set();
  const isAccepted = (kind, name) => acceptedAbsent.has(name) || acceptedAbsent.has(`${kind}.${name}`)
    || GENERIC_NAMES.has(name.split('.')[0]);
  for (const [file, source] of sources) {
    for (const member of collectNativeMembers(file, source, nativeLoaders)) {
      if (!(member in nativeExports) && !isAccepted('native', member)) {
        missing.add(`native.${member}`);
      }
    }
    for (const path of collectSwiftMembers(file, source, swiftLoaders)) {
      const [member, sub] = path.split('.');
      const dotted = sub !== undefined && GENERIC_NAMES.has(sub) ? member : path;
      if (!swiftHas(swiftInstance, dotted) && !isAccepted('swift', dotted)) {
        missing.add(`swift.${dotted}`);
      }
    }
  }
  return { missing: [...missing].sort() };
}

/**
 * Reads an absent.json or the audit's ignore file; a missing file counts as no accepted gaps.
 *
 * @param {string} file Absolute path of the JSON file (`{ name: reason }`).
 * @returns {string[]} Member names (keys) listed in the file.
 */
function readAbsentKeys(file) {
  if (!fs.existsSync(file)) {
    return [];
  }
  return Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')));
}

/**
 * Loads both stubs in-process from a temp copy of the packed-app layout, with a fake `electron`.
 *
 * @param {string} repoRoot Repository root holding `stubs/`.
 * @returns {{nativeExports: object, swiftInstance: object}} The loaded stub objects.
 */
function loadStubs(repoRoot) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-audit-'));
  const originalLoad = Module._load;
  try {
    fs.cpSync(path.join(repoRoot, 'stubs', 'cowork'), path.join(tempRoot, 'cowork'), { recursive: true });
    fs.cpSync(path.join(repoRoot, 'stubs', '@ant'), path.join(tempRoot, 'stubs', '@ant'), { recursive: true });
    Module._load = function (request, ...rest) {
      if (request === 'electron') {
        return {
          app: { getPath: () => os.tmpdir(), on() {}, getVersion: () => '0' },
          ipcMain: { handle() {}, on() {}, removeHandler() {} },
          BrowserWindow: { getAllWindows: () => [] },
          Notification: function () {},
          shell: {},
        };
      }
      return originalLoad.call(this, request, ...rest);
    };
    const nativeExports = require(path.join(tempRoot, 'stubs', '@ant', 'claude-native', 'index.js'));
    const swiftModule = require(path.join(tempRoot, 'stubs', '@ant', 'claude-swift', 'js', 'index.js'));
    return { nativeExports, swiftInstance: swiftModule.default || swiftModule };
  } finally {
    Module._load = originalLoad;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

/**
 * CLI entry point.
 *
 * @param {string[]} argv Arguments after the script name.
 * @returns {number} Process exit code.
 */
function main(argv) {
  const dir = argv[0];
  if (dir === undefined || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    process.stderr.write('Usage: asar-stub-audit.cjs <extracted .vite/build dir>\n');
    return EXIT_USAGE;
  }
  const repoRoot = path.join(__dirname, '..', '..');
  const sources = new Map();
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.js'))) {
    sources.set(file, fs.readFileSync(path.join(dir, file), 'utf8'));
  }
  const accepted = new Set();
  readAbsentKeys(path.join(repoRoot, 'stubs', '@ant', 'claude-native', 'absent.json'))
    .forEach((key) => accepted.add(`native.${key}`));
  readAbsentKeys(path.join(repoRoot, 'stubs', '@ant', 'claude-swift', 'js', 'absent.json'))
    .forEach((key) => accepted.add(`swift.${key}`));
  // Hits that are not add-on members at all; keys already carry their native./swift. prefix.
  readAbsentKeys(path.join(__dirname, IGNORE_FILE)).forEach((key) => accepted.add(key));
  // The stubs log to stdout while loading; keep stdout for the report only.
  const originalConsole = { log: console.log, info: console.info, debug: console.debug };
  // Stub timers keep logging after main() returns, so console stays silenced until the process exits.
  process.once('exit', () => Object.assign(console, originalConsole));
  try {
    console.log = () => {};
    console.info = () => {};
    console.debug = () => {};
    const { nativeExports, swiftInstance } = loadStubs(repoRoot);
    const { missing } = auditBundle(sources, nativeExports, swiftInstance, accepted);
    missing.forEach((line) => process.stdout.write(`${line}\n`));
    return missing.length === 0 ? 0 : EXIT_MISSING;
  } catch (error) {
    Object.assign(console, originalConsole);
    throw error;
  }
}

module.exports = { auditBundle };

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
