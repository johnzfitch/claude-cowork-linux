#!/bin/bash
#
# install.sh: npm tools that install cleanly but cannot run.
#
# `npm install -g electron @electron/asar` exits 0 on a Node.js neither of them
# supports. asar 4 then crashes on start, and electron 42+ (no postinstall
# hook) is left without its binary. The installer looked only for the commands,
# so it reported both as found and the install died later, or never launched.
#
# Hermetic: a fake npm prefix, node and asar. The functions are driven from a
# sourced install.sh, so the test tracks the shipped code.
#
#   ./tests/test-npm-tools.sh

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
assert_lacks() { # <haystack> <needle> <label>
  if [[ "$1" != *"$2"* ]]; then pass "$3"; else fail "$3 (found '$2' in: $1)"; fi
}

FAKE_BIN="$TMP/bin"
PKG="$TMP/lib/node_modules/electron"
mkdir -p "$TMP/home" "$FAKE_BIN" "$PKG"

# Fake node: answers --version, and "runs" electron's install.js by dropping a
# binary in place. FAKE_DOWNLOAD=fail stands in for no network or an old Node.
cat > "$FAKE_BIN/node" <<'EOF'
#!/bin/bash
case "$1" in
    --version) echo "${FAKE_NODE:-v22.12.0}" ;;
    */electron/install.js)
        [[ "${FAKE_DOWNLOAD:-ok}" == ok ]] || { echo "ERR_REQUIRE_ESM" >&2; exit 1; }
        mkdir -p "${1%/*}/dist"
        printf '#!/bin/sh\n' > "${1%/*}/dist/electron"
        chmod +x "${1%/*}/dist/electron" ;;
esac
EOF
cat > "$FAKE_BIN/asar" <<'EOF'
#!/bin/bash
[[ "${FAKE_ASAR:-ok}" == ok ]] && echo v4.3.4
EOF
printf '#!/usr/bin/env node\n' > "$PKG/cli.js"
chmod +x "$FAKE_BIN/node" "$FAKE_BIN/asar" "$PKG/cli.js"
ln -s "$PKG/cli.js" "$FAKE_BIN/electron"   # what npm -g does

export HOME="$TMP/home"
export PATH="$FAKE_BIN:$PATH"
unset CLAUDE_INSTALL_DIR ELECTRON_OVERRIDE_DIST_PATH
# shellcheck source=../install.sh
source "$REPO_ROOT/install.sh"
set +e   # install.sh turns on -e; assertions below must not abort the harness
trap 'cleanup; rm -rf "$TMP"' EXIT   # install.sh replaced our EXIT trap

plain() { sed 's/\x1b\[[0-9;]*m//g'; }
# die() exits, so run in a subshell; the exit status is the last line.
run_check() { { (set -e; ensure_npm_tools_run); echo "exit=$?"; } 2>&1 | plain; }

section "1. The Electron binary"
assert_eq "$(npm_electron_dir)" "$PKG" "electron's npm package is found through the command's symlink"
out="$(run_check)"
assert_has "$out" "exit=0" "binary missing: downloaded"
[[ -x "$PKG/dist/electron" ]] && pass "the binary is in place" || fail "no binary at $PKG/dist/electron"
out="$(FAKE_DOWNLOAD=fail run_check)"
assert_has "$out" "exit=0" "binary present: nothing to do"
assert_lacks "$out" "Downloading" "binary present: not downloaded again"

rm -rf "$PKG/dist"
out="$(FAKE_DOWNLOAD=fail FAKE_NODE=v20.18.1 run_check)"
assert_has "$out" "exit=1" "download fails: the installer stops"
assert_has "$out" "need Node.js 22.12 or newer, found v20.18.1" "old Node: the message says so"
out="$(FAKE_DOWNLOAD=fail FAKE_NODE=v24.1.0 run_check)"
assert_has "$out" "exit=1" "download fails on a current Node: the installer stops"
assert_lacks "$out" "Upgrade Node.js" "current Node: not blamed"
assert_has "$out" "node $PKG/install.js" "current Node: says how to retry"

section "2. asar"
out="$(FAKE_ASAR=broken FAKE_NODE=v18.19.1 run_check)"
assert_has "$out" "asar is installed but does not run" "asar crashes on start: the installer stops"
assert_has "$out" "found v18.19.1" "and names the Node version"

section "3. An electron that is not npm's is left alone"
rm -f "$FAKE_BIN/electron"
printf '#!/bin/sh\n' > "$FAKE_BIN/electron"; chmod +x "$FAKE_BIN/electron"
assert_eq "$(npm_electron_dir)" "" "system electron: no npm package"
assert_has "$(FAKE_DOWNLOAD=fail run_check)" "exit=0" "system electron: nothing to download"
rm -f "$FAKE_BIN/electron"; ln -s "$PKG/cli.js" "$FAKE_BIN/electron"
assert_eq "$(ELECTRON_OVERRIDE_DIST_PATH=/opt/e npm_electron_dir)" "" "ELECTRON_OVERRIDE_DIST_PATH: the user's own binary"

section "4. --doctor"
report="$(doctor 2>&1 | plain)"
assert_has "$report" "its binary was never downloaded" "missing binary reported"
report="$(FAKE_ASAR=broken doctor 2>&1 | plain)"
assert_has "$report" "asar: installed but does not run" "broken asar reported"
mkdir -p "$PKG/dist"; printf '#!/bin/sh\n' > "$PKG/dist/electron"; chmod +x "$PKG/dist/electron"
report="$(doctor 2>&1 | plain)"
assert_lacks "$report" "never downloaded" "binary present: no report"
assert_lacks "$report" "does not run" "working asar: no report"

section "5. A Linux node-pty for the built-in terminal"
PTY="$INSTALL_DIR/linux-app-extracted/node_modules/node-pty"
mkdir -p "$PTY/build/Release"
echo '{"version":"1.2.0-beta.18"}' > "$PTY/package.json"
run_pty() { # FAKE_PACK=ok|noprebuild|fail
    echo mach-o > "$PTY/build/Release/pty.node"
    (
        node() { [[ "$2" == process.arch ]] && echo x64 || echo 1.2.0-beta.18; }
        npm() {
            echo "$*" > "$TMP/npm-args"
            [[ "$FAKE_PACK" != fail ]] || return 1
            mkdir -p package/prebuilds/linux-x64
            [[ "$FAKE_PACK" == noprebuild ]] || echo elf > package/prebuilds/linux-x64/pty.node
            tar czf node-pty-1.2.0-beta.18.tgz package && rm -rf package
        }
        install_linux_pty 2>&1
    ) | plain
}
out="$(FAKE_PACK=ok run_pty)"
assert_eq "$(cat "$PTY/build/Release/pty.node")" "elf" "the Linux build replaces the Mach-O one"
assert_has "$(cat "$TMP/npm-args")" "node-pty@1.2.0-beta.18" "for the version in the bundle"
for mode in noprebuild fail; do
    out="$(FAKE_PACK=$mode run_pty)"
    assert_has "$out" "terminal will not start" "$mode: says so"
    assert_eq "$(cat "$PTY/build/Release/pty.node")" "mach-o" "$mode: nothing half-installed"
done
rm -rf "$PTY"
out="$(FAKE_PACK=ok install_linux_pty 2>&1)"; rc=$?
assert_eq "$rc:$out" "0:" "a bundle without node-pty is skipped"

echo -e "\n${BOLD}Summary:${NC} ${GREEN}${PASS} passed${NC}, ${RED}${FAIL} failed${NC}"
[[ "$FAIL" -eq 0 ]]
