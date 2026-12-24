#!/bin/bash
#
# install.sh --doctor: the device-bridge warnings.
#
# A claude.ai chat linked to this computer needs two things from this layer:
# folder discovery under /home (the #172 automount patch in enable-cowork.py)
# and the device_bash sandbox (stubs/cowork/bridge_sandbox.js: bubblewrap
# 0.10.0+ with user namespaces, Landlock, /usr/bin/python3). Without them the
# chat saw an empty home listing, or had every command refused, and nothing
# said so until the first call. The doctor now warns at startup. Warnings,
# not failures: the rest of the app works without either.
#
# Hermetic: fixture chunks, a fake bwrap and python, fake LSM files. The
# functions are driven from a sourced install.sh, so the test tracks the
# shipped code.
#
#   ./tests/test-doctor.sh

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

RED='\033[0;31m'; GREEN='\033[0;32m'; BOLD='\033[1m'; NC='\033[0m'
PASS=0; FAIL=0
pass() { echo -e "  ${GREEN}PASS${NC} $*"; PASS=$((PASS + 1)); }
fail() { echo -e "  ${RED}FAIL${NC} $*"; FAIL=$((FAIL + 1)); }
section() { echo -e "\n${BOLD}=== $* ===${NC}"; }

assert_eq() { # <got> <want> <label>
  if [[ "$1" == "$2" ]]; then pass "$3"; else fail "$3 (got '$1', want '$2')"; fi
}
assert_has() { # <haystack> <needle> <label>
  if [[ "$1" == *"$2"* ]]; then pass "$3"; else fail "$3 (no '$2' in: $1)"; fi
}

# ============================================================
# Fixtures
# ============================================================
FAKE_HOME="$TMP/home"
FAKE_BIN="$TMP/bin"
mkdir -p "$FAKE_HOME" "$FAKE_BIN"

# Fake bwrap. FAKE_BWRAP=fail answers like a bubblewrap too old for --bind-fd.
# Records its arguments so the probe's options can be checked.
cat > "$FAKE_BIN/bwrap" <<'EOF'
#!/bin/bash
printf '%s\n' "$@" > "${FAKE_BWRAP_LOG:-/dev/null}"
if [[ "${FAKE_BWRAP:-ok}" == fail ]]; then
    echo "bwrap: Unknown option --ro-bind-fd" >&2
    exit 1
fi
exit 0
EOF
# Fake python for the Landlock ABI question (not named python3, so the real
# one stays on PATH for enable-cowork.py below).
cat > "$FAKE_BIN/fake-python" <<'EOF'
#!/bin/sh
echo "${FAKE_LANDLOCK_ABI:-7}"
EOF
chmod +x "$FAKE_BIN/bwrap" "$FAKE_BIN/fake-python"

LSM_ON="$TMP/lsm-on";   echo "lockdown,capability,yama,selinux,bpf,landlock,ipe,ima,evm" > "$LSM_ON"
LSM_OFF="$TMP/lsm-off"; echo "lockdown,capability,yama,selinux,bpf" > "$LSM_OFF"

# Automount sites as the bundles ship them.
SITE_5X='function Lk(e){return Bk(e,process.platform==="darwin"?/^\/(net|home|network)(\/|$)/:/^\/net(\/|$)/)}'
SITE_1X='function Ce(e){let t=process.platform===`darwin`?/^\/(net|home)(\/|$)/:/^\/net(\/|$)/;return t.test(e)}'
GLOB_GUARD='function g(p){if(/^\/(net|home)\//i.test(p))throw new Error("network path")}'
make_build() { # <dir> <chunk text>
    mkdir -p "$1"
    printf '%s\n' "$2" > "$1/index.chunk-TEST.js"
    echo 'require("./index.chunk-TEST.js")' > "$1/index.js"
}

