#!/bin/bash
#
# Regression tests for the Cowork patch machinery.
#
# Claude Desktop's main bundle is minified, and two things change every build:
#   1. the minifier reassigns short identifiers (the IPC sender arg was `i` in
#      older builds and is `n` now; validators can even contain `$`);
#   2. newer builds split the Vite main entry so index.js becomes a thin shim
#      that require()s the real code from an index.chunk-<hash>.js file.
#
# These tests pin both behaviours so a future build reshuffle can't silently
# turn the patches into no-ops:
#   - enable-cowork.py patches a chunk whose identifiers differ from anything
#     hardcoded (platform gate, IPC origin guards, host-platform, return gate);
#   - the index.js -> index.chunk discovery used by install.sh / launch.sh finds
#     the chunk from the shim, and is a clean no-op on single-entry builds;
#   - patch-index.sh's seds apply across a chunk with rotated identifiers, and
#     both consumers (launch.sh, PKGBUILD) still source that one shared list
#     rather than growing private copies that drift apart (#170).
#
# No network or Docker needed. Requires python3 and node.
#
#   ./tests/test-cowork-patch.sh

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BOLD='\033[1m'; NC='\033[0m'
PASS=0; FAIL=0; SKIP=0
pass() { echo -e "  ${GREEN}PASS${NC} $*"; PASS=$((PASS + 1)); }
fail() { echo -e "  ${RED}FAIL${NC} $*"; FAIL=$((FAIL + 1)); }
skip() { echo -e "  ${YELLOW}SKIP${NC} $*"; SKIP=$((SKIP + 1)); }
section() { echo -e "\n${BOLD}=== $* ===${NC}"; }

HAVE_NODE=0
command -v node >/dev/null 2>&1 && HAVE_NODE=1

# assert_grep <file> <ERE pattern> <label>   — pattern MUST be present
assert_grep() { if grep -qE "$2" "$1"; then pass "$3"; else fail "$3"; fi; }
# refute_grep <file> <ERE pattern> <label>   — pattern must be ABSENT
refute_grep() { if grep -qE "$2" "$1"; then fail "$3"; else pass "$3"; fi; }
# assert_parses <file> <label>
assert_parses() {
  if [[ "$HAVE_NODE" -eq 0 ]]; then skip "$2 (node not installed)"; return; fi
  if node --check "$1" 2>/dev/null; then pass "$2"; else fail "$2 (node --check failed)"; fi
}

# The exact discovery used by install.sh apply_patches and launch.sh: glob the
# build dir, don't follow the shim's require()s. Chunks require() each other
# transitively, so the shim names only a subset (131 of 333 on 1.26832.0), and
# a second index2.chunk-* series now carries the platform gate. Takes the build
# directory, not the shim, so it mirrors the shipped mechanism.
discover_chunks() { find "$1" -maxdepth 1 -name 'index*.chunk-*.js' -type f -printf '%f\n' 2>/dev/null | sort; }

# Write a chunk exercising every patch site, using identifiers that are NOT the
# values any older hardcoded pattern used (function qZ9/var r; validator $m/arg
# n; objects Zq/Yw/Xp/mB/kk/jn; setUserActivity arg qq).
write_patch_fixture() {
  cat > "$1" <<'EOF'
"use strict";
function qZ9(){const r=process.platform;if(r!=="darwin"&&r!=="win32")return{status:"unsupported",reason:"nope"};return{status:"supported"}}
const gate=qZ9();
function checkOrigin(n){if(!$m(n))throw new Error(`Incoming "doThing" call on interface "MyIface" from '${(i=n.senderFrame)==null?void 0:i.url}' did not pass origin validation`)}
function hostPlat(){if(process.platform==="darwin")return"darwin-x64";throw new Error("Unsupported platform: "+process.platform)}
function extInstall(){return{status:2,error:`Unsupported platform: ${process.platform} not allowed`}}
const winOpts={show:!1,titleBarStyle:"hidden",titleBarOverlay:Ab,trafficLightPosition:Cd,webPreferences:{}};
const aboutOpts={titleBarStyle:"hiddenInset",autoHideMenuBar:!0,skipTaskbar:!0};
function guard(){return Zq.protocol==="file:"&&Yw.app.isPackaged===!0}
function buildArgs(){Xp.push("--effort",this.options.effort)}
function handoff(){mB.app.invalidateCurrentActivity();mB.app.setUserActivity(qq,{})}
function wrapSpawn(t){return process.platform!=="darwin"?t:{cmd:rpt(),args:[t.cmd,...t.args]}}
const res=kk.app.isPackaged?process.resourcesPath:someFallback;
const host=kk.app.isPackaged?jn.join(process.resourcesPath,"app.asar","mcp-runtime","nodeHost.js"):jn.join(kk.app.getAppPath(),"nodeHost.js");
function Ce(e){let t=process.platform==="darwin"?/^\/(net|home)(\/|$)/:/^\/net(\/|$)/;return[e,F(e)].filter(x=>x!==null).some(x=>t.test(S(x)))}
var SLe=sa.O_NOFOLLOW??0,CLe=process.platform==="darwin"?536870912:SLe;
async function mkSock(u,o){if(o?.forceWs||!fJ9()){return new WsTr(new sw.default(u))}return new NetTr(new q7.net.WebSocket(u))}
class BridgeConn{wantedTransport(){return fJ9()&&!this.forceWsTransport?"net":"ws"}}
EOF
}

# Same sites as write_patch_fixture, in the shapes 1.26832.0 actually emits.
# This is the regression that motivated #166 and it is invisible to a
# double-quoted fixture: the minifier moved to backtick template literals, so
# every pattern anchored on `"` missed and EVERY patch silently no-opped while
# install.sh still reported success. Without this fixture someone can re-narrow
# ["`] back to " tomorrow and the suite stays green.
#
# Also covers the smaller shape changes that landed with it: `let` instead of
# `const` in the gate, a bare `throw Error(` instead of `throw new Error(`, and
# minified values that gained dots and negations (r.default, !1) where the old
# patterns assumed [A-Za-z0-9_$]+.
write_patch_fixture_backtick() {
  cat > "$1" <<'EOF'
"use strict";
function ke(){let t=process.platform;if(t!==`darwin`&&t!==`win32`)return{status:`unsupported`,reason:`Cowork is not currently supported on ${a.it()}`,unsupportedCode:`unsupported_platform`};return{status:`supported`}}
const gate=ke();
function checkOrigin(n){if(!$m(n))throw Error(`Incoming "choose" call on interface "LocalExecConsent" from '${n.senderFrame?.url}' did not pass origin validation`)}
function hostPlat(e){if(process.platform===`linux`)return e===`arm64`?`linux-arm64`:`linux-x64`;throw Error(`Unsupported platform: ${process.platform}-${e}`)}
function extInstall(){if(process.platform!==`darwin`)return{status:E.i.Error,error:`Unsupported platform: ${process.platform}. Only macOS is supported.`};return{status:0}}
const winOpts={minWidth:600,titleBarStyle:`hidden`,titleBarOverlay:!1,trafficLightPosition:Xe.o,show:t,webPreferences:{}};
const aboutOpts={titleBarStyle:`hiddenInset`,autoHideMenuBar:!0,skipTaskbar:!0};
function guard(){return Zq.protocol===`file:`&&r.default.app.isPackaged===!0}
function buildArgs(){Xp.push(`--effort`,this.options.effort)}
function handoff(){mB.app.invalidateCurrentActivity();mB.app.setUserActivity(qq,{})}
function wrapSpawn(t){return process.platform!==`darwin`?t:{cmd:rpt(),args:[t.cmd,...t.args]}}
const res=T.app.isPackaged?process.resourcesPath:someFallback;
function c(e,t){let n=i.app.isPackaged?r.default.join(process.resourcesPath,`app.asar`):i.app.getAppPath();return r.default.join(n,`.vite`)}
function v(){return o.default.join(process.resourcesPath,`app.asar`,`.vite`,`build`,`shell-path-worker`,`shellPathWorker.js`)}
function Ce(e){let t=process.platform===`darwin`?/^\/(net|home)(\/|$)/:/^\/net(\/|$)/;return[e,F(e)].filter(x=>x!==null).some(x=>t.test(S(x)))}
var SLe=sa.O_NOFOLLOW??0,CLe=process.platform===`darwin`?536870912:SLe;
async function mkSock(u,o){if(o?.forceWs||!fJ9()){return new WsTr(new sw.default(u))}return new NetTr(new q7.net.WebSocket(u))}
class BridgeConn{wantedTransport(){return fJ9()&&!this.forceWsTransport?`net`:`ws`}}
EOF
}

# ---------------------------------------------------------------------------
section "1. Static analysis"
# ---------------------------------------------------------------------------
if python3 -c "import ast; ast.parse(open('$REPO_ROOT/enable-cowork.py').read())" 2>/dev/null; then
  pass "enable-cowork.py parses"; else fail "enable-cowork.py parses"; fi
for s in launch.sh install.sh patch-index.sh; do
  if bash -n "$REPO_ROOT/$s" 2>/dev/null; then pass "$s syntax"; else fail "$s syntax"; fi
done

# ---------------------------------------------------------------------------
section "2. enable-cowork.py on a chunk with rotated identifiers"
# ---------------------------------------------------------------------------
CHUNK="$TMP/index.chunk-V9ybBkRT.js"
write_patch_fixture "$CHUNK"
assert_parses "$CHUNK" "fixture chunk parses before patching"
python3 "$REPO_ROOT/enable-cowork.py" "$CHUNK" >/dev/null 2>&1
assert_grep  "$CHUNK" 'cowork-patched'                 "platform-gate marker present"
assert_grep  "$CHUNK" 'cowork-ipc-patched'             "IPC marker present"
assert_grep  "$CHUNK" 'cowork-platform-return-patched' "return-gate marker present"
assert_grep  "$CHUNK" 'function qZ9\(\)\{return\{status:"supported"\}\}' "platform gate returns supported"
# IPC guard: validator $m and sender arg n both preserved, file:// exempted
assert_grep  "$CHUNK" 'if\(!\$m\(n\)&&!\(n\.senderFrame&&n\.senderFrame\.url&&n\.senderFrame\.url\.startsWith\("file://"\)\)\)' \
             "IPC guard exempts file:// (rotated validator \$m + arg n)"
assert_grep  "$CHUNK" 'return"darwin-x64"'             "getHostPlatform throw -> darwin-x64"
refute_grep  "$CHUNK" 'error:`Unsupported platform'    "return-style platform gate neutralized"
# Automount-root check (#172). The bundle picks its regex off process.platform,
# which we spoof to darwin, so it evaluates the macOS branch -- and that branch
# additionally refuses everything under /home. Correct on macOS, where network
# homes are automounted there; wrong on Linux, where /home is just home. The
# patch forces the non-darwin branch. /net must STAY refused: this corrects
# which branch an unmodified check evaluates, it does not weaken the check.
assert_grep  "$CHUNK" 'cowork-automount-patched'       "automount marker present"
refute_grep  "$CHUNK" 'net\|home'                      "automount: darwin branch (/home) removed"
assert_grep  "$CHUNK" 'let t=/\^\\/net'                 "automount: /net branch survives -- still refused"
# No-follow open flag. `CLe=process.platform==="darwin"?536870912:SLe` picks macOS
# O_NOFOLLOW_ANY (0x20000000) under the darwin spoof; Linux ignores that bit, so
# the bundle's fs.open would follow symlinks. The patch keeps the Linux operand.
assert_grep  "$CHUNK" 'cowork-nofollow-patched'        "nofollow marker present"
refute_grep  "$CHUNK" '536870912'                      "nofollow: macOS O_NOFOLLOW_ANY constant removed"
assert_grep  "$CHUNK" 'CLe=SLe;'                       "nofollow: flag is the Linux O_NOFOLLOW operand"
cp "$CHUNK" "$TMP/nofollow-before.js"
python3 "$REPO_ROOT/enable-cowork.py" "$CHUNK" >/dev/null 2>&1
if cmp -s "$CHUNK" "$TMP/nofollow-before.js"; then pass "nofollow: second run changes nothing"; else fail "nofollow: second run changes nothing"; fi
# Minified identifiers can start with `$` (validators already do, see the
# header). A \w-only pattern skipped such a site and left O_NOFOLLOW_ANY active.
DOLLAR_NOFOLLOW="$TMP/index.chunk-D0llarNf.js"
printf 'var $Le=sa.O_NOFOLLOW??0,C$e=process.platform==="darwin"?536870912:$Le;\n' > "$DOLLAR_NOFOLLOW"
python3 "$REPO_ROOT/enable-cowork.py" "$DOLLAR_NOFOLLOW" >/dev/null 2>&1
assert_grep  "$DOLLAR_NOFOLLOW" 'cowork-nofollow-patched'   "nofollow (\$ names): marker present"
refute_grep  "$DOLLAR_NOFOLLOW" '536870912'                 "nofollow (\$ names): macOS O_NOFOLLOW_ANY constant removed"
assert_grep  "$DOLLAR_NOFOLLOW" 'C\$e=\$Le;'                "nofollow (\$ names): flag is the Linux O_NOFOLLOW operand"
assert_parses "$CHUNK" "chunk parses after enable-cowork.py"

