'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createUserMcpAllowlist } = require('./user_mcp_allowlist');

function existsExecutable(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch (_) {
    return false;
  }
}

// Syntactic validation only: absolute, no NUL, no empty/./.. segments. Returns
// the path unchanged, or null. Split out of realpathSafe so a caller can ask
// "is this path well-formed?" without following symlinks -- classification
// sometimes needs the path as written, not where it lands (see resolve()).
function lexicalSafe(p) {
  if (typeof p !== 'string' || p.length === 0) return null;
  if (p.charCodeAt(0) !== 47) return null;
  if (p.indexOf('\0') >= 0) return null;
  var segs = p.split('/');
  for (var i = 1; i < segs.length; i++) {
    if (segs[i] === '' || segs[i] === '.' || segs[i] === '..') return null;
  }
  return p;
}

function realpathSafe(p) {
  if (lexicalSafe(p) === null) return null;
  try {
    return fs.realpathSync(p);
  } catch (_) {
    return null;
  }
}

// True when the file and every directory above it belong to root and nobody
// else can write to them.
function onlyRootCanReplace(file) {
  try {
    for (let p = file; ; p = path.dirname(p)) {
      const st = fs.lstatSync(p);
      if (st.uid !== 0 || (st.mode & 0o022) !== 0) return false;
      if (p === path.dirname(p)) return true;
    }
  } catch (_) {
    return false;
  }
}

// Where the Claude Code CLI gets installed, in the order we prefer. Shared with
// claude-swift's resolver, so a spawn through the disclaimer wrap and a Cowork
// session look in the same places.
function claudeSearchPaths(home) {
  return [
    path.join(home, '.local/bin/claude'),
    path.join(home, '.npm-global/bin/claude'),
    '/usr/local/bin/claude',
    '/usr/bin/claude',
    '/snap/bin/claude',
    // Linuxbrew
    '/home/linuxbrew/.linuxbrew/bin/claude',
    path.join(home, '.linuxbrew/bin/claude'),
    // Version managers (mise, asdf)
    path.join(home, '.local/share/mise/shims/claude'),
    path.join(home, '.asdf/shims/claude'),
  ];
}

// Every executable file called `name` on PATH, in the order execvp would try
// them. Relative and empty PATH entries are skipped: they mean "the current
// directory", which for a worker is whatever folder is being indexed.
function* findOnPath(name, pathEnv) {
  if (typeof pathEnv !== 'string') return;
  for (const dir of pathEnv.split(':')) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (!fs.statSync(candidate).isFile()) continue;
    } catch (_) { continue; }
    yield candidate;
  }
}