export HOME="$FAKE_HOME"
export PATH="$FAKE_BIN:$PATH"
# install.sh honours an exported CLAUDE_INSTALL_DIR; section 3 writes fixture
# files into $INSTALL_DIR, which must be the one under the fake home.
unset CLAUDE_INSTALL_DIR
# shellcheck source=../install.sh
source "$REPO_ROOT/install.sh"
# The doctor looks for bwrap where the app does (/usr/bin:/bin), not on PATH.
REAL_BRIDGE_SANDBOX_PATH="$BRIDGE_SANDBOX_PATH"
BRIDGE_SANDBOX_PATH="$FAKE_BIN:/usr/bin:/bin"
set +e   # install.sh turns on -e; assertions below must not abort the harness
trap 'cleanup; rm -rf "$TMP"' EXIT   # install.sh replaced our EXIT trap

# ============================================================
section "1. Automount patch state"
# ============================================================
make_build "$TMP/b5" "$SITE_5X"
assert_eq "$(automount_patch_state "$TMP/b5")" unpatched "5.x (net|home|network) site: unpatched"
make_build "$TMP/b1" "$SITE_1X"
assert_eq "$(automount_patch_state "$TMP/b1")" unpatched "1.x (net|home) site with backticks: unpatched"
make_build "$TMP/bg" "$GLOB_GUARD"
assert_eq "$(automount_patch_state "$TMP/bg")" absent "the Glob/Grep /home guard alone is not the automount rule"
make_build "$TMP/bn" 'let t=/^\/(net|network)(\/|$)/;'
assert_eq "$(automount_patch_state "$TMP/bn")" absent "an alternation without home is not flagged"

# O_NOFOLLOW_ANY, which Linux ignores: same three answers.
SITE_NOFOLLOW='let a=process.platform===`darwin`?536870912:n;'
make_build "$TMP/nf" "$SITE_NOFOLLOW"
assert_eq "$(nofollow_patch_state "$TMP/nf")" unpatched "macOS O_NOFOLLOW_ANY still selected: unpatched"
assert_eq "$(nofollow_patch_state "$TMP/b5")" absent "a build without the flag: absent"
if command -v python3 >/dev/null 2>&1; then
    python3 "$REPO_ROOT/enable-cowork.py" "$TMP/nf/index.chunk-TEST.js" --sweep >/dev/null 2>&1
    assert_eq "$(nofollow_patch_state "$TMP/nf")" patched "after enable-cowork.py: O_NOFOLLOW patched"
fi

# The real patcher flips it to patched (the 1.x shape: every patcher
# version matches it; the 5.x shape is covered in test-cowork-patch.sh).
if command -v python3 >/dev/null 2>&1; then
    python3 "$REPO_ROOT/enable-cowork.py" "$TMP/b1/index.chunk-TEST.js" --sweep >/dev/null 2>&1
    assert_eq "$(automount_patch_state "$TMP/b1")" patched "after enable-cowork.py: patched"
else
    pass "python3 missing: patcher round-trip skipped"
fi

# ============================================================
section "2. device_bash sandbox readiness"
# ============================================================
out=$(bridge_sandbox_problems "$LSM_ON" "$FAKE_BIN/fake-python")
assert_eq "$out" "" "bwrap probe passes, Landlock listed, python present: no problems"

FAKE_BWRAP_LOG="$TMP/bwrap-args" bridge_sandbox_problems "$LSM_ON" "$FAKE_BIN/fake-python" >/dev/null
args=" $(tr '\n' ' ' < "$TMP/bwrap-args")"
for opt in --unshare-user --disable-userns --size --tmpfs --ro-bind-fd --remount-ro --perms; do
    assert_has "$args" " $opt " "the probe uses $opt, like a real call"
done
# The module's probe must not need an option the doctor doesn't try.
for opt in --unshare-user --disable-userns --size --ro-bind-fd --remount-ro --perms; do
    if grep -q -- "'$opt'" "$REPO_ROOT/stubs/cowork/bridge_sandbox.js"; then
        pass "bridge_sandbox.js uses $opt and the doctor probes it"
    else
        fail "bridge_sandbox.js no longer uses $opt: update bridge_bwrap_probe in install.sh"
    fi
done