# Exit-code contract that install.sh apply_patches relies on to log success
# accurately: a file with the gate (or already patched) exits 0; a shim with no
# gate exits non-zero. apply_patches only reports success if >=1 target exits 0.
if python3 "$REPO_ROOT/enable-cowork.py" "$CHUNK" >/dev/null 2>&1; then
  pass "re-running on an already-patched gate file exits 0 (idempotent)"
else
  fail "re-running on an already-patched gate file should exit 0"
fi
SHIM="$TMP/shim_index.js"
printf '"use strict";\nrequire("./index.chunk-V9ybBkRT.js");\n' > "$SHIM"
if python3 "$REPO_ROOT/enable-cowork.py" "$SHIM" >/dev/null 2>&1; then
  fail "shim with no platform gate should exit non-zero"
else
  pass "shim with no platform gate exits non-zero (apply_patches won't false-succeed)"
fi

# ---------------------------------------------------------------------------
section "3. build-dir chunk discovery (install.sh / launch.sh)"
# ---------------------------------------------------------------------------
mkdir -p "$TMP/build"
printf '"use strict";\nrequire("./index.chunk-V9ybBkRT.js");\n' > "$TMP/build/index.js"
: > "$TMP/build/index.chunk-V9ybBkRT.js"
# Named by the shim -> must be found.
found="$(discover_chunks "$TMP/build")"
[[ "$found" == *"index.chunk-V9ybBkRT.js"* ]] && pass "split-entry: shim-named chunk discovered" \
  || fail "split-entry: shim-named chunk discovered (got: '$found')"
# The index2 series carries the platform gate on 1.26832.0.
: > "$TMP/build/index2.chunk-CQIegP9t.js"
found="$(discover_chunks "$TMP/build")"
[[ "$found" == *"index2.chunk-CQIegP9t.js"* ]] && pass "index2 series discovered (gate lives here on 1.26832.0)" \
  || fail "index2 series discovered (got: '$found')"
# Required transitively by another chunk, never named by the shim: this is the
# case that made the --effort patch silently no-op before the glob switch.
: > "$TMP/build/index2.chunk-Cqfh0Vpp.js"
found="$(discover_chunks "$TMP/build")"
[[ "$found" == *"index2.chunk-Cqfh0Vpp.js"* ]] && pass "transitively-required chunk discovered (not named by shim)" \
  || fail "transitively-required chunk discovered (got: '$found')"
# Non-chunk files in the same dir must not be picked up.
: > "$TMP/build/mainWindow.js"
[[ "$(discover_chunks "$TMP/build")" != *"mainWindow.js"* ]] && pass "non-chunk files ignored" \
  || fail "non-chunk files ignored"
# Single-entry build (no chunks) -> discovery finds nothing (clean no-op)
mkdir -p "$TMP/build_single"
printf '"use strict";var x=1;\n' > "$TMP/build_single/index.js"
[[ -z "$(discover_chunks "$TMP/build_single")" ]] && pass "single-entry: no chunk discovered (backward compatible)" \
  || fail "single-entry: no chunk discovered"

# ---------------------------------------------------------------------------
section "4. shared patch-index.sh passes on a chunk with rotated identifiers"
# ---------------------------------------------------------------------------
# launch.sh and PKGBUILD both source patch-index.sh, so there is one pass list
# to exercise rather than two near-copies. Source the shipped file directly --
# no awk extraction, so the test cannot drift from the code the way the two
# hand-maintained blocks drifted from each other (#170).
#
# Drive it through patch_index_apply_all against a real build directory so the
# chunk discovery and the node --check verification are exercised too, not just
# the seds.
SHARED="$REPO_ROOT/patch-index.sh"
if [[ ! -f "$SHARED" ]]; then
  fail "patch-index.sh exists at repo root"
else
  pass "patch-index.sh exists at repo root"
  NPASSES="$(grep -c '^  patch_index "' "$SHARED" || true)"
  if [[ "${NPASSES:-0}" -lt 11 ]]; then
    fail "patch-index.sh defines all 11 passes (found $NPASSES)"
  else
    pass "patch-index.sh defines all 11 passes ($NPASSES)"
  fi

  LBUILD="$TMP/shared_build"
  mkdir -p "$LBUILD"
  LCHUNK="$LBUILD/index.js"
  write_patch_fixture "$LCHUNK"
  ( source "$SHARED"; patch_index_apply_all "$LBUILD" ) >/dev/null 2>&1
  refute_grep "$LCHUNK" 'titleBarStyle:"hidden"'                     "main-window titlebar removed"
  refute_grep "$LCHUNK" 'titleBarStyle:"hiddenInset"'                "about-window titlebar removed"
  assert_grep "$LCHUNK" 'return Zq\.protocol==="file:"\}'            "origin isPackaged requirement dropped for file://"
  assert_grep "$LCHUNK" 'this\.options\.effort==="xhigh"\?"max"'     "--effort xhigh -> max"
  assert_grep "$LCHUNK" '\(mB\.app\.invalidateCurrentActivity\|\|function\(\)\{\}\)\(\)' "Handoff invalidateCurrentActivity no-op fallback"
  assert_grep "$LCHUNK" '\(mB\.app\.setUserActivity\|\|function\(\)\{\}\)\)\(qq,'          "Handoff setUserActivity no-op fallback"
  refute_grep "$LCHUNK" 'kk\.app\.isPackaged\?process\.resourcesPath:' "resourcesPath fallback forced"
  assert_grep "$LCHUNK" 'kk\.app\.isPackaged\?jn\.join\(kk\.app\.getAppPath\(\),"mcp-runtime"' "MCP node-host uses getAppPath()"
  # Bridge transport: the net.WebSocket path throws on any Electron without that
  # constructor, and the guard is a capability test rather than an override --
  # where it exists the flag still decides. Both sites must agree, or the
  # flag-change subscription re-applies the flag over the factory's choice.
  assert_grep "$LCHUNK" '\?\.forceWs\|\|!fJ9\(\)\|\|typeof require\("electron"\)\.net\.WebSocket!="function"\)\{' \
              "bridge factory falls back to ws when net.WebSocket is absent"
  assert_grep "$LCHUNK" 'fJ9\(\)&&typeof require\("electron"\)\.net\.WebSocket=="function"&&!this\.forceWsTransport' \
              "bridge wantedTransport() gated on the same capability"
  refute_grep "$LCHUNK" '\?\.forceWs\|\|!fJ9\(\)\)\{'          "bridge factory: unguarded net.WebSocket shape gone"
  refute_grep "$LCHUNK" 'fJ9\(\)&&!this\.forceWsTransport'        "bridge wantedTransport: ungated shape gone"
  # The disclaimer wrap site must survive patching untouched. Neutralising it to
  # the asar's non-darwin (identity) branch is a tempting simplification -- it
  # removes the wrap/unwrap round-trip -- but that wrap is the only chokepoint
  # where our spawn interception sees the bundle's spawn decisions, and the
  # unwrap substitutes our resolved Claude binary for whatever path the asar
  # chose. Patching it away regresses #132, silently and only at session spawn.
  assert_grep "$LCHUNK" 'function wrapSpawn\(t\)\{return process\.platform!=="darwin"\?t:\{cmd:rpt\(\)' \
              "disclaimer wrap site left intact (removing it would regress #132)"
  assert_parses "$LCHUNK" "chunk parses after the shared passes"

  # Discovery must reach index*.chunk-*.js siblings, not just index.js.
  DBUILD="$TMP/discovery_build"
  mkdir -p "$DBUILD"
  echo '"use strict";' > "$DBUILD/index.js"
  write_patch_fixture "$DBUILD/index2.chunk-Cqfh0Vpp.js"
  ( source "$SHARED"; patch_index_apply_all "$DBUILD" ) >/dev/null 2>&1
  assert_grep "$DBUILD/index2.chunk-Cqfh0Vpp.js" 'this\.options\.effort==="xhigh"\?"max"' \
              "passes reach a chunk the shim never require()s"

  # Idempotency: a second run must not corrupt an already-patched tree.
  BEFORE="$(cat "$LCHUNK")"
  ( source "$SHARED"; patch_index_apply_all "$LBUILD" ) >/dev/null 2>&1
  if [[ "$BEFORE" == "$(cat "$LCHUNK")" ]]; then
    pass "re-running the passes on a patched tree is a no-op"
  else
    fail "re-running the passes on a patched tree changed it again"
  fi

  # mainView.js: on a miss the pass must leave the file completely alone. sed -i
  # rewrites regardless of whether the pattern matched, and a miss also leaves
  # the marker absent — so the old shape re-ran every launch, bumped mtime every
  # launch, and made launch.sh's "anything newer than the cached asar?" check
  # true forever, repacking the whole asar on every start. Pin mtime, not just
  # content: content was already unchanged, which is why this went unnoticed.
  MVBUILD="$TMP/mainview_build"
  mkdir -p "$MVBUILD"
  echo '"use strict";' > "$MVBUILD/index.js"
  # identifier is `q`, not `e`, so the substitution cannot match
  printf 'function h(q){return q.hostname===`localhost`}\n' > "$MVBUILD/mainView.js"
  touch -d '2020-01-01 00:00:00' "$MVBUILD/mainView.js"
  MV_BEFORE="$(stat -c %Y "$MVBUILD/mainView.js")"
  ( source "$SHARED"; patch_index_apply_all "$MVBUILD" ) >/dev/null 2>&1
  if [[ "$MV_BEFORE" == "$(stat -c %Y "$MVBUILD/mainView.js")" ]]; then
    pass "mainView.js untouched when the substitution target is absent"
  else
    fail "mainView.js rewritten on a miss (bumps mtime, forces a repack every launch)"
  fi
  # And it must still patch when the target IS present, and be idempotent after.
  printf 'function h(e){return e.hostname===`localhost`}\n' > "$MVBUILD/mainView.js"
  ( source "$SHARED"; patch_index_apply_all "$MVBUILD" ) >/dev/null 2>&1
  assert_grep "$MVBUILD/mainView.js" 'e\.protocol==="file:"' "mainView.js patched when the target is present"
  MV_PATCHED="$(stat -c %Y "$MVBUILD/mainView.js")"
  ( source "$SHARED"; patch_index_apply_all "$MVBUILD" ) >/dev/null 2>&1
  if [[ "$MV_PATCHED" == "$(stat -c %Y "$MVBUILD/mainView.js")" ]]; then
    pass "mainView.js untouched on a second run (marker holds)"
  else
    fail "mainView.js rewritten on a second run"
  fi

  # PKGBUILD builds with PATCH_INDEX_STRICT_SYNTAX=1 so a chunk that no longer
  # parses fails the build instead of shipping a blank-window package; launch.sh
  # leaves it unset so a bad chunk only warns rather than blocking a launch.
  if [[ "$HAVE_NODE" -eq 0 ]]; then
    skip "syntax gate strict/warn split (node not installed)"
  else
    BADBUILD="$TMP/bad_build"
    mkdir -p "$BADBUILD"
    printf 'function f({ // unbalanced\n' > "$BADBUILD/index.js"
    if ( source "$SHARED"; PATCH_INDEX_STRICT_SYNTAX=1; \
         patch_index_apply_all "$BADBUILD" ) >/dev/null 2>&1; then
      fail "strict syntax gate fails the build on an unparseable chunk"
    else
      pass "strict syntax gate fails the build on an unparseable chunk"
    fi
    if ( source "$SHARED"; patch_index_apply_all "$BADBUILD" ) >/dev/null 2>&1; then
      pass "default syntax check warns without failing"
    else
      fail "default syntax check warns without failing"
    fi
  fi

  # patch_index must return 0 when nothing matched. PKGBUILD's build() runs
  # under makepkg's `set -e`, so a non-zero return from a legitimately-missing
  # pass would abort the package build.
  if ( set -e; source "$SHARED"; INDEX_TARGETS=(); \
       PATCH_INDEX_WARN_ON_MISS=0 patch_index "x" 'nomatch' 's/a/b/' ) >/dev/null 2>&1; then
    pass "patch_index returns 0 on no match (safe under PKGBUILD's set -e)"
  else
    fail "patch_index returns non-zero on no match (would abort makepkg build)"
  fi

  # launch.sh runs all of this on every start. With one grep and one node per
  # chunk, the ~1000 chunks of 19.x delayed every launch by 40 s, so pin the
  # number of processes: it must not grow with the number of chunks.
  MANY="$TMP/many build"   # the space is deliberate
  COUNTBIN="$TMP/countbin"
  mkdir -p "$MANY" "$COUNTBIN"
  echo '"use strict";' > "$MANY/index.js"
  for _i in $(seq 1 40); do
    printf 'exports.n=%s;\n' "$_i" > "$MANY/index.chunk-$_i.js"
  done
  write_patch_fixture "$MANY/index.chunk-7.js"
  write_patch_fixture "$MANY/index.chunk-8.js"
  for _t in grep node; do
    printf '#!/bin/sh\necho "%s $1" >> "$COUNT_LOG"\nexec "%s" "$@"\n' \
      "$_t" "$(type -P "$_t" || echo false)" > "$COUNTBIN/$_t"
    chmod +x "$COUNTBIN/$_t"
  done
  many_run() {  # -> $MANY_ERR (stderr), $MANY_LOG (one line per grep/node)
    MANY_LOG="$TMP/many.log"; : > "$MANY_LOG"
    MANY_ERR="$( ( export COUNT_LOG="$MANY_LOG" PATH="$COUNTBIN:$PATH"; source "$SHARED"; \
      PATCH_INDEX_WARN_ON_MISS=0; patch_index_apply_all "$MANY" ) 2>&1 >/dev/null )"
  }
  if [[ "$HAVE_NODE" -eq 0 ]]; then
    skip "process count and quick parse (node not installed)"
  else
    many_run
    _greps="$(grep -c '^grep' "$MANY_LOG" || true)"
    if [[ "$_greps" -gt 0 && "$_greps" -lt 40 ]]; then
      pass "passes do not start a grep per chunk ($_greps for 41 files)"
    else
      fail "passes started $_greps greps for 41 files"
    fi
    if [[ "$(grep -c '^node' "$MANY_LOG")" -eq 1 && -z "$MANY_ERR" ]]; then
      pass "41 valid chunks take one node process and no warning"
    else
      fail "41 valid chunks: $(grep -c '^node' "$MANY_LOG") node processes, stderr: $MANY_ERR"
    fi
    for _i in 7 8; do
      assert_grep "$MANY/index.chunk-$_i.js" 'this\.options\.effort==="xhigh"\?"max"' \
                  "every matching chunk is patched (chunk $_i)"
    done

    # A broken chunk is still named, and only that one gets its own node --check.
    printf 'function f({ // unbalanced\n' > "$MANY/index.chunk-23.js"
    many_run
    if [[ "$(grep -c '^node --check' "$MANY_LOG")" -eq 1 \
          && "$MANY_ERR" == *"index.chunk-23.js fails node --check"* \
          && "$MANY_ERR" == *"WARNING: 1 patched chunk(s) failed"* ]]; then
      pass "a broken chunk among 41 is named, and is the only one re-checked"
    else
      fail "broken chunk among 41: $(grep -c '^node --check' "$MANY_LOG") re-checks, stderr: $MANY_ERR"
    fi

    # If the quick parse cannot run, nothing may pass unchecked.
    printf '#!/bin/sh\n[ "$1" = -e ] && exit 1\necho "node $1" >> "$COUNT_LOG"\nexec "%s" "$@"\n' \
      "$(type -P node)" > "$COUNTBIN/node"
    many_run
    if [[ "$(grep -c '^node --check' "$MANY_LOG")" -eq 41 \
          && "$MANY_ERR" == *"index.chunk-23.js fails node --check"* ]]; then
      pass "without the quick parse every chunk gets node --check"
    else
      fail "without the quick parse: $(grep -c '^node --check' "$MANY_LOG") of 41 checked, stderr: $MANY_ERR"
    fi
  fi