function createExecCapabilityRegistry({
  homedir = os.userInfo().homedir,
  resolveClaudeBinaryPath = null,
  env = process.env,
  userMcpAllowlist = null,
} = {}) {
  var home;
  try { home = fs.realpathSync(homedir); } catch (e) {
    console.warn('[exec-capability] homedir realpath failed, using raw path: ' + (e && e.message));
    home = homedir;
  }

  var SYSTEM_PATHS = Object.freeze({
    git:          Object.freeze(['/usr/bin/git', '/usr/local/bin/git']),
    bash:         Object.freeze(['/usr/bin/bash', '/bin/bash']),
    'xdg-open':   Object.freeze(['/usr/bin/xdg-open']),
    'xdg-mime':   Object.freeze(['/usr/bin/xdg-mime', '/usr/local/bin/xdg-mime']),
    which:        Object.freeze(['/usr/bin/which']),
    curl:         Object.freeze(['/usr/bin/curl', '/usr/local/bin/curl']),
    'notify-send':Object.freeze(['/usr/bin/notify-send']),
    gdbus:        Object.freeze(['/usr/bin/gdbus']),
  });

  var systemPathIndex = new Map();
  for (var name in SYSTEM_PATHS) {
    var paths = SYSTEM_PATHS[name];
    for (var pi = 0; pi < paths.length; pi++) {
      systemPathIndex.set(paths[pi], 'system-' + name);
    }
  }
  // resolve() looks binaries up by realpath, so also index where each declared
  // path leads (openSUSE: /usr/bin/git -> /usr/libexec/git/git). Declared paths
  // keep precedence; a target only maps to the tool whose path points at it.
  // Only a target that nobody but root can replace counts: the declared name
  // vouches for it, and nothing else will have looked at it.
  for (var tool in SYSTEM_PATHS) {
    var declaredPaths = SYSTEM_PATHS[tool];
    for (var di = 0; di < declaredPaths.length; di++) {
      var target = realpathSafe(declaredPaths[di]);
      if (target && !systemPathIndex.has(target) && onlyRootCanReplace(target)) {
        systemPathIndex.set(target, 'system-' + tool);
      }
    }
  }

  var USER_MCP_PREFIXES = Object.freeze([
    home + '/.local/bin/',
    home + '/.npm-global/bin/',
    home + '/.cargo/bin/',
    home + '/go/bin/',
    home + '/.bun/bin/',
    home + '/.deno/bin/',
    home + '/.local/share/mise/shims/',
    home + '/.asdf/shims/',
    home + '/.volta/bin/',
    home + '/bin/',
  ]);

  var SYSTEM_CMD_PREFIXES = Object.freeze([
    '/usr/bin/',
    '/usr/local/bin/',
    '/usr/lib/',
    '/snap/bin/',
  ]);

  var _claudeBinaryCache = undefined;

  function resolveClaudeCli() {
    if (_claudeBinaryCache !== undefined) return _claudeBinaryCache;
    if (typeof resolveClaudeBinaryPath === 'function') {
      var result = resolveClaudeBinaryPath();
      if (result) { _claudeBinaryCache = result; return result; }
    }
    // Our own PATH last (nvm, volta, custom prefixes), as claude-swift and the
    // doctor do. Never the PATH a spawn asks for.
    _claudeBinaryCache = claudeSearchPaths(home).find(existsExecutable) ||
      findOnPath('claude', env.PATH).next().value || null;
    return _claudeBinaryCache;
  }

  // USER_MCP_PREFIXES no longer admits anything. It survives only to recognise
  // "this looks like a user-installed binary" so a refusal can say something
  // more useful than BLOCKED.
  function looksUserInstalled(p) {
    if (!p) return false;
    for (var i = 0; i < USER_MCP_PREFIXES.length; i++) {
      if (p.startsWith(USER_MCP_PREFIXES[i])) return true;
    }
    return p.startsWith(home + '/');
  }

  var _allowlist = userMcpAllowlist;
  function allowlist() {
    if (_allowlist === null) {
      _allowlist = createUserMcpAllowlist({ homedir: home, env: env });
    }
    return _allowlist;
  }

  function resolve(binaryPath, args) {
    if (typeof binaryPath !== 'string' || binaryPath.length === 0) return null;

    var lexical = lexicalSafe(binaryPath);
    var real = realpathSafe(binaryPath);

    var claudePath = resolveClaudeCli();
    if (claudePath && (binaryPath === claudePath || real === claudePath)) {
      return { capabilityId: 'claude-cli', cmd: claudePath, args: args || [] };
    }

    if (real) {
      var sysId = systemPathIndex.get(real);
      if (sysId) {
        return { capabilityId: sysId, cmd: real, args: args || [] };
      }
    }

    if (!real) {
      console.warn('[exec-capability] BLOCKED (unresolvable): ' + binaryPath);
      return null;
    }

    for (var si = 0; si < SYSTEM_CMD_PREFIXES.length; si++) {
      if (real.startsWith(SYSTEM_CMD_PREFIXES[si])) {
        return { capabilityId: 'system-cmd', cmd: real, args: args || [] };
      }
    }

    // user-mcp: a binary the USER DECLARED as an MCP server, matched exactly.
    //
    // This used to admit anything under ~/.local/bin and a handful of sibling
    // directories. That is an allowlist of locations, which is unbounded in what
    // it permits -- the user can put anything there, and package managers
    // symlink out of it into directories the list never named, which is how a
    // legitimately configured server came to read as unresolvable in #164.
    // Neither widening the prefixes nor accepting the pre-symlink path fixes the
    // shape; both just move where the boundary is vague.
    //
    // The authority is the user's own declaration. Matching on it is strictly
    // tighter than the location rule in both directions: a server declared at
    // /opt/vendor/mcp is admitted though no prefix covers it, and a stray
    // executable dropped in ~/.local/bin is refused though the prefix does.
    //
    // Either spelling matches, since a declaration may name the shim while the
    // spawn names the target or vice versa -- both name the same file.
    if (allowlist().has(lexical) || allowlist().has(real)) {
      // Spawn the path as requested rather than its realpath: argv[0] and any
      // wrapper semantics belong to the shim, and the realpath is a path the
      // user never named. Executability is identical either way -- access(X_OK)
      // follows symlinks -- so this is about intent, not about the exec bit.
      return { capabilityId: 'user-mcp', cmd: lexical || real, args: args || [] };
    }

    // A server declared by bare name ("npx") was looked up on this process's
    // PATH; the asar looks on the login shell's PATH first and can land on
    // another copy (nvm's). That copy is not the one we resolved the
    // declaration to, so it is not admitted. Run the one that is, never the
    // caller's path, as resolveDisclaimerCommand does for the Claude CLI.
    var declared = allowlist().declaredBinary(path.basename(binaryPath));
    if (declared) {
      console.warn('[exec-capability] ' + binaryPath + ' is not the declared copy; using ' + declared);
      return { capabilityId: 'user-mcp', cmd: declared, args: args || [] };
    }

    if (looksUserInstalled(lexical) || looksUserInstalled(real)) {
      console.warn(
        '[exec-capability] BLOCKED (not a declared MCP server): ' + binaryPath +
        ' -- add it to "mcpServers" in claude_desktop_config.json or .claude.json to allow it.'
      );
      return null;
    }

    console.warn('[exec-capability] BLOCKED: ' + binaryPath);
    return null;
  }

  var CAPABILITY_LABELS = Object.freeze({
    bash: 'Bash shell', git: 'Git',
    'xdg-open': 'XDG open', 'xdg-mime': 'XDG MIME query',
    which: 'which', curl: 'curl',
    'notify-send': 'notify-send', gdbus: 'D-Bus client',
  });

  function resolveCapability(id) {
    if (id === 'claude-cli') {
      var p = resolveClaudeCli();
      return p ? { exec: p, label: 'Claude Code CLI' } : null;
    }
    var name = typeof id === 'string' && id.startsWith('system-') ? id.slice(7) : null;
    if (name && SYSTEM_PATHS[name]) {
      var paths = SYSTEM_PATHS[name];
      for (var i = 0; i < paths.length; i++) {
        if (existsExecutable(paths[i])) return { exec: paths[i], label: CAPABILITY_LABELS[name] || name };
      }
    }
    return null;
  }

  // In the asar the disclaimer wrapper is one function -- `platform!=="darwin"
  // ? cmd : {cmd:disclaimer, args:[cmd,...]}` -- and on macOS it disclaims TCC
  // responsibility and execs. We only meet it because we spoof darwin.
  //
  // It is tempting to read that as pure macOS baggage and patch the bundle to
  // its non-darwin branch, deleting the wrap/unwrap round-trip. Don't. On Linux
  // we have repurposed the wrap into the seam we rely on: it is the only
  // chokepoint where we see the bundle's own spawn decisions (12 call sites --
  // the preview server, uv, python, node, gh, ssh, and the Claude CLI), and
  // this unwrap substitutes OUR resolved Claude binary for whatever path the
  // asar picked. Take the identity branch and the SDK gets
  // `pathToClaudeCodeExecutable` = the asar's own claude-code-vm/.app path,
  // unsubstituted -- which is #132 again, silently, at session spawn.
  //
  // So the unwrap stays, and what it must never grow is a policy of its own: it
  // TRANSLATES macOS-shaped paths and DELEGATES admission to resolve(), the one
  // admission rule, shared with the process-spawn path in session_orchestrator.
  // A carve-out here is what blocked the Claude CLI in #132 and every
  // user-installed MCP server in #164 -- the wrapper's caller set is "whatever
  // the bundle routes through it", which grows between builds, so no allowlist
  // maintained at this callsite can stay ahead of it. The test asserting this
  // agrees with resolve() for every class is what keeps that true.
  function isWrapperFlag(a) {
    return typeof a === 'string' && /^--?[A-Za-z][A-Za-z0-9_-]*(=[^\0]*)?$/.test(a);
  }

  //
  // `pathEnv` is the PATH the spawn would run with. A bare command name (`rg`,
  // `git`) is looked up on it first, because resolve() judges files, not names.
  function resolveDisclaimerCommand(args, { pathEnv } = {}) {
    if (!Array.isArray(args) || args.length === 0) return null;
    // Three argv shapes seen from the bundle:
    //   <cmd> [args...]                       (older builds)
    //   -- <cmd> [args...]                    (asar >= ~1.40609.0)
    //   --pgroup [--flag...] -- <cmd> [args...]  (2.7032.0, #195)
    // Reading args[0] blindly makes cmd "--" or "--pgroup", realpath fails,
    // and the caller falls through to the exit-127 disclaimer stub: #132's
    // failure mode, once per new shape.
    //
    // A leading run is taken as wrapper flags only when EVERY element before
    // the first `--` is flag-shaped. The old shape starts with a path, so a
    // `--` among the command's own arguments is never mistaken for ours; and
    // a flag followed by a separate value (`--cwd /x --`) does not match, so
    // an unknown shape stays unparsed and fails closed below rather than being
    // guessed at. The flags themselves are dropped: the command is spawned
    // directly, in this process's group, as the shell wrapper always did.
    // Parsing only -- admission stays delegated to resolveClaudeCli()/resolve().
    var argv = args;
    var sep = args.indexOf('--');
    if (sep !== -1 && args.slice(0, sep).every(isWrapperFlag)) {
      argv = args.slice(sep + 1);
    }
    if (argv.length === 0) return null;
    var cmd = argv[0];
    var rest = argv.slice(1);
    // The asar invokes the Claude CLI through the disclaimer wrapper using
    // whatever path it chose -- a macOS-style claude.app/.../Claude path, or
    // the SDK path it installed (claude-code-vm/<ver>/claude), or a native
    // ~/.local/bin/claude. The OCap rewrite (f41417e) only matched the .app
    // path and rejected everything else as user-mcp, so any other Claude path
    // fell through and the disclaimer stub (exit 127) ran instead -- see #132.
    // Recognise the Claude CLI by basename and map it to OUR resolved binary
    // (never the caller's path), so this adds no privilege the caller lacks.
    // Case-insensitive on both arms. The shipped bundle path is `Claude.app`
    // with a capital C and an executable named `Claude`, which matched neither
    // a lowercase-only `claude\.app` regex nor `basename === 'claude'` -- so the
    // real macOS-shaped path fell through to the exit-127 stub, #132's exact
    // failure. The test that nominally covered this was guarded on
    // existsSync('/usr/local/bin/claude') and silently asserted nothing wherever
    // that file was absent.
    if (typeof cmd === 'string' &&
        (/claude\.app\/Contents\/MacOS\/claude$/i.test(cmd) ||
         path.basename(cmd).toLowerCase() === 'claude')) {
      var claudePath = resolveClaudeCli();
      return claudePath ? { cmd: claudePath, argv0: claudePath, rest: rest } : null;
    }
    // A user's own copy that the registry refuses must not hide the system copy
    // behind it, so take the first one that is admitted.
    var bare = typeof cmd === 'string' && cmd !== '' && cmd.indexOf('/') === -1;
    for (var asked of bare ? findOnPath(cmd, pathEnv) : [cmd]) {
      var resolved = resolve(asked, rest);
      if (!resolved) continue;
      // resolve() answers with the file behind a link. Launchers such as snap,
      // mise and busybox pick the tool by the name they were started under, so
      // that name goes along as argv[0]; what is executed stays the file that
      // was admitted.
      var renamed = path.basename(resolved.cmd) !== path.basename(asked);
      return { cmd: resolved.cmd, argv0: renamed ? asked : resolved.cmd, rest: rest };
    }
    if (bare) console.warn('[exec-capability] BLOCKED (no admitted copy on PATH): ' + cmd);
    return null;
  }

  function invalidateClaudeCache() {
    _claudeBinaryCache = undefined;
  }

  return Object.freeze({
    resolve: resolve,
    resolveCapability: resolveCapability,
    resolveDisclaimerCommand: resolveDisclaimerCommand,
    invalidateClaudeCache: invalidateClaudeCache,
    // Diagnostics: "why is my MCP server blocked?" is answered by comparing the
    // refused path against what the config actually declares.
    listDeclaredMcpCommands: function () { return allowlist().snapshot(); },
    SYSTEM_PATHS: SYSTEM_PATHS,
    USER_MCP_PREFIXES: USER_MCP_PREFIXES,
    SYSTEM_CMD_PREFIXES: SYSTEM_CMD_PREFIXES,
  });
}

module.exports = Object.freeze({
  claudeSearchPaths: claudeSearchPaths,
  createExecCapabilityRegistry: createExecCapabilityRegistry,
  lexicalSafe: lexicalSafe,
  realpathSafe: realpathSafe,
  existsExecutable: existsExecutable,
});
