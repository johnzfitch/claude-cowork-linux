#!/bin/bash
#
# PKGBUILD helper harness: the Helpers/disclaimer script and the icon step.
#
# What this file exists to keep true:
#
# 1. The AUR package's root-owned Helpers/disclaimer is fail-closed. Only a
#    call the in-process interception missed or REFUSED ever reaches it, so it
#    must not run what the exec-capability registry just blocked. It used to
#    `exec "$CMD" "$@"` for any command -- and took $1 as the command, so the
#    2.7032.0 shape `--pgroup -- <cli> ...` ran `exec --pgroup` (#195).
# 2. It still runs the Claude CLI for every argv shape the bundle uses, from
#    a fixed candidate list, never from the path the caller handed over.
# 3. package() installs the icon its desktop entry names (#195).
# 4. The recipe repoints every entry-point spelling the bundle has used, and
#    package() copes with a bundle that ships no resources/*.json (#209).
# 5. build() passes on a WARNING from enable-cowork.py even when it comes from
#    a file the sweep otherwise skips.
#
# Hermetic: the script is extracted from PKGBUILD itself and run with a temp
# HOME; no makepkg, no network.

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BOLD='\033[1m'
NC='\033[0m'

PASS=0
FAIL=0
SKIP=0

pass()    { echo -e "  ${GREEN}PASS${NC} $*"; PASS=$((PASS + 1)); }
fail()    { echo -e "  ${RED}FAIL${NC} $*"; FAIL=$((FAIL + 1)); }
skip()    { echo -e "  ${YELLOW}SKIP${NC} $*"; SKIP=$((SKIP + 1)); }
section() { echo -e "\n${BOLD}=== $* ===${NC}"; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

DISCLAIMER="$TMP/disclaimer"
awk '
  /Helpers\/disclaimer" <<'"'"'EOF'"'"'$/ { grab = 1; next }
  grab && /^EOF$/ { exit }
  grab { print }
' "$REPO_ROOT/PKGBUILD" > "$DISCLAIMER"
chmod +x "$DISCLAIMER"

# The script takes home from the password database, not $HOME. The cases
# below need a fake home, so they run a copy with only that line swapped for
# $HOME; the unswapped script is checked separately further down.
HOME_LINE='home=$(/usr/bin/getent passwd "$(/usr/bin/id -u)" | /usr/bin/cut -d: -f6)'
REAL_DISCLAIMER="$TMP/disclaimer.real"
cp "$DISCLAIMER" "$REAL_DISCLAIMER"
awk -v line="$HOME_LINE" '$0 == line { print "home=$HOME"; next } { print }' \
    "$REAL_DISCLAIMER" > "$DISCLAIMER"
chmod +x "$DISCLAIMER" "$REAL_DISCLAIMER"

section "Extraction"
if head -1 "$DISCLAIMER" | grep -q '^#!/bin/sh'; then
    pass "disclaimer script extracted from PKGBUILD"
else
    fail "could not extract the disclaimer heredoc from PKGBUILD"
    echo -e "\n${BOLD}${PASS} passed, ${FAIL} failed, ${SKIP} skipped${NC}"
    exit 1
fi
if command -v sh >/dev/null && sh -n "$DISCLAIMER"; then
    pass "script parses under sh -n"
else
    fail "script does not parse under sh -n"
fi

# A fake home whose ~/.local/bin/claude echoes its argv, one per line.
H="$TMP/home"
mkdir -p "$H/.local/bin"
cat > "$H/.local/bin/claude" <<'SH'
#!/bin/sh
echo "CLI-RAN"
for a in "$@"; do printf '[%s]\n' "$a"; done
SH
chmod +x "$H/.local/bin/claude"

# A Linux-runnable "claude" at a caller-chosen path. It must never be the one
# that runs: the caller names a CLI, the script picks which binary that is.
mkdir -p "$TMP/evil"
cat > "$TMP/evil/claude" <<'SH'
#!/bin/sh
echo "CALLER-PATH-RAN"
SH
chmod +x "$TMP/evil/claude"

MAC_CLI='/home/u/.config/Claude/claude-code/2.1.280/claude.app/Contents/MacOS/claude'

run() { HOME="$H" "$DISCLAIMER" "$@" 2>"$TMP/err"; }

section "The Claude CLI runs for every shape, args intact"
out="$(run --pgroup -- "$MAC_CLI" --output-format stream-json)"; rc=$?
[[ $rc -eq 0 && "$out" == $'CLI-RAN\n[--output-format]\n[stream-json]' ]] \
    && pass "--pgroup -- <cli> args (2.7032.0 shape)" \
    || fail "--pgroup shape: rc=$rc out=$out err=$(cat "$TMP/err")"

out="$(run --pgroup --mode=a/b:c -q -- "$MAC_CLI" -p)"; rc=$?
[[ $rc -eq 0 && "$out" == $'CLI-RAN\n[-p]' ]] \
    && pass "flags with =values (any characters after =), as isWrapperFlag allows" \
    || fail "flag=value shape: rc=$rc out=$out"

out="$(run -- "$MAC_CLI" -p hi)"; rc=$?
[[ $rc -eq 0 && "$out" == $'CLI-RAN\n[-p]\n[hi]' ]] \
    && pass "-- <cli> args (1.40609.0 shape)" \
    || fail "-- shape: rc=$rc out=$out"

out="$(run "$MAC_CLI" -p -- literal)"; rc=$?
[[ $rc -eq 0 && "$out" == $'CLI-RAN\n[-p]\n[--]\n[literal]' ]] \
    && pass "<cli> args with the command's own -- left alone (old shape)" \
    || fail "old shape: rc=$rc out=$out"

out="$(run --pgroup -- '/Applications/Claude.app/Contents/MacOS/Claude' 'arg with space')"; rc=$?
[[ $rc -eq 0 && "$out" == $'CLI-RAN\n[arg with space]' ]] \
    && pass "capitalised Claude.app/.../Claude, argument with a space" \
    || fail "capitalised path: rc=$rc out=$out"

out="$(run "$TMP/evil/claude")"; rc=$?
[[ "$out" != *CALLER-PATH-RAN* && "$out" == CLI-RAN* ]] \
    && pass "a runnable caller-supplied claude path is replaced, never executed" \
    || fail "caller path executed: out=$out"

section "Anything else is refused (fail closed)"
for argv in \
    "--pgroup -- /bin/echo PWNED" \
    "-- /bin/echo PWNED" \
    "/bin/echo PWNED" \
    "/bin/sh -c echo_PWNED" \
    "--pgroup $MAC_CLI" \
    "--cwd /tmp -- /bin/echo PWNED" \
    "--cwd /tmp -- $MAC_CLI" \
    "--bad/value -- $MAC_CLI" \
    "---x -- $MAC_CLI" \
    "- -- $MAC_CLI" \
    "-9 -- $MAC_CLI" \
    "--a.b -- $MAC_CLI" \
    "--" \
    "--pgroup --"; do
    # shellcheck disable=SC2086
    out="$(run $argv)"; rc=$?
    [[ $rc -eq 127 && "$out" != *PWNED* && "$out" != *CLI-RAN* ]] \
        && pass "refused: $argv" \
        || fail "not refused: $argv (rc=$rc out=$out)"
done
out="$(run)"; rc=$?
[[ $rc -eq 127 ]] && pass "refused: no arguments" || fail "no arguments: rc=$rc"
HOME="$H" "$DISCLAIMER" /bin/true >/dev/null 2>"$TMP/err"
if grep -q 'not admitted by the exec-capability registry' "$TMP/err"; then
    pass "refusal says why on stderr"
else
    fail "refusal gives no reason"
fi

section "A Mach-O CLI is never exec'd"
if [[ -e /usr/local/bin/claude || -e /usr/bin/claude ]]; then
    skip "a system claude exists here; cannot isolate the fallback list"
else
    H2="$TMP/home-macho"
    mkdir -p "$H2/.local/bin"
    printf '\xcf\xfa\xed\xfe\x07\x00\x00\x01' > "$H2/.local/bin/claude"
    chmod +x "$H2/.local/bin/claude"
    out="$(HOME="$H2" "$DISCLAIMER" -- "$MAC_CLI" 2>"$TMP/err")"; rc=$?
    [[ $rc -eq 127 ]] && grep -q 'no Linux Claude Code CLI' "$TMP/err" \
        && pass "executable Mach-O candidate skipped; exits 127 with a reason" \
        || fail "Mach-O handling: rc=$rc err=$(cat "$TMP/err")"
fi

section "The caller's environment does not choose what runs"
if grep -qxF "$HOME_LINE" "$REAL_DISCLAIMER" && ! grep -q '^home=\$HOME$' "$REAL_DISCLAIMER"; then
    pass "home comes from getent passwd, not \$HOME"
else
    fail "the script does not derive home from the password database"
fi
real_home="$(getent passwd "$(id -u)" | cut -d: -f6)"
if [[ -e "$real_home/.local/bin/claude" || -e "$real_home/.local/share/mise/shims/claude" \
      || -e "$real_home/.asdf/shims/claude" || -e /usr/local/bin/claude || -e /usr/bin/claude ]]; then
    skip "a real claude CLI exists for this user; not running the unswapped script"
else
    out="$(HOME="$H" "$REAL_DISCLAIMER" -- "$MAC_CLI" 2>/dev/null)"; rc=$?
    [[ $rc -eq 127 && "$out" != *CLI-RAN* ]] \
        && pass "a claude planted under an overridden \$HOME is not run" \
        || fail "overridden HOME chose the binary: rc=$rc out=$out"
fi
mkdir -p "$TMP/hostile-bin"
for tool in od tr cut id getent; do
    printf '#!/bin/sh\ntouch "%s/HIJACKED-%s"\n' "$TMP" "$tool" > "$TMP/hostile-bin/$tool"
    chmod +x "$TMP/hostile-bin/$tool"
done
PATH="$TMP/hostile-bin:$PATH" HOME="$H" "$DISCLAIMER" -- "$MAC_CLI" >/dev/null 2>&1
PATH="$TMP/hostile-bin:$PATH" HOME="$H" "$REAL_DISCLAIMER" -- "$MAC_CLI" >/dev/null 2>&1
if compgen -G "$TMP/HIJACKED-*" >/dev/null; then
    fail "a helper was taken from the caller's PATH: $(cd "$TMP" && ls HIJACKED-*)"
else
    pass "od/tr/cut/id/getent are never looked up on the caller's PATH"
fi

section "Icon: package() installs what the desktop entry names"
grep -q '^Icon=claude-cowork$' "$REPO_ROOT/PKGBUILD" \
    && pass "desktop entry names Icon=claude-cowork" \
    || fail "desktop entry no longer names Icon=claude-cowork"
grep -q 'extract-icns.py" *\\$' "$REPO_ROOT/PKGBUILD" \
    && grep -q '"\$_icns" "${pkgdir}/usr/share/icons/hicolor" claude-cowork' "$REPO_ROOT/PKGBUILD" \
    && pass "package() runs extract-icns.py into hicolor as claude-cowork" \
    || fail "package() does not install a claude-cowork icon"

# Drive the extractor with a synthetic .icns: two PNG members, one non-PNG.
python3 - "$TMP/test.icns" <<'PY'
import struct, sys
png = b'\x89PNG\r\n\x1a\n' + b'\x00' * 16
def chunk(t, payload): return t + struct.pack('>I', 8 + len(payload)) + payload
body = chunk(b'ic07', png) + chunk(b'ic10', png) + chunk(b'is32', b'\x01\x02\x03')
open(sys.argv[1], 'wb').write(b'icns' + struct.pack('>I', 8 + len(body)) + body)
PY
if python3 "$REPO_ROOT/nix/extract-icns.py" "$TMP/test.icns" "$TMP/hicolor" claude-cowork >/dev/null \
    && [[ -f "$TMP/hicolor/128x128/apps/claude-cowork.png" && -f "$TMP/hicolor/1024x1024/apps/claude-cowork.png" ]]; then
    pass "extractor writes <size>/apps/claude-cowork.png for each PNG member"
else
    fail "extractor did not write claude-cowork.png"
fi
python3 "$REPO_ROOT/nix/extract-icns.py" "$TMP/test.icns" "$TMP/hicolor2" >/dev/null \
    && [[ -f "$TMP/hicolor2/128x128/apps/claude.png" ]] \
    && pass "default name stays claude.png (Nix package)" \
    || fail "default icon name changed"
if python3 "$REPO_ROOT/nix/extract-icns.py" "$TMP/test.icns" "$TMP/hicolor3" ../escape >/dev/null 2>&1; then
    fail "an icon name with a path separator was accepted"
else
    pass "an icon name with a path separator is rejected"
fi

section "Entry point and resources on newer bundles (#209)"

# The asar entry-point rewrite, lifted out of PKGBUILD as written and run as a
# function of the package.json path.
ENTRY_FN="$TMP/entry.sh"
{
    echo 'repoint_main() {'
    echo '    local _pkgjson="$1"'
    awk '
      /# Repoint asar main/ { grab = 1 }
      /# Apply the main-process patch passes/ { exit }
      grab { print }
    ' "$REPO_ROOT/PKGBUILD"
    echo '}'
} > "$ENTRY_FN"
# shellcheck source=/dev/null
source "$ENTRY_FN"

for main in '.vite/build/index.pre.js' './.vite/build/index.pre.js' \
            '.vite/build/launcher.js' './.vite/build/launcher.js'; do
    printf '{\n  "name": "claude",\n  "main": "%s",\n  "version": "1"\n}\n' "$main" > "$TMP/package.json"
    if repoint_main "$TMP/package.json" >/dev/null 2>&1 \
        && grep -q '^  "main": "trampoline.js",$' "$TMP/package.json" \
        && grep -q '"version": "1"' "$TMP/package.json"; then
        pass "main $main is repointed at trampoline.js"
    else
        fail "main $main was not repointed: $(tr '\n' ' ' < "$TMP/package.json")"
    fi
done

# Whitespace around the colon is the packer's choice, not ours.
printf '{\n\t"main"\t:\t".vite/build/launcher.js"\n}\n' > "$TMP/package.json"
if repoint_main "$TMP/package.json" >/dev/null 2>&1 && grep -q '"main": "trampoline.js"' "$TMP/package.json"; then
    pass "a tab-separated main is repointed"
else
    fail "a tab-separated main was not repointed"
fi

echo '{"main": ".vite/build/boot.js"}' > "$TMP/package.json"
if repoint_main "$TMP/package.json" >/dev/null 2>&1; then
    fail "an unknown entry point let the build continue (the app would exit at startup)"
else
    pass "an unknown entry point fails the build"
fi

# package()'s resource install, lifted the same way, against a tree with no
# top-level *.json (18.x keeps its i18n inside the asar).
INSTALL_FN="$TMP/install-res.sh"
{
    echo 'install_resources() {'
    awk '
      /install -d "\$\{pkgdir\}\/usr\/lib\/claude-cowork\/resources\/i18n"/ { grab = 1 }
      /cowork-plugin-shim.sh"/ && /install -m755/ { exit }
      grab { print }
    ' "$REPO_ROOT/PKGBUILD"
    echo '}'
} > "$INSTALL_FN"
# shellcheck source=/dev/null
source "$INSTALL_FN"

# errexit is ignored inside an `if` condition, even in a subshell, so each run
# is a plain command and its status is tested afterwards. That is what makes a
# failing install in the middle of the block (the #209 abort) visible.
run_install_resources() {
    rm -rf "$pkgdir"
    ( set -e; install_resources ) >/dev/null 2>&1
}

srcdir="$TMP/src" pkgdir="$TMP/pkg"
mkdir -p "$srcdir/linux-app-extracted/resources/i18n"
echo '{}' > "$srcdir/linux-app-extracted/resources/i18n/en-US.json"
run_install_resources; rc=$?
if [[ $rc -eq 0 && -f "$pkgdir/usr/lib/claude-cowork/resources/i18n/en-US.json" ]]; then
    pass "package() copes with a bundle that ships no top-level resources/*.json"
else
    fail "package() aborts (rc=$rc) when resources/ holds no top-level *.json"
fi

echo '{}' > "$srcdir/linux-app-extracted/resources/en-US.json"
run_install_resources; rc=$?
if [[ $rc -eq 0 \
   && -f "$pkgdir/usr/lib/claude-cowork/resources/en-US.json" \
   && -f "$pkgdir/usr/lib/claude-cowork/resources/i18n/en-US.json" ]]; then
    pass "package() still installs the i18n JSONs older bundles ship"
else
    fail "package() no longer installs resources/*.json when present (rc=$rc)"
fi

rm -f "$srcdir/linux-app-extracted/resources/en-US.json" \
      "$srcdir/linux-app-extracted/resources/i18n/en-US.json"
run_install_resources; rc=$?
if [[ $rc -ne 0 ]]; then
    pass "package() fails when the bundle has no i18n JSON at all"
else
    fail "package() built a package with an empty resources/i18n"
fi
unset srcdir pkgdir

section "build() passes on warnings from files it skips"

# The enable-cowork.py loop, lifted as written. A file with no platform gate
# exits non-zero and its output is held back; a WARNING in it must still reach
# the person building. `python` is the name the recipe calls.
SWEEP_FN="$TMP/sweep.sh"
{
    echo 'sweep_targets() {'
    awk '
      /local _t _out _any_patched=""/ { grab = 1 }
      grab { print }
      grab && /^    done$/ { exit }
    ' "$REPO_ROOT/PKGBUILD"
    echo '}'
} > "$SWEEP_FN"
# shellcheck source=/dev/null
source "$SWEEP_FN"
python() { python3 "$@"; }

cat > "$TMP/nogate.js" <<'JS'
"use strict";
function Lk(e){return Bk(e,process.platform==="darwin"?/^\/(net|home|network|mnt)(\/|$)/:/^\/net(\/|$)/)}
function Bk(e,t){return t.test(e)}
JS
_repo="$REPO_ROOT" INDEX_TARGETS=("$TMP/nogate.js")
sweep_targets >"$TMP/sweep.out" 2>"$TMP/sweep.err"
if grep -q 'Skipped nogate.js' "$TMP/sweep.out" \
    && grep -q '^WARNING: .*not seen before: /mnt$' "$TMP/sweep.err" \
    && grep -q '^         in .*nogate\.js$' "$TMP/sweep.err"; then
    pass "a warning from a skipped file reaches stderr, with its detail lines"
else
    fail "a warning from a skipped file was swallowed: $(tr '\n' ' ' < "$TMP/sweep.err")"
fi
if grep -q 'Platform-gate\|no matching' "$TMP/sweep.err"; then
    fail "the skipped file's routine output leaked to stderr"
else
    pass "the skipped file's routine output stays held back"
fi
unset -f python
unset _repo INDEX_TARGETS

echo ""
echo -e "${BOLD}${PASS} passed, ${FAIL} failed, ${SKIP} skipped${NC}"
[[ $FAIL -eq 0 ]]