fi

# ---------------------------------------------------------------------------
section "5. both consumers use the shared list (drift guard, issue #170)"
# ---------------------------------------------------------------------------
# launch.sh grew to 9 passes while PKGBUILD's build() stayed at 3, and because
# /usr/bin/claude-cowork execs electron directly against the packaged asar and
# never runs launch.sh, AUR users silently lost six of them. The fix is one
# shared list; these assertions are what keep it one.
for _consumer in launch.sh PKGBUILD; do
  if grep -qE 'source .*patch-index\.sh' "$REPO_ROOT/$_consumer"; then
    pass "$_consumer sources patch-index.sh"
  else
    fail "$_consumer sources patch-index.sh"
  fi
  if grep -qE '(^|[^_])patch_index_apply_all ' "$REPO_ROOT/$_consumer"; then
    pass "$_consumer calls patch_index_apply_all"
  else
    fail "$_consumer calls patch_index_apply_all"
  fi
  # A local redefinition is exactly how the two lists drifted apart before.
  if grep -qE '^\s*patch_index\(\) \{' "$REPO_ROOT/$_consumer"; then
    fail "$_consumer defines its own patch_index() (drift risk)"
  else
    pass "$_consumer does not redefine patch_index()"
  fi
  if grep -qE '^\s*patch_index "' "$REPO_ROOT/$_consumer"; then
    fail "$_consumer still carries inline patch_index calls (drift risk)"
  else
    pass "$_consumer carries no inline patch_index calls"
  fi
done

# launch.sh refuses to start without it, so install.sh must ship it alongside.
if grep -q 'patch-index.sh' "$REPO_ROOT/install.sh"; then
  pass "install.sh copies patch-index.sh into the install dir"
else
  fail "install.sh does not copy patch-index.sh (installed launcher would abort)"
fi

# ...and the stubs/ tree, which is easy to lose when this block is refactored.
# launch.sh re-syncs from $INSTALL_DIR/stubs into the extracted app on every
# start and the launcher's protocol-forwarder search looks under it, so dropping
# it means an update installs fresh stubs and then has the stale ones copied
# back over them on the next launch. That is invisible at install time.
if grep -qE 'cp -rf? "\$stub_src/stubs" "\$INSTALL_DIR/"' "$REPO_ROOT/install.sh"; then
  pass "install.sh syncs the stubs/ tree into the install dir"
else
  fail "install.sh does not sync stubs/ (updates would run against stale stubs)"
fi

# The launchers re-patch a PERSISTENT tree, so from the second launch onward
# every pass legitimately matches nothing. Without WARN_ON_MISS=0 that is ~9 WARN
# lines on every launch of a healthy install -- noise, and it makes a real #166
# silent-no-op indistinguishable from the steady state. PKGBUILD must NOT set it:
# build() always starts from a fresh extract, where a miss is real signal.
if grep -qE '^\s*PATCH_INDEX_WARN_ON_MISS=0' "$REPO_ROOT/launch.sh"; then
  pass "launch.sh silences warn-on-miss (persistent tree)"
else
  fail "launch.sh does not silence warn-on-miss (9 WARNs per launch)"
fi
if grep -qE '^\s*PATCH_INDEX_WARN_ON_MISS=' "$REPO_ROOT/PKGBUILD"; then
  fail "PKGBUILD overrides warn-on-miss (fresh extract per build -- a miss is real signal)"
else
  pass "PKGBUILD keeps warn-on-miss (fresh extract per build)"
fi

# Behavioural: a second pass over an already-patched tree must be silent under
# the launcher setting, and must still warn under the default.
if [[ -f "$SHARED" ]]; then
  WBUILD="$TMP/warn_build"
  mkdir -p "$WBUILD"
  write_patch_fixture_backtick "$WBUILD/index.js"
  printf 'function h(e){return e.hostname===`localhost`}\n' > "$WBUILD/mainView.js"
  ( source "$SHARED"; patch_index_apply_all "$WBUILD" ) >/dev/null 2>&1
  _w_default="$( ( source "$SHARED"; patch_index_apply_all "$WBUILD" ) 2>&1 >/dev/null | grep -c 'WARN' )"
  _w_quiet="$( ( source "$SHARED"; PATCH_INDEX_WARN_ON_MISS=0; patch_index_apply_all "$WBUILD" ) 2>&1 >/dev/null | grep -c 'WARN' )"
  if [[ "$_w_quiet" -eq 0 ]]; then
    pass "re-patch is silent under the launcher setting"
  else
    fail "re-patch emitted $_w_quiet WARNs under the launcher setting"
  fi
  if [[ "$_w_default" -gt 0 ]]; then
    pass "re-patch still warns under the default ($_w_default) -- #166 signal intact"
  else
    fail "default no longer warns on a miss (#166 signal lost)"
  fi
fi

# The Node inspector is a launch.sh flag (--inspect, and --perf), not a second
# launcher: a separate launch-devtools.sh had to copy launch.sh's sync, patch
# and repack steps, and drifted from them (#170). Whatever turns the inspector
# on must bind it to loopback -- a bare --inspect=0.0.0.0 hands the main
# process, and the session tokens it holds, to anyone on the network.
if grep -q -- '--inspect=127.0.0.1:9229' "$REPO_ROOT/launch.sh"    && grep -qE '"\$arg" == "--inspect"' "$REPO_ROOT/launch.sh"; then
  pass "launch.sh --inspect attaches the Node inspector on 127.0.0.1"
else
  fail "launch.sh has no loopback-bound --inspect mode"
fi
if grep -E -- '--inspect(-brk)?(=|[[:space:]])' "$REPO_ROOT/launch.sh" | grep -v '127.0.0.1' | grep -vq '^[[:space:]]*#'; then
  fail "launch.sh passes an --inspect flag not bound to 127.0.0.1"
else
  pass "every launch.sh --inspect flag is bound to 127.0.0.1"
fi
if [[ -e "$REPO_ROOT/launch-devtools.sh" ]]; then
  fail "launch-devtools.sh is back -- use ./launch.sh --inspect instead of a second launcher"
else
  pass "no second launcher (launch-devtools.sh) to drift from launch.sh"
fi

# Source-level guards: chunk discovery now lives in the shared script, and the
# recipe must still run enable-cowork.py across every discovered target.
if grep -qF "name 'index*.chunk-*.js'" "$REPO_ROOT/patch-index.sh"; then
  pass "shared script discovers index*.chunk-*.js chunks"
else
  fail "shared script: chunk discovery missing"
fi
if grep -q 'enable-cowork.py" "$_t"' "$REPO_ROOT/PKGBUILD"; then
  pass "PKGBUILD: runs enable-cowork.py across every discovered target"
else
  fail "PKGBUILD: enable-cowork.py not run per-target (regressed to index.js only?)"
fi
# ---------------------------------------------------------------------------
section "6. backtick-literal bundle (asar 1.26832.0 shapes, issue #166)"
# ---------------------------------------------------------------------------
# Everything above uses a double-quoted fixture. 1.26832.0 emits backtick
# template literals instead, which made every pattern miss and every patch
# no-op silently. Re-run both toolchains against a fixture in those shapes so
# a future re-narrowing of ["`] back to " fails here instead of shipping.
BTCHUNK="$TMP/backtick_chunk.js"
write_patch_fixture_backtick "$BTCHUNK"

# enable-cowork.py: the platform gate must be found despite `let` + backticks.
if python3 "$REPO_ROOT/enable-cowork.py" "$BTCHUNK" >/dev/null 2>&1; then
  pass "backtick: enable-cowork.py finds the platform gate (exit 0)"
else
  fail "backtick: enable-cowork.py finds the platform gate (exit 0)"
fi
assert_grep "$BTCHUNK" 'function ke\(\)\{return\{status:"supported"\}\}' "backtick: gate returns supported"
# Bare `throw Error(` — the old pattern required `new`.
refute_grep "$BTCHUNK" 'throw Error\(`Unsupported platform'          "backtick: getHostPlatform throw rewritten"
assert_grep "$BTCHUNK" 'did not pass origin validation'              "backtick: IPC guard site still present"
assert_grep "$BTCHUNK" 'startsWith\("file://"\)'                    "backtick: IPC origin guard exempts file://"
refute_grep "$BTCHUNK" 'error:`Unsupported platform'                 "backtick: return-style platform gate neutralized"
refute_grep "$BTCHUNK" 'net\|home'                                   "backtick: automount darwin branch removed"
assert_grep "$BTCHUNK" 'let t=/\^\\/net'                              "backtick: automount /net branch survives"
refute_grep "$BTCHUNK" '536870912'                                   "backtick: nofollow macOS constant removed"
assert_grep "$BTCHUNK" 'CLe=SLe;'                                    "backtick: nofollow flag is the Linux operand"
assert_parses "$BTCHUNK" "backtick: chunk parses after enable-cowork.py"