out=$(FAKE_BWRAP=fail bridge_sandbox_problems "$LSM_ON" "$FAKE_BIN/fake-python")
assert_has "$out" "Unknown option --ro-bind-fd" "a failing probe reports bwrap's own message"
assert_has "$out" "0.10.0" "and the version it needs"

NOBWRAP_BIN="$TMP/nobwrap"; mkdir -p "$NOBWRAP_BIN"
out=$(BRIDGE_SANDBOX_PATH="$NOBWRAP_BIN" bridge_sandbox_problems "$LSM_ON" "$FAKE_BIN/fake-python")
assert_eq "$out" "bubblewrap (bwrap) is not installed in $NOBWRAP_BIN" "no bwrap: says so"
# A bwrap on the caller's PATH alone (the fake one is) is not one the app finds.
out=$(BRIDGE_SANDBOX_PATH="$NOBWRAP_BIN" PATH="$FAKE_BIN:$PATH" bridge_sandbox_problems "$LSM_ON" "$FAKE_BIN/fake-python")
assert_has "$out" "bubblewrap (bwrap) is not installed" "bwrap only on the caller's PATH: not counted"
assert_eq "$REAL_BRIDGE_SANDBOX_PATH" "/usr/bin:/bin" "the doctor searches /usr/bin:/bin"
if grep -q "env: { PATH: '$REAL_BRIDGE_SANDBOX_PATH' }" "$REPO_ROOT/stubs/cowork/bridge_sandbox.js"; then
    pass "bridge_sandbox.js starts bwrap with the same PATH"
else
    fail "bridge_sandbox.js no longer starts bwrap with PATH=$REAL_BRIDGE_SANDBOX_PATH: update BRIDGE_SANDBOX_PATH in install.sh"
fi

out=$(bridge_sandbox_problems "$LSM_ON" "$TMP/no/python3")
assert_has "$out" "$TMP/no/python3 is missing" "missing python3 is reported"

out=$(bridge_sandbox_problems "$LSM_OFF" "$FAKE_BIN/fake-python")
assert_has "$out" "Landlock is not active" "Landlock missing from the LSM list is reported"

out=$(FAKE_LANDLOCK_ABI=1 bridge_sandbox_problems "$LSM_ON" "$FAKE_BIN/fake-python")
assert_has "$out" "Landlock here is ABI 1, and a read-write folder needs ABI 2" "Landlock ABI 1 is reported as too old"
out=$(FAKE_LANDLOCK_ABI=2 bridge_sandbox_problems "$LSM_ON" "$FAKE_BIN/fake-python")
assert_eq "$out" "" "Landlock ABI 2 is enough"

out=$(bridge_sandbox_problems "$TMP/no-securityfs/lsm" "$FAKE_BIN/fake-python")
assert_eq "$out" "" "no securityfs: the kernel's Landlock ABI answer is enough"
out=$(FAKE_LANDLOCK_ABI=0 bridge_sandbox_problems "$TMP/no-securityfs/lsm" "$FAKE_BIN/fake-python")
assert_has "$out" "can't tell whether Landlock is active" "no securityfs and no ABI: says it can't tell"

# ============================================================
section "3. doctor() shows both as warnings"
# ============================================================
mkdir -p "$INSTALL_DIR/linux-app-extracted"
make_build "$INSTALL_DIR/linux-app-extracted/.vite/build" "$SITE_5X"
# Colours stripped: the doctor prints "[WARN]" in yellow.
plain() { sed 's/\x1b\[[0-9;]*m//g'; }
report=$(FAKE_BWRAP=fail doctor 2>&1 | plain)
assert_has "$report" "[WARN] Automount patch: not applied" "unpatched automount site: a warning"
assert_has "$report" "[WARN] device_bash sandbox: can't run here" "sandbox probe failing: a warning"
if grep -qE '\[ERROR\].*(Automount|device_bash)' <<< "$report"; then
    fail "the bridge checks must warn, not fail"
else
    pass "neither bridge check is reported as a failure"