# The fixture above is found via the exact `ke()` entry in KNOWN_PATTERNS, so it
# does NOT exercise PLATFORM_GATE_RE. Minified names rotate every build, so the
# regex fallback is what actually carries the next one — give it a gate name
# that is in no known-pattern list, still backtick/`let` shaped.
BTGATE="$TMP/backtick_unknown_gate.js"
cat > "$BTGATE" <<'EOF'
"use strict";
function zQ7x(){let q=process.platform;if(q!==`darwin`&&q!==`win32`)return{status:`unsupported`,reason:`nope`};return{status:`supported`}}
EOF
if python3 "$REPO_ROOT/enable-cowork.py" "$BTGATE" >/dev/null 2>&1; then
  pass "backtick: regex fallback finds an unknown-named gate"
else
  fail "backtick: regex fallback finds an unknown-named gate"
fi
assert_grep "$BTGATE" 'function zQ7x\(\)\{return\{status:"supported"\}\}' "backtick: unknown-named gate rewritten"
assert_parses "$BTGATE" "backtick: unknown-named gate parses after patching"

# getHostPlatform throw whose message contains a call. HOST_PLATFORM_THROW_RE
# used [^)]*, which stops at the FIRST ')', so the match ended inside the call
# and the substitution left its closing paren behind as `return"darwin-x64")`.
# enable-cowork.py reported SUCCESS and exited 0 on a file it had just made
# unparseable. Every fixture above happens to use a paren-free message, which is
# why nothing caught it.
PARENGATE="$TMP/host_platform_paren.js"
cat > "$PARENGATE" <<'EOF'
"use strict";
function ke(){let t=process.platform;if(t!==`darwin`&&t!==`win32`)return{status:`unsupported`,reason:`nope`};return{status:`supported`}}
function hostPlat(){if(process.platform==="darwin")return"darwin-x64";throw new Error("Unsupported platform: "+getPlatformName())}
EOF
python3 "$REPO_ROOT/enable-cowork.py" "$PARENGATE" >/dev/null 2>&1
refute_grep "$PARENGATE" 'throw new Error\("Unsupported platform'  "paren: getHostPlatform throw rewritten"
refute_grep "$PARENGATE" 'return"darwin-x64"\)'                    "paren: no dangling paren left behind"
assert_parses "$PARENGATE" "paren: chunk still parses after patching"

# Nesting deeper than the pattern handles must fail CLOSED — leave the throw
# alone — rather than emit invalid JS.
DEEPGATE="$TMP/host_platform_deep.js"
cat > "$DEEPGATE" <<'EOF'
"use strict";
function ke(){let t=process.platform;if(t!==`darwin`&&t!==`win32`)return{status:`unsupported`,reason:`nope`};return{status:`supported`}}
function hostPlat(){throw new Error("Unsupported platform: "+fmt(name(x)))}
EOF
python3 "$REPO_ROOT/enable-cowork.py" "$DEEPGATE" >/dev/null 2>&1
assert_parses "$DEEPGATE" "deep nesting: fails closed, chunk still parses"

# The marker is written once per FILE, so a first-match-only rewrite leaves any
# second occurrence unpatched AND marked as done -- the pass can never come back
# for it. Nothing guarantees the bundler emits this check once: it is a small
# helper, and minifiers inline small helpers per call site. This fixture fails
# against a search+splice implementation and passes against subn.
AUTOMOUNT2="$TMP/automount_two_sites.js"
cat > "$AUTOMOUNT2" <<'EOF'
"use strict";
function ke(){let t=process.platform;if(t!==`darwin`&&t!==`win32`)return{status:`unsupported`,reason:`nope`};return{status:`supported`}}
function a(e){let t=process.platform===`darwin`?/^\/(net|home)(\/|$)/:/^\/net(\/|$)/;return t.test(e)}
function b(e){let t=process.platform===`darwin`?/^\/(net|home)(\/|$)/:/^\/net(\/|$)/;return t.test(e)}
EOF
python3 "$REPO_ROOT/enable-cowork.py" "$AUTOMOUNT2" >/dev/null 2>&1
refute_grep "$AUTOMOUNT2" 'net\|home'   "automount: every site rewritten, not just the first"
if [ "$(grep -c 'let t=/\^\\/net' "$AUTOMOUNT2")" = "2" ]; then
  pass "automount: both /net branches survive"
else
  fail "automount: expected 2 surviving /net branches, got $(grep -c 'let t=/\^\\/net' "$AUTOMOUNT2")"
fi
assert_parses "$AUTOMOUNT2" "automount: two-site chunk parses after patching"

# 5.11492.5 grew the darwin alternation to (net|home|network). A pattern pinned
# to (net|home) silently matched nothing there and left /home refused, which
# emptied the device bridge's home listing. Any alternation naming `home` must
# be rewritten; one that doesn't name `home` must be left alone.
AUTOMOUNT5="$TMP/automount_5x.js"
cat > "$AUTOMOUNT5" <<'EOF'
"use strict";
function ke(){let t=process.platform;if(t!==`darwin`&&t!==`win32`)return{status:`unsupported`,reason:`nope`};return{status:`supported`}}
function Lk(e){return Bk(e,process.platform==="darwin"?/^\/(net|home|network)(\/|$)/:/^\/net(\/|$)/)}
function Zz(e){return Bk(e,process.platform==="darwin"?/^\/(net|network)(\/|$)/:/^\/net(\/|$)/)}
function Bk(e,t){return t.test(e)}
EOF
python3 "$REPO_ROOT/enable-cowork.py" "$AUTOMOUNT5" >/dev/null 2>&1
refute_grep "$AUTOMOUNT5" 'net\|home\|network' "automount 5.x: (net|home|network) branch removed"
assert_grep "$AUTOMOUNT5" 'Bk\(e,/\^\\/net\(' "automount 5.x: non-darwin /net branch kept"
assert_grep "$AUTOMOUNT5" 'net\|network\)'     "automount 5.x: an alternation without home is left alone"
assert_grep "$AUTOMOUNT5" 'cowork-automount-patched' "automount 5.x: marker present"
assert_parses "$AUTOMOUNT5" "automount 5.x: chunk parses after patching"

# Matching by shape drops whatever a later build adds to the darwin list. The
# pass must say what it dropped, and warn on a root nobody has reviewed --
# while still patching, since leaving /home refused breaks the app.
AUTOMOUNT_OUT="$TMP/automount_out.txt"
AUTOMOUNT_ERR="$TMP/automount_err.txt"
AUTOMOUNT_KNOWN="$TMP/automount_known_roots.js"
cat > "$AUTOMOUNT_KNOWN" <<'EOF'
"use strict";
function ke(){let t=process.platform;if(t!==`darwin`&&t!==`win32`)return{status:`unsupported`,reason:`nope`};return{status:`supported`}}
function Lk(e){return Bk(e,process.platform==="darwin"?/^\/(net|home|network)(\/|$)/:/^\/net(\/|$)/)}
function Bk(e,t){return t.test(e)}
EOF
python3 "$REPO_ROOT/enable-cowork.py" "$AUTOMOUNT_KNOWN" >"$AUTOMOUNT_OUT" 2>"$AUTOMOUNT_ERR"
assert_grep "$AUTOMOUNT_OUT" 'no longer refused: /home, /network \(/net stays refused\)' "automount: reports the roots it dropped"
refute_grep "$AUTOMOUNT_ERR" 'WARNING: .*automount-root' "automount: reviewed roots (net, home, network) raise no warning"

AUTOMOUNT_NEW="$TMP/automount_new_root.js"
cat > "$AUTOMOUNT_NEW" <<'EOF'
"use strict";
function ke(){let t=process.platform;if(t!==`darwin`&&t!==`win32`)return{status:`unsupported`,reason:`nope`};return{status:`supported`}}
function Lk(e){return Bk(e,process.platform==="darwin"?/^\/(net|home|network|mnt)(\/|$)/:/^\/net(\/|$)/)}
function Bk(e,t){return t.test(e)}
EOF
python3 "$REPO_ROOT/enable-cowork.py" "$AUTOMOUNT_NEW" >"$AUTOMOUNT_OUT" 2>"$AUTOMOUNT_ERR"
_rc=$?
assert_grep "$AUTOMOUNT_ERR" 'WARNING: .*not seen before: /mnt$' "automount: an unreviewed root is named in a warning on stderr"
refute_grep "$AUTOMOUNT_ERR" '/home|/network' "automount: the warning names only the unreviewed root"
assert_grep "$AUTOMOUNT_NEW" 'Bk\(e,/\^\\/net\(' "automount: an unreviewed root does not stop the patch"
if [ "$_rc" = "0" ]; then
  pass "automount: the warning does not change the exit code"
else
  fail "automount: an unreviewed root changed the exit code to $_rc"
fi
assert_parses "$AUTOMOUNT_NEW" "automount: new-root chunk parses after patching"

# Marker-guarded: a second run must not touch a file it already patched.
_before="$(cat "$AUTOMOUNT2")"
python3 "$REPO_ROOT/enable-cowork.py" "$AUTOMOUNT2" >/dev/null 2>&1
if [ "$_before" = "$(cat "$AUTOMOUNT2")" ]; then
  pass "automount: re-running is a marker-guarded no-op"
else
  fail "automount: re-running changed an already-patched file"
fi

# The corruption guard must actually fire, on stderr, without changing the
# exit code — both callers read non-zero as "no platform gate here", so failing
# that way would hide the corruption instead of surfacing it.
BADJS="$TMP/unparseable.js"
cat > "$BADJS" <<'EOF'
"use strict";
function ke(){let t=process.platform;if(t!==`darwin`&&t!==`win32`)return{status:`unsupported`,reason:`nope`};return{status:`supported`}}
function oops(){ return 1)  }
EOF
BADERR="$(python3 "$REPO_ROOT/enable-cowork.py" "$BADJS" 2>&1 >/dev/null)"
BADRC=$?
if [[ "$HAVE_NODE" -eq 0 ]]; then
  skip "corruption guard warns on stderr (node not installed)"
elif [[ "$BADERR" == *"not valid JavaScript after patching"* ]]; then
  pass "corruption guard warns on stderr"
else
  fail "corruption guard silent on an unparseable file"
fi
if [[ "$BADRC" -eq 0 ]]; then
  pass "corruption guard leaves the exit-code contract alone"
else
  fail "corruption guard changed the exit code (callers read non-zero as 'no gate here')"
fi

# The shared patch passes against the same shapes.
if [[ -f "$SHARED" ]]; then
  BTBUILD="$TMP/backtick_build"
  mkdir -p "$BTBUILD"
  BTL="$BTBUILD/index.js"
  write_patch_fixture_backtick "$BTL"
  ( source "$SHARED"; patch_index_apply_all "$BTBUILD" ) >/dev/null 2>&1
  refute_grep "$BTL" 'titleBarStyle:`hidden`'          "backtick: main-window titlebar removed (!1 / dotted value)"
  refute_grep "$BTL" 'titleBarStyle:`hiddenInset`'     "backtick: about-window titlebar removed"
  assert_grep "$BTL" 'return Zq\.protocol==="file:"\}' "backtick: origin isPackaged dropped (r.default arg)"
  assert_grep "$BTL" 'this\.options\.effort==="xhigh"\?"max"' "backtick: --effort xhigh -> max"
  refute_grep "$BTL" 'T\.app\.isPackaged?process\.resourcesPath:'    "backtick: resourcesPath fallback forced"
  assert_grep "$BTL" 'i\.app\.isPackaged\?r\.default\.join\(i\.app\.getAppPath\(\)' "backtick: guarded MCP join uses getAppPath()"
  # Unguarded join (@shawnyeager, #167): no isPackaged, so the guarded pass
  # can't reach it and shellPathWorker.js resolves through the overridden
  # resourcesPath. The catch-all pass must run after the guarded one.
  refute_grep "$BTL" 'process\.resourcesPath,`app\.asar`' "backtick: unguarded shellPathWorker join rewritten"
  assert_grep "$BTL" 'shell-path-worker'                  "backtick: shellPathWorker site still resolves a path"
  assert_grep "$BTL" 'function wrapSpawn\(t\)\{return process\.platform!==`darwin`\?t:\{cmd:rpt\(\)' \
              "backtick: disclaimer wrap site left intact (#132)"
  assert_grep "$BTL" '\?\.forceWs\|\|!fJ9\(\)\|\|typeof require\("electron"\)\.net\.WebSocket!="function"\)\{' \
              "backtick: bridge factory falls back to ws when net.WebSocket is absent"
  assert_grep "$BTL" 'fJ9\(\)&&typeof require\("electron"\)\.net\.WebSocket=="function"&&!this\.forceWsTransport' \
              "backtick: bridge wantedTransport() gated on the same capability"
  assert_parses "$BTL" "backtick: chunk parses after the shared passes"
fi

# ---------------------------------------------------------------------------
section "7. stale-recipe diagnosis (issue #189)"
# ---------------------------------------------------------------------------
# #189 was a stale AUR recipe reported, twice, as a per-version pattern
# mismatch. The recipe froze at pkgrel 10 (last successful publish 2026-03-26)
# while chunk sweeping landed in 12, so build() handed enable-cowork.py the
# index.js shim alone and the script said "Platform-gate function not found",
# which reads exactly like #166 and #185. The script can tell the two apart --
# a shim next to unpatched chunks is a caller problem, not a pattern problem --
# and it is the piece of the toolchain that reaches AUR users while the recipe
# is stale, because source= clones master unpinned.

STALE_DIR="$TMP/stale-split"
mkdir -p "$STALE_DIR"
# The gate in the shape kris-1 reported on #189: EIn(), backticks, `let`, in a
# chunk rather than in index.js.
write_stale_fixture() {
  printf '"use strict";\nrequire("./index.chunk-CDE6UiKb.js");\n' > "$1/index.js"
  cat > "$1/index.chunk-CDE6UiKb.js" <<'EOF'
function EIn(){let t=process.platform;if(t!==`darwin`&&t!==`win32`)return{status:`unsupported`,reason:`Darwin only`};return{status:`supported`}}
EOF
}
write_stale_fixture "$STALE_DIR"

# A stale caller: one file, no --sweep. Must name the recipe.
STALE_OUT="$(python3 "$REPO_ROOT/enable-cowork.py" "$STALE_DIR/index.js" 2>&1 || true)"
if grep -q 'STALE PACKAGING RECIPE' <<<"$STALE_OUT"; then
  pass "shim + unpatched chunks, no --sweep: names the stale recipe"
else
  fail "shim + unpatched chunks, no --sweep: should name the stale recipe"
fi
if grep -q 'issues/189' <<<"$STALE_OUT"; then
  pass "stale-recipe note links the tracking issue"
else
  fail "stale-recipe note should link the tracking issue"
fi
if grep -qE 'makepkg -si|install\.sh' <<<"$STALE_OUT"; then
  pass "stale-recipe note gives a build-from-repo remedy"
else
  fail "stale-recipe note should give a build-from-repo remedy"
fi
# Exit code is unchanged: install.sh's apply_patches and PKGBUILD's loop both
# read non-zero as "no gate in this file", and the note must not disturb that.
if python3 "$REPO_ROOT/enable-cowork.py" "$STALE_DIR/index.js" >/dev/null 2>&1; then
  fail "stale-recipe note must not change the exit code (still non-zero)"
else
  pass "stale-recipe note leaves the exit code non-zero"
fi

# A sweeping caller hits the same shim on every healthy split-entry build, so
# the note must stay silent for it or it becomes noise on every install.
SWEEP_OUT="$(python3 "$REPO_ROOT/enable-cowork.py" "$STALE_DIR/index.js" --sweep 2>&1 || true)"
if grep -q 'STALE PACKAGING RECIPE' <<<"$SWEEP_OUT"; then
  fail "--sweep must suppress the stale-recipe note (expected miss)"
else
  pass "--sweep suppresses the stale-recipe note"
fi
ENVSWEEP_OUT="$(COWORK_PATCH_SWEEP=1 python3 "$REPO_ROOT/enable-cowork.py" "$STALE_DIR/index.js" 2>&1 || true)"
if grep -q 'STALE PACKAGING RECIPE' <<<"$ENVSWEEP_OUT"; then
  fail "COWORK_PATCH_SWEEP=1 must suppress the stale-recipe note"
else
  pass "COWORK_PATCH_SWEEP=1 suppresses the stale-recipe note"
fi

# --sweep trails the path on purpose: install.sh can pair a current caller with
# an $INSTALL_DIR copy of the script that predates the flag, and argv[1] must
# still be the target there. Assert the flag is positional-agnostic here, so the
# ordering stays a compatibility choice rather than a parser requirement.
if python3 "$REPO_ROOT/enable-cowork.py" --sweep "$STALE_DIR/index.chunk-CDE6UiKb.js" >/dev/null 2>&1; then
  pass "--sweep accepted before the path too"
else
  fail "--sweep should be accepted in any position"
fi

# A genuine single-file bundle with no gate is a real pattern miss. The note
# must not fire there, or it would misdirect the next #166.
mkdir -p "$TMP/stale-single"
printf '"use strict";\nconsole.log("no gate anywhere");\n' > "$TMP/stale-single/index.js"
SINGLE_OUT="$(python3 "$REPO_ROOT/enable-cowork.py" "$TMP/stale-single/index.js" 2>&1 || true)"
if grep -q 'STALE PACKAGING RECIPE' <<<"$SINGLE_OUT"; then
  fail "no sibling chunks: must NOT blame the recipe (real pattern miss)"
else
  pass "no sibling chunks: keeps the pattern-mismatch message"
fi
if grep -q 'Platform-gate function not found' <<<"$SINGLE_OUT"; then
  pass "no sibling chunks: still reports the pattern miss"
else
  fail "no sibling chunks: should still report the pattern miss"
fi

# A sweep by a caller too old to pass --sweep: once any sibling carries the
# marker, the gate is handled and the shim's miss is expected again.
mkdir -p "$TMP/stale-done"
write_stale_fixture "$TMP/stale-done"
python3 "$REPO_ROOT/enable-cowork.py" "$TMP/stale-done/index.chunk-CDE6UiKb.js" --sweep >/dev/null 2>&1
DONE_OUT="$(python3 "$REPO_ROOT/enable-cowork.py" "$TMP/stale-done/index.js" 2>&1 || true)"
if grep -q 'STALE PACKAGING RECIPE' <<<"$DONE_OUT"; then
  fail "a patched sibling means the gate is handled: note must stay silent"
else
  pass "a patched sibling suppresses the note (unflagged legacy sweep)"
fi

# The fixture also pins the regression itself: handed the CHUNK, the current
# script finds EIn() by regex fallback. That is the whole of #189 -- the script
# was never the problem, the file it was handed was.
assert_grep "$TMP/stale-done/index.chunk-CDE6UiKb.js" \
  'function EIn\(\)\{return\{status:"supported"\}\}' \
  "#189 gate shape (EIn/let/backticks) patches when the chunk is the target"

# A real chunk that merely lacks the gate must NOT draw the note. On a split
# bundle that describes every chunk but one, and a caller too old to pass
# --sweep still walks all of them -- so without this guard the note would print
# hundreds of times per install, and each print would re-scan every sibling for
# the patch marker.
mkdir -p "$TMP/stale-bigchunk"
printf '"use strict";\nrequire("./index.chunk-AAAAAAAA.js");\n' > "$TMP/stale-bigchunk/index.js"
# Two gate-less chunks, one of them too big to be mistaken for an entry shim.
{ printf 'var pad="'; head -c 300000 /dev/zero | tr '\0' 'x'; printf '";\nrequire("./index.chunk-BBBBBBBB.js");\n'; } \
  > "$TMP/stale-bigchunk/index.chunk-AAAAAAAA.js"
printf 'var other=1;\n' > "$TMP/stale-bigchunk/index.chunk-BBBBBBBB.js"
BIG_OUT="$(python3 "$REPO_ROOT/enable-cowork.py" "$TMP/stale-bigchunk/index.chunk-AAAAAAAA.js" 2>&1 || true)"
if grep -q 'STALE PACKAGING RECIPE' <<<"$BIG_OUT"; then
  fail "a large chunk without the gate must not draw the stale-recipe note"
else
  pass "a large chunk without the gate draws no note (keeps a legacy sweep quiet)"
fi
# The shim in that same tree still does, so the guard narrowed the trigger
# rather than disabling it.
BIGSHIM_OUT="$(python3 "$REPO_ROOT/enable-cowork.py" "$TMP/stale-bigchunk/index.js" 2>&1 || true)"
if grep -q 'STALE PACKAGING RECIPE' <<<"$BIGSHIM_OUT"; then
  pass "the shim in the same tree still draws the note"
else
  fail "the shim should still draw the note"
fi

# Source guards: both in-repo callers must declare the sweep, or the note fires
# on every healthy split-entry build and the signal is worth nothing.
if grep -q 'enable-cowork.py" "$_t" --sweep' "$REPO_ROOT/PKGBUILD"; then
  pass "PKGBUILD: declares --sweep on the per-target run"
else
  fail "PKGBUILD: per-target run must pass --sweep"
fi
if grep -q '"\$patch_script" "\$t" --sweep' "$REPO_ROOT/install.sh"; then
  pass "install.sh: declares --sweep on the per-target run"
else
  fail "install.sh: per-target run must pass --sweep"
fi

# ---------------------------------------------------------------------------
section "8. AUR sync check (issue #189)"
# ---------------------------------------------------------------------------
# Nothing in this repo compared the published AUR package against this tree, so
# a publish pipeline that had been failing since 2026-04-23 cost users five
# months of a recipe that could not build. check-aur-sync.sh closes that.
AURCHK="$REPO_ROOT/check-aur-sync.sh"
if [[ -f "$AURCHK" ]]; then
  pass "check-aur-sync.sh present"
  if bash -n "$AURCHK" 2>/dev/null; then pass "check-aur-sync.sh syntax"; else fail "check-aur-sync.sh syntax"; fi
  if [[ -x "$AURCHK" ]]; then pass "check-aur-sync.sh executable"; else fail "check-aur-sync.sh executable"; fi

  # It reads the version pair out of the PKGBUILD by grep. Assert the shape it
  # greps for is the shape the PKGBUILD has -- a pkgver moved into the function
  # or quoted differently would leave the check silently comparing an empty
  # string, which is the class of bug this whole section exists to catch.
  _pv="$(grep -m1 '^pkgver=' "$REPO_ROOT/PKGBUILD" | cut -d= -f2- | tr -d "\"'")"
  _pr="$(grep -m1 '^pkgrel=' "$REPO_ROOT/PKGBUILD" | cut -d= -f2- | tr -d "\"'")"
  if [[ -n "$_pv" && -n "$_pr" ]]; then
    pass "check-aur-sync.sh can read pkgver/pkgrel ($_pv-$_pr)"
  else
    fail "check-aur-sync.sh cannot read pkgver/pkgrel from PKGBUILD"
  fi

  # Drift must be reported, and must NOT fail the run by default: the only
  # remedy is a repo secret a contributor cannot touch, and a permanently red
  # check is one people stop reading (see #170).
  _stub="$TMP/aurstub"; mkdir -p "$_stub"
  printf '#!/bin/bash\nprintf "%%s" "$FAKE_AUR_JSON"\n' > "$_stub/curl"
  chmod +x "$_stub/curl"
  _drift_json='{"resultcount":1,"results":[{"Name":"claude-cowork-linux","Version":"0.0.1-1","LastModified":1774490000}]}'
  _out="$(PATH="$_stub:$PATH" FAKE_AUR_JSON="$_drift_json" bash "$AURCHK" 2>&1)"; _rc=$?
  if [[ "$_rc" -eq 0 ]]; then
    pass "drift does not fail the run by default"
  else
    fail "drift must not fail the run by default (exit $_rc)"
  fi
  if grep -q 'DRIFT' <<<"$_out"; then
    pass "drift is reported"
  else
    fail "drift should be reported"
  fi
  if grep -q 'AUR_SSH_KEY' <<<"$_out"; then
    pass "drift report names the secret that blocks publishing"
  else
    fail "drift report should name the blocking secret"
  fi
  _out="$(PATH="$_stub:$PATH" FAKE_AUR_JSON="$_drift_json" bash "$AURCHK" --strict 2>&1)"; _rc=$?
  if [[ "$_rc" -ne 0 ]]; then
    pass "--strict fails on drift"
  else
    fail "--strict should fail on drift"
  fi
  _sync_json="{\"resultcount\":1,\"results\":[{\"Name\":\"claude-cowork-linux\",\"Version\":\"$_pv-$_pr\",\"LastModified\":1790000000}]}"
  _out="$(PATH="$_stub:$PATH" FAKE_AUR_JSON="$_sync_json" bash "$AURCHK" --strict 2>&1)"; _rc=$?
  if [[ "$_rc" -eq 0 ]] && grep -q 'IN SYNC' <<<"$_out"; then
    pass "a matching published version reports IN SYNC (even --strict)"
  else
    fail "a matching published version should report IN SYNC (exit $_rc)"
  fi
  # An unreachable third party is not a defect in this repo.
  _out="$(PATH="$_stub:$PATH" FAKE_AUR_JSON="" bash "$AURCHK" --strict 2>&1)"; _rc=$?
  if [[ "$_rc" -eq 0 ]]; then
    pass "an unreachable AUR does not fail the check"
  else
    fail "an unreachable AUR must not fail the check (exit $_rc)"
  fi