fi
printf '%s\n' "$SITE_NOFOLLOW" > "$INSTALL_DIR/linux-app-extracted/.vite/build/index.chunk-TEST.js"
report=$(FAKE_BWRAP=fail doctor 2>&1 | plain)
assert_has "$report" "[WARN] O_NOFOLLOW patch: not applied" "O_NOFOLLOW_ANY still in the bundle: a warning"
printf '%s\n' "$SITE_5X" '/*cowork-automount-patched*/' > "$INSTALL_DIR/linux-app-extracted/.vite/build/index.chunk-TEST.js"
report=$(FAKE_BWRAP=fail doctor 2>&1 | plain)
assert_has "$report" "[OK] Automount patch: applied" "marker present: reported applied"

# ============================================================
section "4. Claude binary found only on PATH"
# ============================================================
# nvm, volta and custom prefixes put claude where no fixed path looks. The
# doctor uses the same PATH fallback as the runtime resolver. A host with
# claude at a fixed absolute path finds that first, so it cannot test this.
fixed_claude=""
for p in /usr/local/bin/claude /usr/bin/claude /snap/bin/claude /home/linuxbrew/.linuxbrew/bin/claude; do
    [[ -x "$p" ]] && { fixed_claude="$p"; break; }
done
if [[ -n "$fixed_claude" ]]; then
    pass "host has $fixed_claude: PATH fallback not exercised"
else
    printf '#!/bin/sh\nexit 0\n' > "$FAKE_BIN/claude"
    chmod +x "$FAKE_BIN/claude"
    report=$(FAKE_BWRAP=fail doctor 2>&1 | plain)
    assert_has "$report" "[OK] Claude binary: $FAKE_BIN/claude" "claude only on PATH: found"
    rm -f "$FAKE_BIN/claude"
fi

# ============================================================
section "5. openSUSE: 7-Zip package name and notify-send"
# ============================================================
# Tumbleweed and Slowroll package 7-Zip as "7zip", Leap only as "p7zip".
# A fake zypper answers the exact-name search the way each release would.
printf '#!/bin/sh\nexit 0\n' > "$FAKE_BIN/zypper"
chmod +x "$FAKE_BIN/zypper"
assert_eq "$(pkg_for_cmd zypper 7z)" "7zip" "zypper finds 7zip: Tumbleweed package name"
printf '#!/bin/sh\nexit 104\n' > "$FAKE_BIN/zypper"
assert_eq "$(pkg_for_cmd zypper 7z)" "p7zip" "zypper has no 7zip (Leap): p7zip"
rm -f "$FAKE_BIN/zypper"
assert_eq "$(pkg_for_cmd apt 7z)" "p7zip-full" "other package managers are unchanged"

# Install hints must be commands that work on the distro they are shown on.
hint_on() { ( eval "detect_pkg_manager() { echo '$1'; }"; install_hint notify-send ); }
assert_eq "$(hint_on apt)" "sudo apt install libnotify-bin" "install hint: apt"
assert_eq "$(hint_on pacman)" "sudo pacman -S libnotify" "install hint: pacman"
assert_eq "$(hint_on dnf)" "sudo dnf install libnotify" "install hint: dnf"
assert_eq "$(hint_on zypper)" "sudo zypper install libnotify-tools" "install hint: zypper"
assert_eq "$(hint_on unknown)" "the libnotify package" "install hint: no known package manager"

# notify-send is optional: a missing one is a warning naming the package.
if command -v notify-send >/dev/null 2>&1; then
    report=$(FAKE_BWRAP=fail doctor 2>&1 | plain)
    assert_has "$report" "[OK] notify-send:" "notify-send present: reported OK"
else
    report=$(FAKE_BWRAP=fail doctor 2>&1 | plain)
    assert_has "$report" "[WARN] notify-send: not found" "notify-send missing: a warning"
fi

# ============================================================
echo -e "\n${BOLD}Summary:${NC} ${GREEN}${PASS} passed${NC}, ${RED}${FAIL} failed${NC}"
[[ "$FAIL" -eq 0 ]]