else
  fail "check-aur-sync.sh present"
fi

# The signing key must be checked on every CI run, not only when the publish
# workflow happens to fire. That trigger (PKGBUILD/.SRCINFO paths) is why a key
# broken in April went unnoticed into September.
_ci="$REPO_ROOT/.github/workflows/ci.yml"
if grep -q 'secrets.AUR_SSH_KEY' "$_ci"; then
  pass "ci.yml checks the AUR signing key"
else
  fail "ci.yml must check the AUR signing key"
fi
# It must never print the secret. Guard the shapes that would: echoing the env
# var, or cat-ing the file it is written to.
if grep -nE '(echo|printf|cat)[^|]*\$(AUR_SSH_KEY|\{AUR_SSH_KEY)' "$_ci" \
     | grep -vqE "printf '%s\\\\n' \"\\\$AUR_SSH_KEY\" >"; then
  fail "ci.yml must not echo AUR_SSH_KEY"
else
  pass "ci.yml never echoes AUR_SSH_KEY"
fi
if grep -qE 'cat /tmp/aur_key' "$_ci"; then
  fail "ci.yml must not cat the key file"
else
  pass "ci.yml never cats the key file"
fi
# An absent secret (fork PR) must read as "not checked", never as broken.
if grep -q 'not available to this run' "$_ci"; then
  pass "ci.yml treats an unavailable secret as unchecked, not failed"
else
  fail "ci.yml must distinguish an unavailable secret from a broken one"
fi

# Both workflows must actually run it, or it is a script nobody calls.
if grep -q 'check-aur-sync.sh' "$REPO_ROOT/.github/workflows/ci.yml"; then
  pass "ci.yml runs the AUR sync check"
else
  fail "ci.yml must run the AUR sync check"
fi
if grep -q 'check-aur-sync.sh' "$REPO_ROOT/.github/workflows/aur-publish.yml"; then
  pass "aur-publish.yml reports what the AUR serves"
else
  fail "aur-publish.yml must report what the AUR serves"
fi
# It has to run BEFORE the key check, which exits 1 and skips every later step.
# That ordering is the whole point: a failed publish should still say which
# version users are stuck on.
_ap="$REPO_ROOT/.github/workflows/aur-publish.yml"
_sync_line="$(grep -n 'check-aur-sync.sh' "$_ap" | head -1 | cut -d: -f1)"
_key_line="$(grep -n 'AUR_SSH_KEY is unset or empty' "$_ap" | head -1 | cut -d: -f1)"
if [[ -n "$_sync_line" && -n "$_key_line" && "$_sync_line" -lt "$_key_line" ]]; then
  pass "aur-publish.yml reports drift before the key check can abort the job"
else
  fail "aur-publish.yml must report drift before the key check aborts the job"
fi

# ---------------------------------------------------------------------------
section "9. disclaimer wrap darwin-only (2.x workers)"
# ---------------------------------------------------------------------------
# 2.x asars route EVERY spawn through <dirname(resourcesPath)>/Helpers/disclaimer,
# no longer only on darwin. frame-fix-wrapper.js makes that work in the main
# process, but the utility/worker processes never load it, so git and the login
# shell fail there with "Failed to spawn .../Helpers/disclaimer: ENOENT". The
# pass restores the darwin-only gate on the path accessor (not removing the wrap
# -- see section 4's #132 note). Workers live in subdirectories outside
# INDEX_TARGETS, so the fixture puts one there. Builder and accessor shapes
# are verbatim from 2.9939.2 (index.chunk-DzZc-q0x.js and file-index-worker);
# the consumers are simplified, keeping only the wrap shape the pass requires
# (`=ACC()){if(!` and `=ACC();return X?{cmd:`). Identifiers are rotated (one
# containing `$`) and both literal styles covered.
if grep -qF 'darwin-only' "$SHARED"; then
  pass "patch-index.sh carries the disclaimer darwin-only pass"
else
  fail "patch-index.sh carries the disclaimer darwin-only pass"
fi
WBUILD="$TMP/wrap"
mkdir -p "$WBUILD/file-index-worker"
echo '"use strict";' > "$WBUILD/index.js"
WMAIN="$WBUILD/index.chunk-Wr4pM41n.js"
WWORK="$WBUILD/file-index-worker/fileIndexWorker.js"
cat > "$WMAIN" <<'EOF'
"use strict";
var n={default:require("path")};
function q$e(){{let e=n.default.dirname(process.resourcesPath);return n.default.join(e,"Helpers","disclaimer")}}function J$e(){return q$e()}
function x(){return q$e()}
function tUe(e,t,r=J$e()){if(!r)return{cmd:e.cmd,args:e.args,processGroupLeader:!1};return{cmd:r,args:[e.cmd,...e.args]}}
EOF
cat > "$WWORK" <<'EOF'
"use strict";
var d={default:require("path")};
function J7(){{let e=d.default.dirname(process.resourcesPath);return d.default.join(e,`Helpers`,`disclaimer`)}}function Y7(){return J7()}
function nUe(e){let t=Y7();return t?{cmd:t,args:[`--ports-only`,`--`,e.cmd,...e.args]}:e}
EOF
WOUT="$( ( source "$SHARED"; PATCH_INDEX_WARN_ON_MISS=1; patch_index_apply_all "$WBUILD" ) 2>&1 )"
assert_grep "$WMAIN" '"Helpers","disclaimer"\)\}\}function J\$e\(\)\{return process\.platform==="darwin"\?q\$e\(\):null\}' \
            "main chunk accessor gated on darwin (double quotes, \$ identifier)"
assert_grep "$WWORK" '`Helpers`,`disclaimer`\)\}\}function Y7\(\)\{return process\.platform==="darwin"\?J7\(\):null\}' \
            "worker accessor in a subdirectory gated on darwin (backticks)"
assert_grep "$WMAIN" 'function x\(\)\{return q\$e\(\)\}' "decoy: accessor-shaped call of the builder with no wrap consumer left untouched"
refute_grep "$WMAIN" 'function x\(\)\{return process' "decoy not gated"
assert_parses "$WMAIN" "main chunk parses after the disclaimer pass"
assert_parses "$WWORK" "worker parses after the disclaimer pass"
if grep -q 'Patching disclaimer wrap to darwin-only (file-index-worker/fileIndexWorker.js)' <<<"$WOUT"; then
  pass "pass logs the worker file by its build-relative path"
else
  fail "pass logs the worker file by its build-relative path"
fi
if grep -q 'WARNING' <<<"$WOUT"; then
  fail "no WARNING on the first run (got: $(grep WARNING <<<"$WOUT"))"
else
  pass "no WARNING on the first run"
fi
cp "$WMAIN" "$TMP/wrap-main-before"; cp "$WWORK" "$TMP/wrap-work-before"
WOUT2="$( ( source "$SHARED"; PATCH_INDEX_WARN_ON_MISS=1; patch_index_apply_all "$WBUILD" ) 2>&1 )"
if cmp -s "$WMAIN" "$TMP/wrap-main-before" && cmp -s "$WWORK" "$TMP/wrap-work-before"; then
  pass "second run leaves both files byte-identical"
else
  fail "second run changed a file"
fi
if grep -qE 'disclaimer|WARNING' <<<"$WOUT2"; then
  fail "second run is silent about the disclaimer pass (already patched is not a miss)"
else
  pass "second run is silent about the disclaimer pass (already patched is not a miss)"
fi
# A tree with no accessor at all must warn when warn-on-miss is on, and not when off.
NWBUILD="$TMP/wrap_none"
mkdir -p "$NWBUILD"
echo '"use strict";' > "$NWBUILD/index.js"
# Capture first: under pipefail, `| grep -q` can SIGPIPE the producer and fail.
NWOUT1="$( ( source "$SHARED"; PATCH_INDEX_WARN_ON_MISS=1; patch_index_apply_all "$NWBUILD" ) 2>&1 )"
NWOUT0="$( ( source "$SHARED"; PATCH_INDEX_WARN_ON_MISS=0; patch_index_apply_all "$NWBUILD" ) 2>&1 )"
if grep -q 'WARNING: disclaimer wrap accessor not found' <<<"$NWOUT1"; then
  pass "warns when no file carries the accessor"
else
  fail "warns when no file carries the accessor"
fi
if grep -q 'disclaimer wrap accessor not found' <<<"$NWOUT0"; then
  fail "PATCH_INDEX_WARN_ON_MISS=0 silences the miss warning"
else
  pass "PATCH_INDEX_WARN_ON_MISS=0 silences the miss warning"
fi

# 19.x shape (19.39161.7): the accessor is no longer adjacent to the builder,
# five workers carry only the builder, and index.pre.js plus every worker
# install a ChildProcess.prototype.spawn hook configured with
# `{helper:BUILDER(),bundle:...}` that would reroute script spawns through the
# helper below frame-fix-wrapper's interception. Only disclaimer-pass output
# is asserted on (other passes may warn about this minimal tree). Shapes
# verbatim from index.pre.js (builder Be / accessor DR) and
# pty-host/ptyHostWorker.js (builder v), identifiers rotated to contain `$`,
# literals mixed.
W19="$TMP/wrap19"
mkdir -p "$W19/pty-host"
echo '"use strict";' > "$W19/index.js"
W19PRE="$W19/index.pre.js"
W19PTY="$W19/pty-host/ptyHostWorker.js"
cat > "$W19PRE" <<'EOF'
"use strict";
process.resourcesPath="/opt/electron/resources";
var p$={default:require("path")};
function B$e(){{let e=p$.default.dirname(process.resourcesPath);return p$.default.join(e,"Helpers",`disclaimer`)}}var Ve=[4277009102,4277009103];
function K$e(e,t){globalThis.__helper=t.helper}
function oth(){return "/x"}
if(process.type===void 0)try{K$e({},{helper:B$e(),bundle:p$.default.resolve(process.resourcesPath,"../.."),isProgram:e=>!1})}catch{}
K$e({},{helper:oth(),bundle:"/"});var keep=globalThis.__helper;
K$e({},{helper:B$e(),bundle:p$.default.resolve(process.resourcesPath,"../..")});
function sb(){return process.binding("spawn_sync")}
function x(){return B$e()}
function tr(e){return e&&e.process&&e.process.spawnfile===B$e()}
var ER=80;function D$R(){return B$e()}var OR;
function M$R(e,t,n=D$R()){if(!n)return{cmd:e.cmd,args:e.args};return{cmd:n,args:["--",e.cmd,...e.args]}}
process.stdout.write(JSON.stringify({acc:D$R(),helper:globalThis.__helper,keep,direct:M$R({cmd:"git",args:["status"]}).cmd}));
EOF
cat > "$W19PTY" <<'EOF'
"use strict";
var c={default:require("path")};
function v$(){{let e=c.default.dirname(process.resourcesPath);return c.default.join(e,`Helpers`,"disclaimer")}}var y=[4277009102];
function w(e,t){globalThis.__h=t.helper}function sb(){return process.binding(`spawn_sync`)}
try{w({},{helper:v$(),bundle:c.default.resolve(process.resourcesPath,"../..")})}catch{}
EOF
W19OUT="$( ( source "$SHARED"; PATCH_INDEX_WARN_ON_MISS=1; patch_index_apply_all "$W19" ) 2>&1 )"
assert_grep "$W19PRE" 'function D\$R\(\)\{return process\.platform==="darwin"\?B\$e\(\):null\}' \
            "19.x non-adjacent accessor gated on darwin (\$ identifiers)"
assert_grep "$W19PRE" 'function B\$e\(\)\{\{let e=p\$\.default\.dirname\(process\.resourcesPath\);return p\$\.default\.join\(e,"Helpers",`disclaimer`\)\}\}' \
            "19.x double-brace builder itself left untouched"
refute_grep "$W19PRE" '\{helper:B\$e\(\),bundle:' "19.x spawn hook helper no longer calls the builder (main)"
assert_grep "$W19PRE" '\{helper:null,bundle:p\$\.default\.resolve' "19.x spawn hook helper nulled (main)"
assert_grep "$W19PTY" '\{helper:null,bundle:c\.default\.resolve' "builder-only worker: spawn hook helper nulled"
assert_grep "$W19PTY" 'function v\$\(\)\{\{let e=' "builder-only worker: builder left untouched"
assert_grep "$W19PRE" '\{helper:oth\(\),bundle:' "decoy hook config with another function left untouched"
assert_grep "$W19PRE" 'function x\(\)\{return B\$e\(\)\}' "decoy: accessor-shaped call of the builder with no wrap consumer left untouched"
assert_grep "$W19PRE" 'spawnfile===B\$e\(\)' "other builder call sites left untouched"
assert_parses "$W19PRE" "19.x main entry parses after the disclaimer pass"
assert_parses "$W19PTY" "19.x builder-only worker parses after the disclaimer pass"
if [[ "$HAVE_NODE" -eq 1 ]] && [[ "$(node -p process.platform)" == darwin ]]; then
  skip "off darwin runtime check (this host is darwin: the accessor keeps the wrap here by design)"
elif [[ "$HAVE_NODE" -eq 1 ]]; then
  W19RUN="$(node "$W19PRE" 2>&1)"
  if [[ "$W19RUN" == '{"acc":null,"helper":null,"keep":"/x","direct":"git"}' ]]; then
    pass "off darwin the accessor and the hook helper are null and the caller spawns directly"
  else
    fail "off darwin the accessor and the hook helper are null and the caller spawns directly (got: $W19RUN)"
  fi
else
  skip "off darwin runtime check (node not installed)"
fi
if grep -q 'Patching disclaimer wrap to darwin-only (index.pre.js)' <<<"$W19OUT" &&
   grep -q 'Patching disclaimer spawn hook off (pty-host/ptyHostWorker.js)' <<<"$W19OUT" &&
   grep -q 'disclaimer pass: 2 file(s) rewritten, 1 accessor(s), 3 spawn hook(s)' <<<"$W19OUT"; then
  pass "19.x run logs both files and the counts"
else
  fail "19.x run logs both files and the counts (got: $(grep -i disclaimer <<<"$W19OUT"))"
fi
if grep -qE 'WARNING.*disclaimer' <<<"$W19OUT"; then
  fail "no disclaimer WARNING on the 19.x first run (got: $(grep WARNING <<<"$W19OUT"))"
else
  pass "no disclaimer WARNING on the 19.x first run"
fi
cp "$W19PRE" "$TMP/w19-pre-before"; cp "$W19PTY" "$TMP/w19-pty-before"
W19OUT2="$( ( source "$SHARED"; PATCH_INDEX_WARN_ON_MISS=1; patch_index_apply_all "$W19" ) 2>&1 )"
if cmp -s "$W19PRE" "$TMP/w19-pre-before" && cmp -s "$W19PTY" "$TMP/w19-pty-before"; then
  pass "19.x second run leaves both files byte-identical"
else
  fail "19.x second run changed a file"
fi
if grep -q 'disclaimer' <<<"$W19OUT2"; then
  fail "19.x second run is silent (non-adjacent accessor recognised as already patched)"
else
  pass "19.x second run is silent (non-adjacent accessor recognised as already patched)"
fi
# Two candidate accessors of one builder: ambiguous, so refuse and warn.
WAMB="$TMP/wrap_amb"
mkdir -p "$WAMB"
echo '"use strict";' > "$WAMB/index.js"
cat > "$WAMB/index.pre.js" <<'EOF'
"use strict";
var p={default:require("path")};
function g(){{let e=p.default.dirname(process.resourcesPath);return p.default.join(e,"Helpers","disclaimer")}}
function a(){return g()}function b(){return g()}
function c(e,t=a()){if(!t)return e;return{cmd:t}}function d(e){let t=b();return t?{cmd:t,args:[e]}:e}
EOF
cp "$WAMB/index.pre.js" "$TMP/wamb-before"
WAMBOUT="$( ( source "$SHARED"; PATCH_INDEX_WARN_ON_MISS=1; patch_index_apply_all "$WAMB" ) 2>&1 )"
if cmp -s "$WAMB/index.pre.js" "$TMP/wamb-before" && grep -q 'candidate accessors of disclaimer builder g() -- ambiguous' <<<"$WAMBOUT"; then
  pass "two candidate accessors: file left unchanged with a WARNING"
else
  fail "two candidate accessors: file left unchanged with a WARNING"
fi

# A lone accessor-shaped function that calls a SHADOWING local of the
# builder's name is not the accessor: it has no wrap consumer. Builder names
# are one or two letters (19.x's fileIndexWorker builder is `m`), so this is
# the realistic false positive. The file must come out unchanged and still
# answer 42.
WSH="$TMP/wrap_shadow"
mkdir -p "$WSH/file-index-worker"
echo '"use strict";' > "$WSH/index.js"
WSHF="$WSH/file-index-worker/fileIndexWorker.js"
cat > "$WSHF" <<'EOF'
"use strict";
var d={default:require("path")};
function m(){{let e=d.default.dirname(process.resourcesPath);return d.default.join(e,"Helpers","disclaimer")}}
function outer(){function m(){return 42}function get(){return m()}return get()}
process.stdout.write(String(outer()));
EOF
cp "$WSHF" "$TMP/wsh-before"
( source "$SHARED"; PATCH_INDEX_WARN_ON_MISS=1; patch_index_apply_all "$WSH" ) >/dev/null 2>&1
if cmp -s "$WSHF" "$TMP/wsh-before"; then
  pass "sole accessor-shaped call of a shadowing local (no wrap consumer) left unchanged"
else
  fail "sole accessor-shaped call of a shadowing local (no wrap consumer) left unchanged (got: $(grep -o 'function get.\{0,60\}' "$WSHF"))"
fi
if [[ "$HAVE_NODE" -eq 1 ]]; then
  WSHRUN="$(node "$WSHF" 2>&1)"
  if [[ "$WSHRUN" == 42 ]]; then
    pass "the shadowing local still answers 42 after the pass"
  else
    fail "the shadowing local still answers 42 after the pass (got: $WSHRUN)"
  fi
else
  skip "the shadowing local still answers 42 after the pass (node not installed)"
fi

# A file that carries the builder and the spawn_sync hook but whose hook
# config no longer has the {helper:BUILDER(),bundle: shape must warn: the
# accessor rewrite alone would otherwise report success while the 19.x hook
# keeps rerouting script spawns.
WHM="$TMP/wrap_hookmiss"
mkdir -p "$WHM/pty-host"
echo '"use strict";' > "$WHM/index.js"
WHMF="$WHM/pty-host/ptyHostWorker.js"
cat > "$WHMF" <<'EOF'
"use strict";
var c={default:require("path")};
function v(){{let e=c.default.dirname(process.resourcesPath);return c.default.join(e,"Helpers","disclaimer")}}
function w(e,t){let s=process.binding("spawn_sync");return [s,t.helper]}
try{w({},{bundle:c.default.resolve(process.resourcesPath,"../.."),helper:v()})}catch{}
EOF
WHMOUT1="$( ( source "$SHARED"; PATCH_INDEX_WARN_ON_MISS=1; patch_index_apply_all "$WHM" ) 2>&1 )"
WHMOUT0="$( ( source "$SHARED"; PATCH_INDEX_WARN_ON_MISS=0; patch_index_apply_all "$WHM" ) 2>&1 )"
if grep -q "WARNING: $WHMF: disclaimer builder and spawn_sync hook present but no" <<<"$WHMOUT1"; then
  pass "spawn hook config in another shape: WARNING names the file"
else
  fail "spawn hook config in another shape: WARNING names the file (got: $(grep -i warning <<<"$WHMOUT1"))"
fi
if grep -q 'spawn_sync hook present' <<<"$WHMOUT0"; then
  fail "PATCH_INDEX_WARN_ON_MISS=0 silences the spawn hook miss warning"
else
  pass "PATCH_INDEX_WARN_ON_MISS=0 silences the spawn hook miss warning"
fi
if grep -q 'spawn_sync hook present' <<<"$W19OUT$W19OUT2"; then
  fail "no spawn hook miss warning on the 19.x fixtures (hook nulled / already nulled)"
else
  pass "no spawn hook miss warning on the 19.x fixtures (hook nulled / already nulled)"
fi

# A rewrite that fails node --check is dropped with a WARNING; under
# PATCH_INDEX_STRICT_SYNTAX=1 it must also fail patch_index_apply_all, as
# patch_index_verify_syntax does. The file is a worker (outside
# INDEX_TARGETS, so verify_syntax never sees it), and the accessor plus its
# consumer sit inside a string literal, so the inserted "darwin" breaks it.
WST="$TMP/wrap_strict"
mkdir -p "$WST/heavy-work-worker"
echo '"use strict";' > "$WST/index.js"
WSTF="$WST/heavy-work-worker/heavyWorkWorker.js"
cat > "$WSTF" <<'EOF'
"use strict";
var d={default:require("path")};
function m(){{let e=d.default.dirname(process.resourcesPath);return d.default.join(e,"Helpers","disclaimer")}}
var s="function A(){return m()}let t=A();return t?{cmd:t}:e";
EOF
cp "$WSTF" "$TMP/wst-before"
WSTOUT1="$( ( source "$SHARED"; PATCH_INDEX_WARN_ON_MISS=0; PATCH_INDEX_STRICT_SYNTAX=1; patch_index_apply_all "$WST" ) 2>&1 )"; WSTRC1=$?
WSTOUT0="$( ( source "$SHARED"; PATCH_INDEX_WARN_ON_MISS=0; PATCH_INDEX_STRICT_SYNTAX=0; patch_index_apply_all "$WST" ) 2>&1 )"; WSTRC0=$?
if [[ "$WSTRC1" -ne 0 ]] && cmp -s "$WSTF" "$TMP/wst-before" && grep -q 'fails node --check after the disclaimer wrap patch' <<<"$WSTOUT1"; then
  pass "strict mode: a disclaimer rewrite that fails node --check fails patch_index_apply_all"
else
  fail "strict mode: a disclaimer rewrite that fails node --check fails patch_index_apply_all (rc=$WSTRC1)"
fi
if [[ "$WSTRC0" -eq 0 ]] && cmp -s "$WSTF" "$TMP/wst-before" && grep -q 'fails node --check after the disclaimer wrap patch' <<<"$WSTOUT0"; then
  pass "default mode: the same failure warns, leaves the file, and returns 0"
else
  fail "default mode: the same failure warns, leaves the file, and returns 0 (rc=$WSTRC0)"
fi

# One file that cannot be written must not abort the pass for the others.
if [[ "$(id -u)" -eq 0 ]]; then
  skip "an unwritable file is skipped with a WARNING, the rest still patched (root writes through 0444)"
else
  WRO="$TMP/wrap_readonly"
  mkdir -p "$WRO/a-worker" "$WRO/b-worker"
  echo '"use strict";' > "$WRO/index.js"
  for _w in a b; do
    cat > "$WRO/$_w-worker/w.js" <<'EOF'
"use strict";
var d={default:require("path")};
function g(){{let e=d.default.dirname(process.resourcesPath);return d.default.join(e,"Helpers","disclaimer")}}function k(){return g()}
function s(e){let t=k();return t?{cmd:t,args:["--ports-only","--",e.cmd]}:e}
EOF
  done
  chmod 0444 "$WRO/a-worker/w.js"
  WROOUT="$( ( source "$SHARED"; PATCH_INDEX_WARN_ON_MISS=1; patch_index_apply_all "$WRO" ) 2>&1 )"
  chmod 0644 "$WRO/a-worker/w.js"
  if grep -q "WARNING: $WRO/a-worker/w.js: disclaimer pass skipped this file" <<<"$WROOUT" &&
     grep -q 'function k(){return process.platform==="darwin"?g():null}' "$WRO/b-worker/w.js"; then
    pass "an unwritable file is skipped with a WARNING, the rest still patched"
  else
    fail "an unwritable file is skipped with a WARNING, the rest still patched (got: $(grep -iE 'warning|error' <<<"$WROOUT" | head -3))"
  fi
fi

# The rewrite is checked in a temp file OUTSIDE the build tree, so the pass
# needs no write access to the file's directory (and a killed run leaves no
# stray .js there to be packed into the asar).
if [[ "$(id -u)" -eq 0 ]]; then
  skip "rewrite checked outside the build tree: works in a read-only directory (root ignores 0555)"
else
  WRD="$TMP/wrap_rodir"
  mkdir -p "$WRD/heavy-work-worker"
  echo '"use strict";' > "$WRD/index.js"
  cat > "$WRD/heavy-work-worker/w.js" <<'EOF'
"use strict";
var d={default:require("path")};
function g(){{let e=d.default.dirname(process.resourcesPath);return d.default.join(e,"Helpers","disclaimer")}}function k(){return g()}
function s(e){let t=k();return t?{cmd:t,args:["--ports-only","--",e.cmd]}:e}
EOF
  chmod 0555 "$WRD/heavy-work-worker"
  WRDOUT="$( ( source "$SHARED"; PATCH_INDEX_WARN_ON_MISS=1; patch_index_apply_all "$WRD" ) 2>&1 )"
  WRDLS="$(ls -A "$WRD/heavy-work-worker")"
  chmod 0755 "$WRD/heavy-work-worker"
  if grep -q 'function k(){return process.platform==="darwin"?g():null}' "$WRD/heavy-work-worker/w.js" && [[ "$WRDLS" == w.js ]]; then
    pass "rewrite checked outside the build tree: works in a read-only directory, nothing left beside the file"
  else
    fail "rewrite checked outside the build tree: works in a read-only directory, nothing left beside the file (dir: $WRDLS; $(grep -iE 'warning|error' <<<"$WRDOUT" | head -2))"
  fi
fi

# Without node the pass cannot run. The warning must name what that leaves
# broken (19.x's main-process spawn hook, too), and stay quiet on a tree the
# pass already rewrote, so a patched install does not warn on every launch.
# PATH holds only the tools patch_index_apply_all needs, without node.
NONODE="$TMP/nonode-bin"
mkdir -p "$NONODE"
for _t in find grep sort sed cp mv rm mktemp cat; do
  _p="$(command -v "$_t")" && ln -s "$_p" "$NONODE/$_t"
done
NNU="$TMP/wrap_nonode_unpatched"
mkdir -p "$NNU/pty-host"
echo '"use strict";' > "$NNU/index.js"
cp "$TMP/w19-pty-before" "$NNU/pty-host/ptyHostWorker.js" 2>/dev/null
sed -i 's/{helper:null,bundle:/{helper:v$(),bundle:/' "$NNU/pty-host/ptyHostWorker.js"
NNUOUT="$( ( source "$SHARED"; PATH="$NONODE"; PATCH_INDEX_WARN_ON_MISS=1; patch_index_apply_all "$NNU" ) 2>&1 )"
NNPOUT="$( ( source "$SHARED"; PATH="$NONODE"; PATCH_INDEX_WARN_ON_MISS=1; patch_index_apply_all "$W19" ) 2>&1 )"
if grep -q 'WARNING: node not found -- disclaimer pass skipped.*main-process spawn hook stays active' <<<"$NNUOUT"; then
  pass "without node: an unpatched tree warns, naming the 19.x main-process spawn hook"
else
  fail "without node: an unpatched tree warns, naming the 19.x main-process spawn hook (got: $(grep -i 'node not found' <<<"$NNUOUT"))"
fi
if grep -q 'node not found' <<<"$NNPOUT"; then
  fail "without node: an already-patched tree does not warn"
else
  pass "without node: an already-patched tree does not warn"
fi

# ---------------------------------------------------------------------------
section "10. claude-ui:// origin validators -> packaged semantics (19.x+)"
# ---------------------------------------------------------------------------
# Internal windows load claude-ui://bundle/...; two main-process validators
# accept that origin only when app.isPackaged===!0 and accept any localhost
# page when isPackaged===!1. This launcher runs unpackaged, so the pass drops
# the isPackaged condition from the claude-ui clause and the localhost clause
# entirely. Shapes verbatim from 19.39161.7 (jMe in the gate chunk, the
# LocalExecConsent validator `h`), identifiers rotated; the fixture is
# runnable, so the test checks the validators' answers, not just the text.
if grep -qF 'cowork-claude-ui-origin-patched' "$SHARED"; then
  pass "patch-index.sh carries the claude-ui origin pass"
else
  fail "patch-index.sh carries the claude-ui origin pass"
fi
CBUILD="$TMP/claudeui"
mkdir -p "$CBUILD"
echo '"use strict";' > "$CBUILD/index.js"
CCHUNK="$CBUILD/index.chunk-Cu1ui0ri.js"
cat > "$CCHUNK" <<'EOF'
"use strict";
var u$={app:{isPackaged:false}};
function j$e(e){if(!e.senderFrame||!e.senderFrame.url)return!1;let t;try{t=new URL(e.senderFrame.url)}catch{return!1}return e.senderFrame?.parent===null&&(t.hostname==="localhost"&&u$.app.isPackaged===!1||(t.origin==="null"||t.origin===null?`${t.protocol}//${t.host}`:t.origin)==="claude-ui://bundle"&&u$.app.isPackaged===!0||(t.origin==="null"||t.origin===null?`${t.protocol}//${t.host}`:t.origin)==="app://localhost")}
function h(e){let t=new URL(e.senderFrame.url);return e.senderFrame?.parent===null&&(t.hostname===`localhost`&&u$.app.isPackaged===!1||(t.origin==="null"||t.origin===null?`${t.protocol}//${t.host}`:t.origin)===`claude-ui://bundle`&&u$.app.isPackaged===!0)}
var decoy=u$.app.isPackaged===!0;
const f=(url,parent=null)=>({senderFrame:{url,parent}});
process.stdout.write(JSON.stringify([j$e(f("claude-ui://bundle/about/a.html")),j$e(f("http://localhost:3000/")),j$e(f("claude-ui://bundle/x",{})),j$e(f("https://evil.example/")),h(f("claude-ui://bundle/c.html")),h(f("http://localhost/"))]));
EOF
COUT="$( ( source "$SHARED"; PATCH_INDEX_WARN_ON_MISS=1; patch_index_apply_all "$CBUILD" ) 2>&1 )"
refute_grep "$CCHUNK" 'claude-ui://bundle.&&[A-Za-z0-9_$]+\.app\.isPackaged' "claude-ui clauses no longer depend on isPackaged (both quote styles)"
refute_grep "$CCHUNK" 'hostname===.localhost.&&' "localhost dev-mode clauses removed"
assert_grep "$CCHUNK" 'var decoy=u\$\.app\.isPackaged===!0' "unrelated isPackaged test left untouched"
assert_grep "$CCHUNK" 'cowork-claude-ui-origin-patched' "marker appended"
assert_parses "$CCHUNK" "chunk parses after the claude-ui origin pass"
if command -v node >/dev/null 2>&1; then
  CRES="$(node "$CCHUNK" 2>/dev/null)"
  if [ "$CRES" = '[true,false,false,false,true,false]' ]; then
    pass "validators: claude-ui top frame allowed; localhost, subframe, foreign origin refused"
  else
    fail "validators: claude-ui top frame allowed; localhost, subframe, foreign origin refused (got $CRES)"
  fi
else
  skip "validators answer correctly (node not found)"
fi
if echo "$COUT" | grep -q 'isPackaged validator not found'; then
  fail "no miss WARNING when the pass applied"
else
  pass "no miss WARNING when the pass applied"
fi
CSUM="$(md5sum "$CCHUNK")"
COUT2="$( ( source "$SHARED"; PATCH_INDEX_WARN_ON_MISS=1; patch_index_apply_all "$CBUILD" ) 2>&1 )"
if [ "$CSUM" = "$(md5sum "$CCHUNK")" ] && ! echo "$COUT2" | grep -qE 'claude-ui'; then
  pass "re-run is a silent no-op"
else
  fail "re-run is a silent no-op"
fi
CMISS="$TMP/claudeui-miss"; mkdir -p "$CMISS"
echo '"use strict";var x="claude-ui://bundle";' > "$CMISS/index.chunk-M1ss.js"
CMOUT="$( ( source "$SHARED"; PATCH_INDEX_WARN_ON_MISS=1; patch_index_apply_all "$CMISS" ) 2>&1 )"
if echo "$CMOUT" | grep -q 'claude-ui:// isPackaged validator not found'; then
  pass "warns when the scheme is present but no validator matched"
else
  fail "warns when the scheme is present but no validator matched"
fi

# The localhost clause's receiver can be a member chain (a.b.hostname). A
# class without `.` starts the match at the last identifier and leaves `a.!1`,
# which fails node --check, so the whole file was restored and the
# claude-ui clause stayed unpatched too.
CDOT="$TMP/claudeui-dotted"
mkdir -p "$CDOT"
echo '"use strict";' > "$CDOT/index.js"
CDOTF="$CDOT/index.chunk-D0tted0k.js"
cat > "$CDOTF" <<'EOF'
"use strict";
var u$={app:{isPackaged:false}};
function v(e){let r={u:new URL(e.senderFrame.url)};return e.senderFrame?.parent===null&&(r.u.hostname==="localhost"&&u$.app.isPackaged===!1||`${r.u.protocol}//${r.u.host}`==="claude-ui://bundle"&&u$.app.isPackaged===!0)}
const f=url=>({senderFrame:{url,parent:null}});
process.stdout.write(JSON.stringify([v(f("claude-ui://bundle/a.html")),v(f("http://localhost/"))]));
EOF
CDOTOUT="$( ( source "$SHARED"; PATCH_INDEX_WARN_ON_MISS=1; patch_index_apply_all "$CDOT" ) 2>&1 )"
refute_grep "$CDOTF" 'hostname===.localhost.' "dotted receiver: localhost clause removed whole"
refute_grep "$CDOTF" '[A-Za-z0-9_$]\.!1' "dotted receiver: no member access left dangling on !1"
refute_grep "$CDOTF" 'claude-ui://bundle.&&' "dotted receiver: claude-ui clause patched in the same file"
if grep -q 'claude-ui origin patch -- restored' <<<"$CDOTOUT"; then
  fail "dotted receiver: rewrite parses (no restore)"
else
  pass "dotted receiver: rewrite parses (no restore)"
fi
if [[ "$HAVE_NODE" -eq 1 ]]; then
  CDOTRES="$(node "$CDOTF" 2>/dev/null)"
  if [[ "$CDOTRES" == '[true,false]' ]]; then
    pass "dotted receiver: claude-ui allowed, localhost refused"
  else
    fail "dotted receiver: claude-ui allowed, localhost refused (got $CDOTRES)"
  fi
else
  skip "dotted receiver: claude-ui allowed, localhost refused (node not installed)"
fi

# A claude-ui rewrite that fails node --check is restored; under
# PATCH_INDEX_STRICT_SYNTAX=1 it must also fail patch_index_apply_all. The
# restored file parses, so patch_index_verify_syntax alone would pass it.
# `new X.hostname===...` parses before the rewrite and is `new !1` after it.
CSTR="$TMP/claudeui-strict"
mkdir -p "$CSTR"
echo '"use strict";' > "$CSTR/index.js"
CSTRF="$CSTR/index.chunk-Str1ct00.js"
cat > "$CSTRF" <<'EOF'
"use strict";
var u={app:{isPackaged:false}};
function h(t){return t==="claude-ui://bundle"&&u.app.isPackaged===!0}
function z(t){return new t.hostname==="localhost"&&u.app.isPackaged===!1}
EOF
cp "$CSTRF" "$TMP/cstr-before"
CSTROUT1="$( ( source "$SHARED"; PATCH_INDEX_WARN_ON_MISS=0; PATCH_INDEX_STRICT_SYNTAX=1; patch_index_apply_all "$CSTR" ) 2>&1 )"; CSTRRC1=$?
CSTROUT0="$( ( source "$SHARED"; PATCH_INDEX_WARN_ON_MISS=0; PATCH_INDEX_STRICT_SYNTAX=0; patch_index_apply_all "$CSTR" ) 2>&1 )"; CSTRRC0=$?
if [[ "$CSTRRC1" -ne 0 ]] && cmp -s "$CSTRF" "$TMP/cstr-before" && grep -q 'fails node --check after the claude-ui origin patch -- restored' <<<"$CSTROUT1"; then
  pass "strict mode: a claude-ui rewrite that fails node --check is restored and fails patch_index_apply_all"
else
  fail "strict mode: a claude-ui rewrite that fails node --check is restored and fails patch_index_apply_all (rc=$CSTRRC1)"
fi
if [[ "$CSTRRC0" -eq 0 ]] && cmp -s "$CSTRF" "$TMP/cstr-before"; then
  pass "default mode: the same failure is restored and returns 0"
else
  fail "default mode: the same failure is restored and returns 0 (rc=$CSTRRC0)"
fi
if find "$CSTR" -name '*cowork-cu-bak*' | grep -q .; then
  fail "no claude-ui backup file left in the build tree"
else
  pass "no claude-ui backup file left in the build tree"
fi

# ---------------------------------------------------------------------------
echo -e "\n${BOLD}Summary:${NC} ${GREEN}${PASS} passed${NC}, ${RED}${FAIL} failed${NC}, ${YELLOW}${SKIP} skipped${NC}"
[[ "$FAIL" -eq 0 ]]
