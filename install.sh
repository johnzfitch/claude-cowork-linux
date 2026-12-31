#!/bin/bash
#
# Claude Desktop for Linux - Installer
#
# Usage: ./install.sh [--force] [path/to/Claude.dmg|zip]   (--help for all options)
#        curl -fsSL https://raw.githubusercontent.com/johnzfitch/claude-cowork-linux/master/install.sh | bash
#
# This script:
#   1. Checks/installs dependencies (git, 7z, node, electron, asar)
#   2. Clones the claude-cowork-linux repo
#   3. Extracts Claude Desktop from a macOS archive (DMG or ZIP)
#   4. Creates ~/.local/bin/claude-desktop launcher
#   5. Creates desktop entry
#
# Everything installs to user-local paths. Sudo is only used if system
# packages (7z, node, etc.) need to be installed via your package manager.
#
# License: MIT
# Source: https://github.com/johnzfitch/claude-cowork-linux

set -euo pipefail

# ============================================================
# Configuration
# ============================================================

VERSION="5.4.0"
# Overridable so a fork/branch (or a local checkout) can be installed and tested
# without editing this script. CLAUDE_REPO_REF is passed to `git clone --branch`.
REPO_URL="${CLAUDE_REPO_URL:-https://github.com/johnzfitch/claude-cowork-linux.git}"
REPO_REF="${CLAUDE_REPO_REF:-}"
INSTALL_DIR="${CLAUDE_INSTALL_DIR:-$HOME/.local/share/claude-desktop}"
INSTALL_FORCE=0

# Minimum expected archive size (100MB) — applies to both DMG and ZIP
MIN_ARCHIVE_SIZE=100000000

# Temp directory (cleaned up on exit)
WORK_DIR=$(mktemp -d)
# extract_archive() stages the new tree beside the live one and swaps at the
# end; these track the two transient dirs so a die() anywhere in between
# cannot strand them -- or worse, exit with the app moved aside and nothing
# in its place.
STAGING_DIR=""
OLD_TREE_DIR=""
cleanup() {
    rm -rf "$WORK_DIR" 2>/dev/null || true
    if [[ -n "$STAGING_DIR" ]]; then
        rm -rf "$STAGING_DIR" 2>/dev/null || true
    fi
    # A failure between the two mvs of the swap leaves the app at *.old.$$
    # with nothing at the live path -- put it back.
    if [[ -n "$OLD_TREE_DIR" && -d "$OLD_TREE_DIR" && ! -d "$INSTALL_DIR/linux-app-extracted" ]]; then
        mv "$OLD_TREE_DIR" "$INSTALL_DIR/linux-app-extracted" 2>/dev/null || true
    fi
}
# INT/TERM must exit after cleaning up. A bare `trap cleanup INT` returns to
# the script: an interrupt after `asar extract` deleted the staging dir, the
# next mkdir -p recreated it empty, and the swap installed that empty tree
# over the working one and reported success.
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

# ============================================================
# Utility Functions
# ============================================================

log_info() { echo -e "${BLUE}[INFO]${NC} $*"; }
log_success() { echo -e "${GREEN}[OK]${NC} $*"; }
log_warn() { echo -e "${YELLOW}[WARN]${NC} $*"; }
log_error() { echo -e "${RED}[ERROR]${NC} $*" >&2; }
die() { log_error "$@"; exit 1; }
command_exists() { command -v "$1" >/dev/null 2>&1; }

confirm_destructive_removal() {
    local target="$1"
    local reason="$2"

    [[ -e "$target" ]] || return 0
    log_info "$reason Replacing..."
}

format_size() {
    local size=$1
    local units=("B" "KB" "MB" "GB")
    local unit=0
    local num=$size
    while (( num > 1024 && unit < 3 )); do
        num=$((num / 1024))
        unit=$((unit + 1))
    done
    echo "${num}${units[$unit]}"
}

detect_pkg_manager() {
    if command_exists apt-get; then echo "apt"
    elif command_exists pacman; then echo "pacman"
    elif command_exists dnf; then echo "dnf"
    elif command_exists zypper; then echo "zypper"
    elif command_exists nix-env; then echo "nix"
    else echo "unknown"; fi
}

# Map a required command to its package name for the active package manager.
pkg_for_cmd() {
    local mgr="$1" cmd="$2"
    case "$mgr:$cmd" in
        apt:7z) echo "p7zip-full" ;;
        pacman:7z|dnf:7z|nix:7z) echo "p7zip" ;;
        zypper:7z)
            # Tumbleweed/Slowroll ship "7zip"; Leap only has "p7zip"
            if zypper --non-interactive search -x 7zip >/dev/null 2>&1; then
                echo "7zip"
            else
                echo "p7zip"
            fi
            ;;
        *:bwrap) echo "bubblewrap" ;;
        apt:notify-send) echo "libnotify-bin" ;;
        zypper:notify-send) echo "libnotify-tools" ;;
        *:notify-send) echo "libnotify" ;;
        zypper:node) echo "nodejs-default" ;;
        *:node) echo "nodejs" ;;
        nix:npm) echo "nodejs" ;;   # nixpkgs bundles npm with nodejs
        *) echo "$cmd" ;;   # git, npm, curl, zstd map 1:1
    esac
}

# The command that installs a tool here, for messages. Never run by the script.
install_hint() {
    local mgr pkg
    mgr=$(detect_pkg_manager)
    pkg=$(pkg_for_cmd "$mgr" "$1")
    case "$mgr" in
        apt|dnf|zypper) echo "sudo $mgr install $pkg" ;;
        pacman) echo "sudo pacman -S $pkg" ;;
        *) echo "the $pkg package" ;;
    esac
}

is_wsl() {
    # WSL1/WSL2 kernels identify themselves in /proc/version
    # (e.g. "...-microsoft-standard-WSL2"). Optional arg for testing.
    local f="${1:-/proc/version}"
    grep -qi microsoft "$f" 2>/dev/null
}

# ============================================================
# Compatibility helpers (COMPAT.md)
# ============================================================
#
# install.sh and the launcher grep machine-readable lines from
# COMPAT.md to find the last tested asar version. The user chooses
# whether to install a newer (untested) version when prompted.

compat_read_last_tested() {
    # Reads LAST_TESTED_ASAR_VERSION from the given COMPAT.md (or the
    # one next to this script if no argument given). Falls back to a
    # baked-in default if the file is missing.
    local compat_file="${1:-}"
    if [[ -z "$compat_file" ]]; then
        compat_file="$(dirname "$0")/COMPAT.md"
    fi
    if [[ -f "$compat_file" ]]; then
        local value
        value=$(grep -oE '^<!-- LAST_TESTED_ASAR_VERSION=[^[:space:]]+ -->$' "$compat_file" \
            | head -1 | sed -E 's/.*=([^[:space:]]+) -->/\1/')
        if [[ -n "$value" ]]; then
            printf '%s' "$value"
            return 0
        fi
    fi
    # Baked-in fallback so a malformed/missing COMPAT.md never blocks install.
    printf '1.6259.1'
}

compat_read_pin() {
    # compat_read_pin <version> <url|sha256> [compat_file]
    #
    # Reads one cell out of the "Pinning a tested version" table in COMPAT.md:
    # the Anthropic CDN URL, or the recorded SHA-256, for <version>. Prints
    # nothing and returns 1 when the version has no row yet, or when the cell
    # is still the `<pending>` placeholder.
    #
    # The CDN URL embeds a per-release hash, so it cannot be derived from the
    # version number -- it only exists if someone recorded it. Reading the
    # table here means the installer can print the real URL instead of telling
    # the user to go find it (issue #165).
    local version="$1" field="$2" compat_file="${3:-}"
    [[ -n "$version" ]] || return 1

    # Resolve the column explicitly: treating "anything that isn't sha256" as
    # the URL would turn a caller typo into a plausible-looking wrong answer,
    # which is the one failure mode this whole helper exists to avoid.
    local col
    case "$field" in
        url)    col=3 ;;
        sha256) col=4 ;;
        *)      printf 'compat_read_pin: unknown field %s (want url|sha256)\n' "${field:-<empty>}" >&2
                return 2 ;;
    esac

    if [[ -z "$compat_file" ]]; then
        compat_file="$(dirname "$0")/COMPAT.md"
    fi
    [[ -f "$compat_file" ]] || return 1

    local value
    value=$(awk -F'|' -v want="$version" -v col="$col" '
        /^\|/ {
            key = $2
            gsub(/[[:space:]`]/, "", key)
            if (key != want) next
            if (NF <= 3) next
            url = $3
            gsub(/[[:space:]`]/, "", url)
            # Both tables in COMPAT.md are keyed by version, so match on the
            # shape of the row rather than its position: only the pinning
            # table carries a URL in column 3 (the status table has [OK] and
            # a date there).
            if (url !~ /^https?:\/\//) next
            if (col == 3) { print url; exit }
            if (NF <= 4) next
            cell = $4
            gsub(/[[:space:]`]/, "", cell)
            # `<pending>` (or any other placeholder) is not a usable value.
            if (cell == "" || substr(cell, 1, 1) == "<") next
            print cell
            exit
        }' "$compat_file")

    [[ -n "$value" ]] || return 1
    printf '%s' "$value"
}

compat_version_is_newer() {
    # Returns 0 (true) if $1 > $2 by semver-ish ordering (sort -V).
    # Returns 1 otherwise (equal or older).
    local a="$1" b="$2"
    [[ -z "$a" || -z "$b" ]] && return 1
    [[ "$a" == "$b" ]] && return 1
    local newer
    newer=$(printf '%s\n%s\n' "$a" "$b" | sort -V | tail -n1)
    [[ "$newer" == "$a" ]]
}

# ============================================================
# Step 1: Dependencies
# ============================================================

install_dependencies() {
    log_info "Checking dependencies..."

    local pkg_manager
    pkg_manager=$(detect_pkg_manager)
    local missing=()

    # curl + zstd are required by the in-app SDK download (vm.installSdk in the
    # claude-swift stub fetches claude.zst from the CDN and decompresses it into
    # the claude-code-vm root). Without them the SDK binary never lands and
    # cowork sessions fail to spawn -- see issue #132.
    for cmd in git 7z node npm bwrap curl zstd; do
        if ! command_exists "$cmd"; then
            missing+=("$cmd")
        fi
    done

    # Only install packages for commands that are actually missing, and install
    # them one at a time on apt: a single conflicting package (e.g. distro npm
    # vs NodeSource nodejs, issue #136) must not abort the whole transaction
    # and leave zstd/curl/etc. uninstalled. The verify loop below remains the
    # hard gate.
    if [[ ${#missing[@]} -gt 0 ]]; then
        log_info "Missing commands: ${missing[*]}"
        local pkgs=() failed=() seen=" " c p
        for c in "${missing[@]}"; do
            p="$(pkg_for_cmd "$pkg_manager" "$c")"
            # Dedupe: several commands can map to one package (nix node+npm)
            case "$seen" in *" $p "*) continue ;; esac
            seen+="$p "
            pkgs+=("$p")
        done
        case "$pkg_manager" in
            apt)
                sudo apt-get update -qq || log_warn "apt-get update failed; trying install anyway"
                for p in "${pkgs[@]}"; do
                    sudo apt-get install -y "$p" || failed+=("$p")
                done
                ;;
            pacman) sudo pacman -S --noconfirm --needed "${pkgs[@]}" || failed+=("${pkgs[@]}") ;;
            dnf)    sudo dnf install -y "${pkgs[@]}" || failed+=("${pkgs[@]}") ;;
            zypper) sudo zypper install -y "${pkgs[@]}" || failed+=("${pkgs[@]}") ;;
            nix)    for p in "${pkgs[@]}"; do nix-env -iA "nixpkgs.$p" || failed+=("$p"); done ;;
            *)      die "Unknown package manager. Install manually: ${pkgs[*]}" ;;
        esac
        if [[ ${#failed[@]} -gt 0 ]]; then
            log_warn "Could not install: ${failed[*]}"
            case " ${failed[*]} " in
                *" npm "*|*" nodejs "*)
                    log_warn "If Node.js came from NodeSource, the distro nodejs/npm packages conflict with it."
                    log_warn "NodeSource's nodejs already bundles npm -- reinstall it or enable corepack instead."
                    ;;
            esac
        fi
    fi

    # Install npm packages to user prefix
    local npm_prefix="$HOME/.local"
    mkdir -p "$npm_prefix"
    npm config set prefix "$npm_prefix" 2>/dev/null || true
    export PATH="$npm_prefix/bin:$PATH"

    if ! command_exists asar; then
        log_info "Installing @electron/asar..."
        npm install --silent -g --prefix="$npm_prefix" @electron/asar || die "Failed to install asar"
    fi

    if ! command_exists electron; then
        log_info "Installing electron..."
        npm install --silent -g --prefix="$npm_prefix" electron || die "Failed to install electron"
    fi

    install_electron_runtime_libs

    # Verify
    for cmd in git 7z node npm asar electron bwrap curl zstd; do
        if command_exists "$cmd"; then
            log_success "Found: $cmd"
        else
            die "Missing: $cmd"
        fi
    done
    ensure_npm_tools_run

    local node_version
    node_version=$(node --version | sed 's/v//' | cut -d. -f1)
    if [[ "$node_version" -lt 18 ]]; then
        if [[ "$(detect_pkg_manager)" == "zypper" ]]; then
            log_info "openSUSE Leap packages a newer Node.js: sudo zypper install nodejs22 npm22"
        fi
        die "Node.js 18+ required, found v$node_version"
    fi
    log_success "Node.js version OK (v$node_version)"
}

# The npm package the `electron` command runs from. Empty for a system,
# AppImage or Nix electron, and when the user points Electron elsewhere.
npm_electron_dir() {
    [[ -z "${ELECTRON_OVERRIDE_DIST_PATH:-}" ]] || return 0
    local cli
    cli="$(command -v electron 2>/dev/null)" || return 0
    cli="$(readlink -f "$cli" 2>/dev/null)" || return 0
    [[ "$cli" != */electron/cli.js ]] || dirname "$cli"
}

# npm installs both of these without complaint on a Node.js they do not support:
#  - asar 4 needs Node 22.12 and crashes on start under Node 18, which is what
#    Ubuntu 24.04 and Debian 12 package;
#  - electron 42+ has no postinstall hook, so npm leaves the package without its
#    binary. Electron would fetch it on first launch, from a desktop icon, where
#    nobody sees a 100 MB download or its failure (also Node 22.12+).
# So check that they work, not just that the commands exist.
ensure_npm_tools_run() {
    local node_version hint=""
    node_version="$(node --version)"
    if ! printf '22.12.0\n%s\n' "${node_version#v}" | sort -V -C; then
        hint=" Current asar and Electron releases need Node.js 22.12 or newer, found $node_version. Upgrade Node.js, then re-run this installer."
    fi

    asar --version >/dev/null 2>&1 \
        || die "asar is installed but does not run.${hint:- Run 'asar --version' to see why.}"

    local electron_dir
    electron_dir="$(npm_electron_dir)"
    if [[ -n "$electron_dir" && ! -x "$electron_dir/dist/electron" ]]; then
        log_info "Downloading the Electron binary..."
        node "$electron_dir/install.js" || true
        [[ -x "$electron_dir/dist/electron" ]] \
            || die "Could not download the Electron binary.${hint:- See the error above, then retry with: node $electron_dir/install.js}"
        log_success "Electron binary downloaded"
    fi
}

# The Electron version Anthropic ships with this build, read from the archive's
# own framework. Recorded at extraction, since the framework itself is not kept.
record_bundled_electron() {
    local claude_app="$1"
    local plist="$claude_app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/Info.plist"
    local record="$INSTALL_DIR/.bundled-electron-version" version=""
    if [[ -f "$plist" ]]; then
        version="$(tr -d '\n' < "$plist" \
            | sed -nE 's|.*<key>CFBundleVersion</key>[[:space:]]*<string>([0-9][0-9.]*)</string>.*|\1|p')" || version=""
    fi
    # Never leave the previous build's answer behind.
    if [[ -n "$version" ]]; then
        printf '%s\n' "$version" > "$record"
    else
        rm -f "$record"
    fi
}

# Compare the Electron that will run the app with the one the build was made
# for. install_dependencies only checks that an electron exists, so an old one
# passes and the app then opens blank windows (19.x+ on Electron < 45, see
# COMPAT.md). Majors only: minor drift between distro and bundle is normal.
# Prints "<status> <installed> <bundled>", or nothing when either is unknown.
electron_version_state() {
    local bundled installed
    bundled="$(head -n1 "$INSTALL_DIR/.bundled-electron-version" 2>/dev/null | tr -d '[:space:]')" || return 0
    [[ -n "$bundled" ]] || return 0
    command_exists electron || return 0
    # Without its binary, the npm wrapper would start a download here.
    local npm_dir
    npm_dir="$(npm_electron_dir)"
    [[ -z "$npm_dir" || -x "$npm_dir/dist/electron" ]] || return 0
    installed="$(electron --version 2>/dev/null | sed -nE 's/^v([0-9][0-9.]*).*/\1/p' | head -n1)" || return 0
    [[ -n "$installed" ]] || return 0
    if (( ${installed%%.*} < ${bundled%%.*} )); then
        echo "older $installed $bundled"
    else
        echo "ok $installed $bundled"
    fi
}

warn_if_electron_older() {
    local state installed bundled
    read -r state installed bundled <<< "$(electron_version_state)" || true
    [[ "$state" == older ]] || return 0
    log_warn "Electron $installed is older than the $bundled this Claude Desktop build ships with."
    log_warn "Windows may open blank or features may fail. Upgrade your system package, or run:"
    log_warn "  npm install -g electron@${bundled%%.*}"
}

install_electron_runtime_libs() {
    # Electron from npm dynamically links NSS/NSPR/ALSA, which minimal
    # Debian/Ubuntu installs (fresh WSL2 in particular) lack -- issue #136.
    # Other distros ship them with common desktop packages; only the apt
    # path needs this. Failures are non-fatal: --doctor has an ldd check.
    [[ "$(detect_pkg_manager)" == "apt" ]] || return 0
    local libs=(libnspr4 libnss3) lib
    # libasound2 became libasound2t64 in Ubuntu 24.04 (time_t transition)
    if apt-cache show libasound2t64 >/dev/null 2>&1; then
        libs+=(libasound2t64)
    else
        libs+=(libasound2)
    fi
    local to_install=()
    for lib in "${libs[@]}"; do
        dpkg -s "$lib" >/dev/null 2>&1 || to_install+=("$lib")
    done
    [[ ${#to_install[@]} -eq 0 ]] && return 0
    log_info "Installing Electron runtime libraries: ${to_install[*]}"
    sudo apt-get install -y "${to_install[@]}" \
        || log_warn "Failed to install ${to_install[*]} -- electron may fail to start (run --doctor)"
}

# ============================================================
# Step 2: Clone or update the repo
# ============================================================

setup_repo() {
    if git -C "$INSTALL_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        log_info "Updating existing installation..."
        git -C "$INSTALL_DIR" pull --ff-only 2>/dev/null \
            || log_info "Local repo has modifications, stubs will be synced from source"
        log_success "Repository updated"
    else
        # git clone refuses a non-empty destination, so "overlay" was never
        # true -- it just deferred the failure to a bare git error. Matters
        # more now that CLAUDE_INSTALL_DIR can point anywhere.
        if [[ -d "$INSTALL_DIR" ]] && [[ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null)" ]]; then
            die "Install dir exists and is not a git checkout: $INSTALL_DIR
       git clone cannot populate a non-empty directory. Move it aside, remove
       it, or set CLAUDE_INSTALL_DIR to a path that is empty or absent."
        fi
        log_info "Cloning claude-cowork-linux to $INSTALL_DIR..."
        mkdir -p "$(dirname "$INSTALL_DIR")"
        if [[ -n "$REPO_REF" ]]; then
            log_info "Using ref: $REPO_REF ($REPO_URL)"
            git clone --branch "$REPO_REF" "$REPO_URL" "$INSTALL_DIR" \
                || die "Failed to clone repository at ref $REPO_REF"
        else
            git clone "$REPO_URL" "$INSTALL_DIR" || die "Failed to clone repository"
        fi
        log_success "Repository cloned"
    fi
}

# ============================================================
# Step 3: Get the Claude Desktop archive (ZIP or DMG)
# ============================================================

CLAUDE_DOWNLOAD_REDIRECT="https://claude.ai/api/desktop/darwin/universal/dmg/latest/redirect"

find_claude_archive() {
    # Search a directory for Claude archive files (ZIP or DMG)
    local dir="$1"
    [[ -d "$dir" ]] || return 1
    find "$dir" -maxdepth 1 \( -name "Claude*.zip" -o -name "claude*.zip" \
        -o -name "Claude*.dmg" -o -name "claude*.dmg" \) -type f -print -quit 2>/dev/null
}

show_archive_info() {
    # Display version, SHA, size, and filesystem date for a found archive
    local file="$1"
    local size created
    size=$(stat -c%s "$file" 2>/dev/null || echo 0)
    created=$(stat -c%y "$file" 2>/dev/null | cut -d. -f1)
    echo ""
    log_info "  File:    $(basename "$file")"
    log_info "  Size:    $(format_size "$size")"
    [[ -n "$created" ]] && log_info "  Date:    $created"

    # Try to get version/sha from fetch-dmg.js for comparison
    local fetch_script=""
    if [[ -f "$(dirname "$0")/fetch-dmg.js" ]]; then
        fetch_script="$(dirname "$0")/fetch-dmg.js"
    elif [[ -f "$INSTALL_DIR/fetch-dmg.js" ]]; then
        fetch_script="$INSTALL_DIR/fetch-dmg.js"
    fi
    if [[ -n "$fetch_script" ]] && command_exists node; then
        local json
        json=$(node "$fetch_script" --json 2>/dev/null) || return 0
        local version sha256
        version=$(printf '%s' "$json" | node -e "process.stdin.on('data',d=>{const j=JSON.parse(d);process.stdout.write(j.version||'')})" 2>/dev/null)
        sha256=$(printf '%s' "$json" | node -e "process.stdin.on('data',d=>{const j=JSON.parse(d);process.stdout.write(j.sha256||'')})" 2>/dev/null)
        [[ -n "$version" ]] && log_info "  Latest:  v$version"
        [[ -n "$sha256" ]]  && log_info "  SHA256:  ${sha256:0:16}..."
    fi
    echo ""
}

fetch_archive_via_node() {
    # Auto-download Claude archive (ZIP or DMG) using the Homebrew cask API.
    local archive_path="$1"
    local fetch_script

    # Prefer script dir (invoked source) over install dir (may be stale)
    if [[ -f "$(dirname "$0")/fetch-dmg.js" ]]; then
        fetch_script="$(dirname "$0")/fetch-dmg.js"
    elif [[ -f "$INSTALL_DIR/fetch-dmg.js" ]]; then
        fetch_script="$INSTALL_DIR/fetch-dmg.js"
    else
        log_warn "fetch-dmg.js not found, skipping auto-download"
        return 1
    fi

    log_info "Fetching latest download URL..."
    local archive_url
    local fetch_err
    archive_url=$(node "$fetch_script" --url 2>&1) || {
        fetch_err="$archive_url"
        log_warn "Failed to fetch download URL: ${fetch_err}"
        return 1
    }

    log_info "Downloading Claude archive from CDN..."
    if curl -fSL --progress-bar -o "$archive_path" "$archive_url"; then
        local size
        size=$(stat -c%s "$archive_path" 2>/dev/null || echo 0)
        if [[ "$size" -ge "$MIN_ARCHIVE_SIZE" ]]; then
            log_success "Downloaded archive: $(format_size "$size")"
            return 0
        fi
        log_warn "Downloaded file too small ($(format_size "$size")), may be corrupt"
        rm -f "$archive_path"
    fi

    log_warn "CDN download failed"
    return 1
}

scan_for_archive() {
    # Scan all common locations for a Claude archive
    local script_dir="$1"
    local dl_dirs=()
    local xdg_dl
    xdg_dl=$(xdg-user-dir DOWNLOAD 2>/dev/null)
    [[ -n "$xdg_dl" && -d "$xdg_dl" ]] && dl_dirs+=("$xdg_dl")
    [[ -d "$HOME/Downloads" ]]          && dl_dirs+=("$HOME/Downloads")
    [[ -d "$HOME/downloads" ]]          && dl_dirs+=("$HOME/downloads")
    dl_dirs+=("$script_dir" "$INSTALL_DIR")

    for search_dir in "${dl_dirs[@]}"; do
        local hit
        hit=$(find_claude_archive "$search_dir")
        if [[ -n "$hit" ]]; then
            printf '%s' "$hit"
            return 0
        fi
    done
    return 1
}

get_archive() {
    local archive_path="$1"
    local script_dir
    script_dir=$(cd "$(dirname "$0")" && pwd)

    # 1. User-provided archive path (CLAUDE_DMG kept for backward compat)
    local user_archive="${CLAUDE_ARCHIVE:-${CLAUDE_DMG:-}}"
    if [[ -n "$user_archive" ]]; then
        local resolved_path
        resolved_path=$(realpath -e "$user_archive" 2>/dev/null) || die "Archive not found: $user_archive"
        [[ -f "$resolved_path" ]] || die "Archive must be a regular file: $user_archive"
        log_info "Using user-provided archive: $resolved_path"
        show_archive_info "$resolved_path"
        cp "$resolved_path" "$archive_path"
        return 0
    fi

    # 2. Prompt before downloading. The user picks whether to fetch
    #    the latest available version (which may be untested) or to
    #    supply a tested version manually via CLAUDE_ARCHIVE.
    if command_exists node; then
        local last_tested
        last_tested=$(compat_read_last_tested "$script_dir/COMPAT.md")
        local latest_version=""
        local fetch_script=""
        [[ -f "$script_dir/fetch-dmg.js" ]] && fetch_script="$script_dir/fetch-dmg.js"
        [[ -z "$fetch_script" && -f "$INSTALL_DIR/fetch-dmg.js" ]] && fetch_script="$INSTALL_DIR/fetch-dmg.js"

        if [[ -n "$fetch_script" ]]; then
            local json
            json=$(node "$fetch_script" --json 2>/dev/null) || true
            if [[ -n "$json" ]]; then
                latest_version=$(printf '%s' "$json" \
                    | node -e "process.stdin.on('data',d=>{try{process.stdout.write(JSON.parse(d).version||'')}catch{}})" \
                    2>/dev/null)
            fi
        fi

        echo ""
        log_info "Last tested asar:  $last_tested  (see COMPAT.md)"
        if [[ -n "$latest_version" ]]; then
            log_info "Latest on CDN:     $latest_version"
        fi

        local is_untested=false
        if [[ -n "$latest_version" ]] && compat_version_is_newer "$latest_version" "$last_tested"; then
            is_untested=true
            log_warn "Latest is newer than the last tested version."
            log_warn "Untested versions may break features. Review COMPAT.md first."
        fi

        local proceed=0
        if [[ "${INSTALL_FORCE:-0}" -eq 1 ]]; then
            proceed=1
        elif [[ ! -t 0 ]]; then
            log_warn "Repository updated. Stub-only fixes are live — run launch.sh to apply them without a re-download."
            log_error "Non-interactive install requires --force (or --yes) to confirm download."
            log_error "Re-run as: bash install.sh --force"
            die "Aborting: no confirmation possible"
        else
            if [[ "$is_untested" == true ]]; then
                echo ""
                echo "  Options:"
                echo "    y  - download $latest_version (untested, may break)"
                echo "    t  - show instructions for installing the tested version ($last_tested)"
                echo "    n  - cancel"
                echo ""
                echo -n "  Choice [y/t/N]: "
            else
                local prompt_target="${latest_version:-the latest available version}"
                echo -n "  Download Claude Desktop ${prompt_target}? [y/N] "
            fi
            local reply
            read -r reply
            case "$reply" in
                y|Y|yes|YES) proceed=1 ;;
                t|T)
                    # Tell the user how to get the tested version. We do NOT
                    # download or redistribute the archive ourselves -- the
                    # user fetches it from Anthropic's CDN and passes it to us.
                    # COMPAT.md records the CDN URL + SHA-256 for tested builds;
                    # print the recorded ones inline rather than sending the
                    # user off to find the row by hand (issue #165).
                    local pin_url="" pin_sha="" pin_file
                    pin_url=$(compat_read_pin "$last_tested" url "$script_dir/COMPAT.md") || pin_url=""
                    pin_sha=$(compat_read_pin "$last_tested" sha256 "$script_dir/COMPAT.md") || pin_sha=""
                    # Keep the archive's real extension: 7z reads both, but a
                    # .zip saved as .dmg is confusing to anyone debugging later.
                    pin_file="Claude-${last_tested}.dmg"
                    [[ "$pin_url" == *.zip ]] && pin_file="Claude-${last_tested}.zip"
                    echo ""
                    echo "  To install the tested version ($last_tested):"
                    echo ""
                    if [[ -n "$pin_url" ]]; then
                        echo "  1. Download it from Anthropic's CDN (-o names the file"
                        echo "     predictably; -fLO would keep the long hash name):"
                        echo "     curl -fL -o $pin_file \\"
                        echo "       \"$pin_url\""
                        echo ""
                        if [[ -n "$pin_sha" ]]; then
                            echo "  2. Verify the bytes match what was tested:"
                            echo "     echo \"$pin_sha  $pin_file\" | sha256sum -c"
                        else
                            echo "  2. No SHA-256 is recorded for $last_tested yet. Compute it and"
                            echo "     open a PR filling it into COMPAT.md so the next person can verify:"
                            echo "     sha256sum $pin_file"
                        fi
                        echo ""
                        echo "  3. Re-run the installer with the archive:"
                        echo "     CLAUDE_ARCHIVE=\"\$PWD/$pin_file\" bash install.sh"
                    else
                        # No row recorded. The CDN URL embeds a per-release hash,
                        # so we cannot construct one -- say so instead of printing
                        # a placeholder the user has no way to fill in.
                        echo "  COMPAT.md has no recorded CDN URL for $last_tested, and the URL"
                        echo "  embeds a per-release hash that cannot be derived from the version"
                        echo "  number. Options:"
                        echo ""
                        echo "  - Check the \"Pinning a tested version\" table for a nearby build:"
                        echo "    https://github.com/johnzfitch/claude-cowork-linux/blob/master/COMPAT.md"
                        echo "  - If you already have the archive, point the installer at it"
                        echo "    (.zip or .dmg -- 7z reads both):"
                        echo "    CLAUDE_ARCHIVE=/path/to/Claude.zip bash install.sh"
                        echo "  - If you find the URL, please open a PR adding it to that table."
                    fi
                    echo ""
                    die "Install paused. Re-run with CLAUDE_ARCHIVE set."
                    ;;
                *) proceed=0 ;;
            esac
        fi

        if [[ "$proceed" -eq 1 ]]; then
            if fetch_archive_via_node "$archive_path"; then
                return 0
            fi
            log_warn "Auto-download failed"
        else
            log_info "Download declined. To use a specific version, set CLAUDE_ARCHIVE=/path/to/Claude.zip"
            die "Install aborted by user"
        fi
    fi

    # 3. Scan common locations, then prompt user to download if needed
    local found=""
    found=$(scan_for_archive "$script_dir") || true

    if [[ -z "$found" ]]; then
        echo ""
        log_info "Download the Claude macOS installer (we extract the app from it):"
        echo ""
        echo "    $CLAUDE_DOWNLOAD_REDIRECT"
        echo ""
        echo "  Save it here: $script_dir/"
        echo ""
        echo -n "  Press ENTER when the download is complete..."
        read -r
        found=$(scan_for_archive "$script_dir") || true
    fi

    if [[ -n "$found" ]]; then
        log_success "Found: $found"
        show_archive_info "$found"
        cp "$found" "$archive_path"
        return 0
    fi

    die "No Claude archive found. Re-run with: CLAUDE_ARCHIVE=/path/to/Claude.zip $0"
}

# ============================================================
# Step 4: Extract archive into linux-app-extracted/
# ============================================================

extract_archive() {
    local archive_path="$1"
    local target_dir="$INSTALL_DIR/linux-app-extracted"

    # Extract archive (7z handles both DMG and ZIP)
    log_info "Extracting archive..." >&2
    local extract_dir="$WORK_DIR/extract"
    local seven_z_exit=0
    7z x -y -o"$extract_dir" "$archive_path" >/dev/null 2>&1 || seven_z_exit=$?
    # 7z exit 1 = warning, exit 2 = "Dangerous link path" (e.g. /Applications symlink
    # in DMG). Both are non-fatal on Linux — the symlink is macOS-specific.
    # See: https://github.com/johnzfitch/claude-cowork-linux/issues/35
    if [[ $seven_z_exit -gt 2 ]]; then
        die "Failed to extract archive (7z exit code: $seven_z_exit)"
    fi
    if [[ $seven_z_exit -eq 1 || $seven_z_exit -eq 2 ]]; then
        log_warn "7z exited with code $seven_z_exit (non-fatal; e.g. skipped macOS symlinks)"
    fi

    # Find Claude.app and app.asar
    local claude_app
    claude_app=$(find "$extract_dir" -name "Claude.app" -type d | head -1)
    [[ -n "$claude_app" ]] || die "Claude.app not found in archive"

    local asar_file="$claude_app/Contents/Resources/app.asar"
    [[ -f "$asar_file" ]] || die "app.asar not found at: $asar_file"

    # Stage into a fresh tree beside the live one, swap at the end. Extracting
    # on top of the existing tree accumulated every chunk of every asar version
    # ever installed: chunk names are content-hashed, so an upgrade never
    # overwrites the old bundle's files, it only adds new ones. Nothing loads
    # the leftovers, but the doctor's cowork-patched grep and apply_patches'
    # any_patched test both match on them -- so a bundle whose platform gate no
    # longer matches our patterns (#189) still reports success on any machine
    # that upgraded in place, with Cowork silently disabled. A fresh tree makes
    # that failure loud everywhere, not just on fresh installs.
    #
    # The staging dir sits beside target_dir, not in $WORK_DIR: mktemp -d may
    # be another filesystem, where the final mv degrades to a copy.
    # Orphans from a previous interrupted run are ours to sweep.
    rm -rf "$target_dir".staging.* "$target_dir".old.* 2>/dev/null || true
    STAGING_DIR="$target_dir.staging.$$"
    log_info "Extracting app.asar..."
    asar extract "$asar_file" "$STAGING_DIR" || die "Failed to extract app.asar"
    local target_dir="$STAGING_DIR"

    # Copy unpacked native modules if present
    local unpacked="$claude_app/Contents/Resources/app.asar.unpacked"
    if [[ -d "$unpacked" ]]; then
        cp -r "$unpacked"/* "$target_dir/" 2>/dev/null || true
    fi

    # Copy resources/ from DMG (i18n, icons, etc.) excluding the asar itself
    local resources_dir="$claude_app/Contents/Resources"
    mkdir -p "$target_dir/resources"
    for item in "$resources_dir"/*; do
        local name
        name=$(basename "$item")
        case "$name" in
            app.asar|app.asar.unpacked) continue ;;
        esac
        cp -r "$item" "$target_dir/resources/$name" 2>/dev/null || true
    done

    # The app expects i18n JSON files at resources/i18n/*.json (not resources/*.json)
    mkdir -p "$target_dir/resources/i18n"
    if ls "$target_dir/resources"/*.json >/dev/null 2>&1; then
        mv "$target_dir/resources"/*.json "$target_dir/resources/i18n/"
    fi

    # Validate that i18n files were extracted — missing files cause ENOENT at startup.
    # See: https://github.com/johnzfitch/claude-cowork-linux/issues/33
    if ! ls "$target_dir/resources/i18n"/*.json >/dev/null 2>&1; then
        log_warn "No i18n JSON files found in resources/i18n/ — the app may fail to start"
        log_warn "Try re-running the installer with a fresh download"
    fi

    # Swap. The live tree survives any failure above unchanged; from here,
    # cleanup() restores it if the second mv never happens.
    local live_dir="$INSTALL_DIR/linux-app-extracted"
    if [[ -d "$live_dir" ]]; then
        OLD_TREE_DIR="$live_dir.old.$$"
        mv "$live_dir" "$OLD_TREE_DIR" || die "Failed to move the old tree aside"
    fi
    mv "$STAGING_DIR" "$live_dir" || die "Failed to move the staged tree into place"
    STAGING_DIR=""
    if [[ -n "$OLD_TREE_DIR" ]]; then
        rm -rf "$OLD_TREE_DIR"
        OLD_TREE_DIR=""
    fi

    record_bundled_electron "$claude_app"

    log_success "Extracted app to linux-app-extracted/"
}

# ============================================================
# Step 5: Bake stubs into node_modules
# ============================================================

install_stubs() {
    local target_dir="$INSTALL_DIR/linux-app-extracted"
    local script_dir
    script_dir=$(cd "$(dirname "$0")" && pwd)

    # Prefer stubs from the script directory (where install.sh was invoked)
    # over the install directory (may be stale if git pull failed).
    local stub_src="$script_dir"
    if [[ ! -d "$stub_src/stubs" ]]; then
        stub_src="$INSTALL_DIR"
    fi

    log_info "Installing stubs from $stub_src..."

    local swift_src="$stub_src/stubs/@ant/claude-swift/js/index.js"
    local native_src="$stub_src/stubs/@ant/claude-native/index.js"

    [[ -f "$swift_src" ]] || die "Swift stub not found: $swift_src"
    [[ -f "$native_src" ]] || die "Native stub not found: $native_src"

    mkdir -p "$target_dir/node_modules/@ant/claude-swift/js"
    mkdir -p "$target_dir/node_modules/@ant/claude-native"

    cp "$swift_src" "$target_dir/node_modules/@ant/claude-swift/js/index.js"
    # index.js plus any sibling helper modules it require()s (e.g. safe_fs.js,
    # added for the asar 1.22209.x safe-fs containment API).
    cp "$stub_src"/stubs/@ant/claude-native/*.js "$target_dir/node_modules/@ant/claude-native/"

    # Copy frame-fix files
    for f in frame-fix-wrapper.js frame-fix-entry.js protocol-forwarder.js; do
        if [[ -f "$stub_src/stubs/frame-fix/$f" ]]; then
            cp "$stub_src/stubs/frame-fix/$f" "$target_dir/$f"
        fi
    done

    # Copy cowork orchestration modules
    if [[ -d "$stub_src/stubs/cowork" ]]; then
        mkdir -p "$target_dir/cowork"
        cp -f "$stub_src"/stubs/cowork/*.js "$target_dir/cowork/"
    fi

    # Also sync stubs and launch scripts into the install dir so future launches
    # from the install dir (via claude-desktop launcher) use current code
    if [[ "$stub_src" != "$INSTALL_DIR" && -d "$INSTALL_DIR" ]]; then
        log_info "Syncing stubs and launch scripts to install dir..."
        # Name the missing file. Under `set -e` a bare cp failure aborts the
        # install anyway, but with "cp: cannot stat ..." and no hint that the
        # checkout is incomplete. patch-index.sh matters most: launch.sh sources
        # it for its patch passes and refuses to start without it (#170), so a
        # silent miss here would surface as a launcher that aborts every time.
        # The stubs/ tree has to come along too. launch.sh re-syncs from
        # $INSTALL_DIR/stubs into the extracted app on every start, and the
        # launcher's protocol-forwarder search looks under it, so leaving it
        # behind means an update installs fresh stubs and then has the old ones
        # copied back over them on the next launch.
        # install.sh, COMPAT.md, and enable-cowork.py ride along for the same
        # reason: the generated launcher execs $INSTALL_DIR/install.sh for
        # --doctor and --update, the launcher and doctor grep
        # $INSTALL_DIR/COMPAT.md for the last-tested pin, and an --update run
        # patches with $INSTALL_DIR/enable-cowork.py. Leaving them behind means
        # every later --doctor/--update runs whatever version the install dir
        # happened to hold — stale checks reporting false warnings against a
        # current install.
        [[ -d "$stub_src/stubs" ]] || die "stubs/ missing from $stub_src. Re-run from a complete checkout."
        cp -rf "$stub_src/stubs" "$INSTALL_DIR/"
        local _f
        for _f in launch.sh patch-index.sh install.sh COMPAT.md enable-cowork.py; do
            [[ -f "$stub_src/$_f" ]] || die "$_f missing from $stub_src. Re-run from a complete checkout."
            cp -f "$stub_src/$_f" "$INSTALL_DIR/$_f"
        done
    fi

    log_success "Stubs installed"
}

# ============================================================
# Version sentinel
# ============================================================
#
# Write the installed asar version to $INSTALL_DIR/.installed-asar-version
# so the launcher can compare it against COMPAT.md without re-parsing the
# bundled package.json on every launch.

seed_version_sentinel() {
    local sentinel="$INSTALL_DIR/.installed-asar-version"
    local pkg="$INSTALL_DIR/linux-app-extracted/package.json"
    if [[ ! -f "$pkg" ]]; then
        log_warn "package.json not found at $pkg; cannot seed version sentinel"
        return 0
    fi
    if ! command_exists node; then
        # Fallback: extract via grep. Less reliable but works without node.
        local v
        v=$(grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' "$pkg" \
            | head -1 | sed -E 's/.*"version"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/')
        if [[ -n "$v" ]]; then
            printf '%s\n' "$v" > "$sentinel"
            log_success "Version sentinel: $v (via grep fallback)"
        fi
        return 0
    fi
    local v
    v=$(node -e "try{process.stdout.write(require('$pkg').version||'')}catch{}" 2>/dev/null)
    if [[ -n "$v" ]]; then
        printf '%s\n' "$v" > "$sentinel"
        log_success "Version sentinel: $v"
    fi
}

# ============================================================
# Step 6: Apply patches
# ============================================================

apply_patches() {
    local build_dir="$INSTALL_DIR/linux-app-extracted/.vite/build"
    local index_js="$build_dir/index.js"
    local script_dir
    script_dir=$(cd "$(dirname "$0")" && pwd)
    local patch_script=""

    # Prefer script dir (invoked source) over install dir (may be stale)
    if [[ -f "$script_dir/enable-cowork.py" ]]; then
        patch_script="$script_dir/enable-cowork.py"
    elif [[ -f "$INSTALL_DIR/enable-cowork.py" ]]; then
        patch_script="$INSTALL_DIR/enable-cowork.py"
    fi

    # A missing index.js means there is nothing to patch yet, which is a
    # legitimate state; a missing script of OURS means a broken checkout, and
    # continuing would hand the user an install where Cowork was silently never
    # enabled. Those deserve different answers, so don't fold them together.
    if [[ ! -f "$index_js" ]]; then
        log_warn "index.js not found at $index_js, skipping patches"
        return
    fi
    if [[ -z "$patch_script" ]]; then
        log_error "enable-cowork.py not found in $script_dir or $INSTALL_DIR."
        log_error "Cowork will NOT be enabled. This usually means \$INSTALL_DIR is a"
        log_error "checkout that could no longer fast-forward (a pinned CLAUDE_REPO_REF"
        log_error "leaves it on a detached HEAD, and local edits block the pull)."
        log_error "Fix it with: git -C \"$INSTALL_DIR\" checkout master && git -C \"$INSTALL_DIR\" pull"
        return 0
    fi

    # Newer Claude Desktop builds emit index.js as a thin entry shim that
    # require()s the real main code from an index.chunk-<hash>.js file (1.26832.0
    # emits a second index2.chunk-<hash>.js series alongside it, and that is where
    # the Cowork platform gate now lives), so the
    # platform-gate / IPC / host-platform patterns live in the chunk, not in
    # index.js. Patch index.js plus every chunk it require()s; enable-cowork.py
    # is idempotent (marker-guarded) and reports "not found" harmlessly for
    # files that don't contain a given pattern.
    #
    # Discovery comes from patch-index.sh rather than a private copy of the same
    # find(1): launch.sh and PKGBUILD already share it, and a third copy is a
    # third thing to forget when the bundle layout moves again (#170).
    local discovery=""
    if [[ -f "$script_dir/patch-index.sh" ]]; then
        discovery="$script_dir/patch-index.sh"
    elif [[ -f "$INSTALL_DIR/patch-index.sh" ]]; then
        discovery="$INSTALL_DIR/patch-index.sh"
    fi
    local -a targets=()
    if [[ -n "$discovery" ]]; then
        # shellcheck source=patch-index.sh
        source "$discovery"
        patch_index_collect_targets "$build_dir"
        targets=("${INDEX_TARGETS[@]+"${INDEX_TARGETS[@]}"}")
    else
        # Degrade, never abort. This runs AFTER the destructive `asar extract`
        # above, so dying here would leave a half-installed tree and skip the
        # rest of main() -- launcher, sentinel, doctor. master had no external
        # dependency here at all, so aborting would make a run master completes
        # into a hard failure. Warn loudly and fall back to the same find(1).
        log_warn "patch-index.sh not found in $script_dir or $INSTALL_DIR; using inline chunk discovery."
        log_warn "Your \$INSTALL_DIR checkout is stale (a pinned CLAUDE_REPO_REF leaves it"
        log_warn "on a detached HEAD, and local edits block the pull). Repair it with:"
        log_warn "  git -C \"$INSTALL_DIR\" checkout master && git -C \"$INSTALL_DIR\" pull"
        targets=("$index_js")
        local _chunk
        while IFS= read -r _chunk; do
            [[ -n "$_chunk" ]] && targets+=("$_chunk")
        done < <(find "$build_dir" -maxdepth 1 -name 'index*.chunk-*.js' -type f | sort)
    fi

    # enable-cowork.py exits 0 when it finds (or has already patched) the
    # platform gate in a file, and 1 otherwise. On split-entry builds the gate
    # lives in exactly one chunk, so index.js (the shim) and the other files
    # legitimately exit 1 — that is expected, not a failure. Only treat the run
    # as successful if at least one target was patched; if none were, the bundle
    # layout has changed and Cowork would not be enabled, so warn loudly rather
    # than print a misleading "Patches applied".
    log_info "Applying cowork patch to ${#targets[@]} file(s)..."
    local t any_patched=""
    if grep -q -- "'--batch'" "$patch_script"; then
        if python3 "$patch_script" --batch "${targets[@]}"; then
            any_patched=1
        fi
        targets=()
    fi
    # An enable-cowork.py from an older $INSTALL_DIR takes one file at a time.
    for t in "${targets[@]+"${targets[@]}"}"; do
        # --sweep: this loop is the sweep, so a file without the platform gate is
        # an expected miss. Unflagged, enable-cowork.py reads such a miss as the
        # stale-recipe error of #189, which would fire on index.js on every
        # healthy split-entry install. Trailing the path on purpose -- see the
        # note in enable-cowork.py's __main__.
        if python3 "$patch_script" "$t" --sweep; then
            any_patched=1
        fi
    done
    if [[ -n "$any_patched" ]]; then
        log_success "Patches applied"
    else
        log_warn "Cowork patch matched no target: the platform gate was not found in index.js or any index*.chunk-*.js."
        log_warn "The Claude Desktop bundle layout may have changed; Cowork may not be enabled. See the enable-cowork.py output above."
    fi
}

# ============================================================
# Step 7: Create launcher
# ============================================================

create_launcher() {
    mkdir -p "$HOME/.local/bin"

    # Quoted heredoc: nothing in the launcher body is interpolated at generation
    # time, so a value containing $(...) or backticks cannot be baked into the
    # generated script and executed on every launch. The two real generation-time
    # values are written separately, and the install dir goes through %q so it
    # lands as a literal.
    {
        printf '%s\n' '#!/bin/bash' '# Claude Desktop for Linux -- launcher'
        printf '# Generated by install.sh v%s\n\n' "$VERSION"
        printf 'COWORK_DIR=%q\n' "$INSTALL_DIR"
        cat << 'LAUNCHER'
STATE_HOME="${XDG_STATE_HOME:-$HOME/.local/state}"
LOG_DIR="${CLAUDE_LOG_DIR:-$STATE_HOME/claude-cowork/logs}"
export CLAUDE_LOG_DIR="$LOG_DIR"
mkdir -p "$LOG_DIR"
chmod 700 "$LOG_DIR"

cd "$COWORK_DIR"

# Asar version vs COMPAT.md: warn once per version mismatch.
_warn_if_untested_asar() {
    local installed last_tested last_warned newer
    installed=$(cat "$COWORK_DIR/.installed-asar-version" 2>/dev/null | tr -d '[:space:]')
    [[ -z "$installed" ]] && return 0
    last_tested=$(grep -oE '^<!-- LAST_TESTED_ASAR_VERSION=[^[:space:]]+ -->$' \
        "$COWORK_DIR/COMPAT.md" 2>/dev/null | head -1 \
        | sed -E 's/.*=([^[:space:]]+) -->/\1/')
    [[ -z "$last_tested" || "$installed" == "$last_tested" ]] && return 0
    newer=$(printf '%s\n%s\n' "$last_tested" "$installed" | sort -V | tail -n1)
    [[ "$newer" != "$installed" ]] && return 0
    last_warned=$(cat "$LOG_DIR/.last-warned-asar-version" 2>/dev/null | tr -d '[:space:]')
    [[ "$last_warned" == "$installed" ]] && return 0
    printf >&2 '\n[WARN] Installed asar %s is newer than last tested %s.\n' "$installed" "$last_tested"
    printf >&2 '[WARN] Some features may break. See COMPAT.md before reporting bugs:\n'
    printf >&2 '[WARN]   https://github.com/johnzfitch/claude-cowork-linux/blob/master/COMPAT.md\n\n'
    printf '%s\n' "$installed" > "$LOG_DIR/.last-warned-asar-version"
}

case "${1:-}" in
    # Debug modes run in the foreground: their output is the point, and
    # launch.sh only stays attached when it is given a foreground flag.
    --debug)
        shift
        export CLAUDE_COWORK_VERBOSE=1 CLAUDE_COWORK_TRACE_IO=1
        _warn_if_untested_asar
        printf >&2 '[debug] Verbose IPC logging and CLI I/O tracing are on.
'
        printf >&2 '[debug] Trace log: %s/claude-swift-trace.log (redacted, but treat it as sensitive)
' "$LOG_DIR"
        exec ./launch.sh --dev "$@" ;;
    --devtools|--inspect|--perf|--dev)
        _warn_if_untested_asar; exec ./launch.sh "$@" ;;
    --doctor)   exec ./install.sh --doctor ;;
    --update)   shift; exec ./install.sh --update "$@" ;;
    claude://*)
        # Protocol handler callback (e.g. OAuth redirect from browser).
        # Skip the full launch.sh setup — just forward the URL to the already-running
        # instance via Electron's single-instance mechanism.
        # install_stubs() copies this next to the extracted app, not to the
        # install-dir root, so looking only at the root meant the fast path was
        # never taken: every OAuth callback fell through to a full launch.sh
        # run, which re-patches and repacks app.asar and starts a second
        # Electron — the app appears to close and reopen mid-login. Check the
        # locations it can actually land in.
        FORWARDER=""
        for _cand in \
            "$COWORK_DIR/protocol-forwarder.js" \
            "$COWORK_DIR/linux-app-extracted/protocol-forwarder.js" \
            "$COWORK_DIR/stubs/frame-fix/protocol-forwarder.js"; do
            if [ -f "$_cand" ]; then FORWARDER="$_cand"; break; fi
        done
        if [ -z "$FORWARDER" ]; then
            nohup bash -c 'cd "$1" && shift && exec ./launch.sh "$@"' \
                -- "$COWORK_DIR" "$@" >> "$LOG_DIR/startup.log" 2>&1 &
            disown
        else
            ELECTRON_BIN=""
            if [[ -x "$HOME/.local/lib/node_modules/electron/dist/electron" ]]; then
                ELECTRON_BIN="$HOME/.local/lib/node_modules/electron/dist/electron"
            elif [[ -x "$COWORK_DIR/squashfs-root/usr/lib/node_modules/electron/dist/electron" ]]; then
                ELECTRON_BIN="$COWORK_DIR/squashfs-root/usr/lib/node_modules/electron/dist/electron"
            elif command -v electron >/dev/null 2>&1; then
                ELECTRON_BIN="$(command -v electron)"
            fi
            if [ -n "$ELECTRON_BIN" ]; then
                nohup "$ELECTRON_BIN" "$FORWARDER" "$@" >> "$LOG_DIR/startup.log" 2>&1 &
                disown
            else
                nohup bash -c 'cd "$1" && shift && exec ./launch.sh "$@"' \
                    -- "$COWORK_DIR" "$@" >> "$LOG_DIR/startup.log" 2>&1 &
                disown
            fi
        fi
        ;;
    *)
        _warn_if_untested_asar
        nohup bash -c 'cd "$1" && shift && exec ./launch.sh "$@"' \
            -- "$COWORK_DIR" "$@" >> "$LOG_DIR/startup.log" 2>&1 &
        disown
        ;;
esac
LAUNCHER
    } > "$HOME/.local/bin/claude-desktop"

    chmod +x "$HOME/.local/bin/claude-desktop"

    # Alias for familiarity. Symlinks are banned -- write a real wrapper script
    # that execs the canonical launcher by its full path instead of a symlink.
    #
    # Pre-8ad9bd7 installs left ~/.local/bin/claude-cowork as a symlink to
    # claude-desktop. A plain `cat > claude-cowork` would FOLLOW that symlink
    # and overwrite the just-written claude-desktop launcher with this wrapper,
    # which then exec's itself in an infinite loop (PR #138). Write to a temp
    # file in the same dir and `mv` it into place: mv replaces the symlink
    # itself rather than its target, atomically, with no unconditional rm.
    local cowork_alias="$HOME/.local/bin/claude-cowork"
    local cowork_tmp
    cowork_tmp="$(mktemp "$HOME/.local/bin/.claude-cowork.XXXXXX")" || die "Failed to create temp file for claude-cowork wrapper"
    cat > "$cowork_tmp" << 'WRAP'
#!/bin/bash
exec "$HOME/.local/bin/claude-desktop" "$@"
WRAP
    chmod +x "$cowork_tmp"
    mv -f "$cowork_tmp" "$cowork_alias"

    log_success "Created launchers: ~/.local/bin/claude-desktop, ~/.local/bin/claude-cowork"
}

# ============================================================
# Step 8: Desktop entry + user dirs
# ============================================================

setup_environment() {
    # XDG-compliant paths — Electron on Linux uses ~/.config/Claude/ as userData
    local config_home="${XDG_CONFIG_HOME:-$HOME/.config}"
    local state_home="${XDG_STATE_HOME:-$HOME/.local/state}"
    local cache_home="${XDG_CACHE_HOME:-$HOME/.cache}"

    local data_dir="$config_home/Claude"
    local log_dir="$state_home/claude-cowork/logs"
    local cache_dir="$cache_home/claude-cowork"
    local sessions_dir="$data_dir/local-agent-mode-sessions/sessions"

    mkdir -p "$data_dir"
    mkdir -p "$log_dir"
    mkdir -p "$cache_dir"
    mkdir -p "$sessions_dir"
    chmod 700 "$data_dir"
    chmod 700 "$log_dir"
    chmod 700 "$cache_dir"
    chmod 700 "$sessions_dir"

    # /sessions symlink — optional. The frame-fix-wrapper fs patch rewrites
    # /sessions/ paths to SESSIONS_BASE at the Node.js fs layer, so the
    # symlink is not required. Create it when possible for compatibility.
    if [[ ! -e /sessions ]]; then
        log_info "Attempting /sessions symlink (optional, requires sudo)..."
        sudo ln -s "$sessions_dir" /sessions \
            && log_success "/sessions -> $sessions_dir" \
            || log_info "/sessions symlink not created (optional — fs patch handles rewriting)"
    elif [[ -L /sessions ]]; then
        local current_target
        current_target=$(readlink /sessions)
        if [[ "$current_target" != "$sessions_dir" ]]; then
            log_warn "/sessions points to $current_target (expected $sessions_dir)"
            log_info "Updating /sessions symlink..."
            sudo ln -sfn "$sessions_dir" /sessions \
                && log_success "/sessions -> $sessions_dir" \
                || log_warn "Failed to update /sessions symlink"
        fi
    fi

    # Default configs if missing
    if [[ ! -f "$data_dir/config.json" ]]; then
        cat > "$data_dir/config.json" << 'CONF'
{
  "scale": 0,
  "locale": "en-US",
  "userThemeMode": "system",
  "hasTrackedInitialActivation": false
}
CONF
    fi

    if [[ ! -f "$data_dir/claude_desktop_config.json" ]]; then
        cat > "$data_dir/claude_desktop_config.json" << 'CONF'
{
  "preferences": {
    "chromeExtensionEnabled": true
  }
}
CONF
    fi

    # Desktop entry
    mkdir -p "$HOME/.local/share/applications"
    cat > "$HOME/.local/share/applications/claude.desktop" << EOF
[Desktop Entry]
Type=Application
Name=Claude
Comment=AI assistant by Anthropic
Exec=$HOME/.local/bin/claude-desktop %U
Icon=claude
Terminal=false
Categories=Utility;Development;Chat;
Keywords=AI;assistant;chat;anthropic;
StartupWMClass=Claude
MimeType=x-scheme-handler/claude;
EOF
    chmod +x "$HOME/.local/share/applications/claude.desktop"

    if command_exists update-desktop-database; then
        update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true
    fi

    if command_exists xdg-mime; then
        xdg-mime default claude.desktop x-scheme-handler/claude 2>/dev/null || true
    fi

    log_success "Environment configured"
}

# ============================================================
# Step 8b: WSL2 support (issue #136)
# ============================================================
#
# On WSL2, /usr/bin/xdg-open forwards URLs to Windows via interop. OAuth
# then opens in a Windows browser and the claude:// callback never reaches
# the Linux app. An opt-in wrapper at ~/.local/bin/xdg-open (earlier in
# PATH) routes claude:// to claude-desktop and http(s) to a Linux browser,
# falling through to the system xdg-open for everything else.

setup_wsl_support() {
    is_wsl || return 0
    log_info "WSL2 detected (/proc/version contains 'microsoft')"
    local wrapper="$HOME/.local/bin/xdg-open"
    if [[ -f "$wrapper" ]] && grep -q 'claude-cowork-wsl-xdg-open' "$wrapper" 2>/dev/null; then
        log_info "Updating existing WSL xdg-open wrapper"
    elif [[ -e "$wrapper" ]]; then
        log_warn "$wrapper exists and is not ours -- leaving it alone"
        return 0
    elif [[ "${INSTALL_WSL_XDG_OPEN:-0}" != "1" ]]; then
        if [[ -t 0 ]]; then
            echo "On WSL2, xdg-open forwards URLs to Windows, so Claude's OAuth"
            echo "callback (claude://) never reaches the Linux app. A wrapper at"
            echo "~/.local/bin/xdg-open can route claude:// to claude-desktop and"
            echo "http(s) to a Linux browser. It affects ALL apps in your session."
            local _ans
            read -r -p "Install the wrapper? [y/N] " _ans
            if [[ ! "$_ans" =~ ^[Yy] ]]; then
                log_info "Skipped. Re-run with --wsl-xdg-open to install later."
                return 0
            fi
        else
            log_info "Non-interactive install: skipping xdg-open wrapper (use --wsl-xdg-open)"
            return 0
        fi
    fi
    mkdir -p "$HOME/.local/bin"
    cat > "$wrapper" << 'WSLEOF'
#!/bin/bash
# claude-cowork-wsl-xdg-open: route claude:// to claude-desktop and web URLs
# to a Linux browser on WSL2; everything else falls through to the system
# xdg-open (which forwards to Windows via interop).
case "${1:-}" in
    claude://*) exec "$HOME/.local/bin/claude-desktop" "$1" ;;
    http://*|https://*)
        for b in "${BROWSER:-}" firefox chromium chromium-browser google-chrome brave-browser; do
            [[ -n "$b" ]] && command -v "$b" >/dev/null 2>&1 && exec "$b" "$@"
        done
        ;;  # no Linux browser found: fall through to the Windows browser
esac
exec /usr/bin/xdg-open "$@"
WSLEOF
    chmod +x "$wrapper"
    log_success "WSL xdg-open wrapper installed at $wrapper"
}

# ============================================================
# Step 9: Icon extraction (hicolor PNG from embedded .icns blobs)
# ============================================================

setup_icon() {
    local icns="$INSTALL_DIR/linux-app-extracted/resources/electron.icns"
    if [[ ! -f "$icns" ]]; then
        log_warn "electron.icns not found — skipping icon installation"
        return 0
    fi

    python3 - "$icns" << 'PYEOF' && log_success "App icon installed to hicolor theme" || log_warn "Icon extraction failed (non-fatal)"
import struct, os, sys
icns_path = sys.argv[1]
with open(icns_path, 'rb') as f:
    data = f.read()
size_map = {b'ic07': 128, b'ic08': 256, b'ic09': 512, b'ic10': 1024}
installed = []
offset = 8
while offset < len(data) - 8:
    chunk_type = data[offset:offset+4]
    chunk_size = struct.unpack('>I', data[offset+4:offset+8])[0]
    if chunk_size < 8:
        break
    chunk_data = data[offset+8:offset+chunk_size]
    px = size_map.get(chunk_type)
    if px and chunk_data[:8] == b'\x89PNG\r\n\x1a\n':
        d = os.path.expanduser(f'~/.local/share/icons/hicolor/{px}x{px}/apps')
        os.makedirs(d, exist_ok=True)
        with open(f'{d}/claude.png', 'wb') as out:
            out.write(chunk_data)
        installed.append(px)
    offset += chunk_size
if not installed:
    raise SystemExit('No PNG chunks found in .icns')
print(f"Installed sizes: {sorted(installed)}")
PYEOF

    if command_exists gtk-update-icon-cache; then
        gtk-update-icon-cache --force "$HOME/.local/share/icons/hicolor" 2>/dev/null || true
    fi
}

# ============================================================
# Doctor: preflight validation
# ============================================================

# The darwin automount-root regex that enable-cowork.py rewrites (#172): any
# lowercase alternation naming `home`, e.g. /^\/(net|home|network)(\/|$)/ in
# 5.11492.5. Left in place, every folder under /home is refused, so a linked
# claude.ai chat sees no home folders. (A Glob/Grep guard elsewhere in the
# bundle, /^\/(net|home)\//i, lacks the (\/|$) tail and doesn't match.)
AUTOMOUNT_DARWIN_RE='/\^[\]/[(]([a-z]+[|])*home([|][a-z]+)*[)][(][\]/[|][$][)]/'

# patched | unpatched | absent (this build has no darwin automount rule).
automount_patch_state() {
    local build_dir="$1"
    if grep -rqs --include='index.js' --include='index*.chunk-*.js' \
        'cowork-automount-patched' "$build_dir" 2>/dev/null; then
        echo patched
    elif grep -rqsE --include='index.js' --include='index*.chunk-*.js' \
        "$AUTOMOUNT_DARWIN_RE" "$build_dir" 2>/dev/null; then
        echo unpatched
    else
        echo absent
    fi
}

# Same for the O_NOFOLLOW patch: does the bundle still ask for macOS's
# O_NOFOLLOW_ANY, a flag Linux ignores, when it means "do not follow links"?
nofollow_patch_state() {
    local build_dir="$1"
    if grep -rqs --include='index.js' --include='index*.chunk-*.js' \
        'cowork-nofollow-patched' "$build_dir" 2>/dev/null; then
        echo patched
    elif grep -rqsE --include='index.js' --include='index*.chunk-*.js' \
        '=process\.platform===["`]darwin["`]\?536870912:' "$build_dir" 2>/dev/null; then
        echo unpatched
    else
        echo absent
    fi
}

# Runs bubblewrap with the options a device_bash call uses
# (stubs/cowork/bridge_sandbox.js): a user namespace with nested ones
# disabled, size-capped tmpfs mounts (/dev/shm, /tmp), a folder bound by fd
# with one hidden folder (a mode-000 read-only tmpfs) and one hidden file
# (/dev/null bound over it) inside, and a read-only /dev and root.
# Needs bubblewrap 0.10.0 or newer and unprivileged user namespaces.
bridge_bwrap_probe() {
    local roots=() d
    for d in bin sbin lib lib64 lib32; do
        if [[ -L "/$d" ]]; then
            roots+=(--symlink "$(readlink "/$d")" "/$d")
        elif [[ -d "/$d" ]]; then
            roots+=(--ro-bind "/$d" "/$d")
        fi
    done
    bwrap --unshare-user --disable-userns --unshare-pid --unshare-net \
        --die-with-parent --clearenv \
        --ro-bind /usr /usr "${roots[@]}" \
        --proc /proc --dev /dev \
        --size 1048576 --tmpfs /dev/shm --remount-ro /dev \
        --size 1048576 --tmpfs /tmp \
        --ro-bind-fd 3 /probe \
        --perms 0000 --size 4096 --tmpfs /probe/usr --remount-ro /probe/usr \
        --ro-bind /dev/null /probe/etc/passwd \
        --remount-ro / \
        -- /usr/bin/true 3</
}

# Where the app looks for bwrap, whatever PATH it or this script was started
# with (bridge_sandbox.js starts it with PATH=/usr/bin:/bin). A bwrap only in
# /usr/local/bin or ~/.local/bin is not found there.
BRIDGE_SANDBOX_PATH="/usr/bin:/bin"

# Why device_bash (commands from a linked claude.ai chat) can't run in its
# sandbox here, one reason per line; prints nothing when it can. The app
# refuses those commands rather than run them unsandboxed.
#   $1  LSM list file (default /sys/kernel/security/lsm)
#   $2  python used for the Landlock helper (default /usr/bin/python3)
bridge_sandbox_problems() {
    local lsm_file="${1:-/sys/kernel/security/lsm}"
    local python="${2:-/usr/bin/python3}"
    if ! PATH="$BRIDGE_SANDBOX_PATH" command -v bwrap >/dev/null 2>&1; then
        echo "bubblewrap (bwrap) is not installed in ${BRIDGE_SANDBOX_PATH//:/ or }"
    else
        local err rc=0
        err=$(PATH="$BRIDGE_SANDBOX_PATH" bridge_bwrap_probe 2>&1 >/dev/null) || rc=$?
        if [[ $rc -ne 0 ]]; then
            err="${err%%$'\n'*}"
            echo "the bubblewrap probe failed (needs bubblewrap 0.10.0+ and unprivileged user namespaces): ${err:-exit $rc}"
        fi
    fi
    if [[ ! -x "$python" ]]; then
        echo "$python is missing (it applies the delete guard for read-write folders)"
    fi
    local abi=""
    [[ -x "$python" ]] && abi=$("$python" -I -S -c "$LANDLOCK_ABI_PY" 2>/dev/null)
    if [[ -r "$lsm_file" ]]; then
        grep -qw landlock "$lsm_file" || echo "Landlock is not active (not listed in $lsm_file)"
    elif ! [[ "$abi" =~ ^[0-9]+$ && "$abi" -ge 1 ]]; then
        # No securityfs (some containers and VMs): the kernel's answer decides.
        echo "can't tell whether Landlock is active ($lsm_file is unreadable)"
    fi
    if [[ "$abi" == 1 ]]; then
        echo "Landlock here is ABI 1, and a read-write folder needs ABI 2 (Linux 5.19 or newer)"
    fi
}

# Prints the kernel's Landlock ABI version (syscall 444 on x86_64 and aarch64;
# the same query bridge_sandbox.js makes).
LANDLOCK_ABI_PY='import ctypes;l=ctypes.CDLL(None,use_errno=True);l.syscall.restype=ctypes.c_long;print(l.syscall(444,None,ctypes.c_size_t(0),ctypes.c_uint32(1)))'

doctor() {
    echo ""
    echo "=========================================="
    echo " Claude Desktop for Linux - Doctor"
    echo " Version: $VERSION"
    echo "=========================================="
    echo ""

    local ok=0 warn=0 fail=0

    check_launcher_resolution() {
        local cmd="$1"
        local expected="$2"
        local matches=""

        matches=$(which -a "$cmd" 2>/dev/null | awk '!seen[$0]++') || matches=""
        if [[ -z "$matches" ]]; then
            log_warn "$cmd launcher: not found in PATH"
            warn=$((warn + 1))
            return
        fi

        local first expected_real first_real
        first=$(printf '%s\n' "$matches" | head -1)
        expected_real=$(readlink -f "$expected" 2>/dev/null || printf '%s' "$expected")
        first_real=$(readlink -f "$first" 2>/dev/null || printf '%s' "$first")
        if [[ "$first" == "$expected" || "$first_real" == "$expected_real" ]]; then
            log_success "$cmd launcher: $first"
            ok=$((ok + 1))
        else
            log_warn "$cmd launcher resolves to $first (expected $expected)"
            warn=$((warn + 1))
        fi

        local extra
        extra=$(printf '%s\n' "$matches" | sed -n '2,10p')
        if [[ -n "$extra" ]]; then
            local divergent=""
            while IFS= read -r entry; do
                [[ -n "$entry" ]] || continue
                local entry_real
                entry_real=$(readlink -f "$entry" 2>/dev/null || printf '%s' "$entry")
                if [[ "$entry_real" != "$expected_real" ]]; then
                    divergent=1
                    break
                fi
            done <<< "$extra"

            if [[ -n "$divergent" ]]; then
                log_warn "$cmd has additional PATH entries: $(printf '%s' "$extra" | paste -sd ', ' -)"
                warn=$((warn + 1))
            fi
        fi
    }

    # --- Required binaries ---
    for cmd in git 7z node npm electron asar bwrap curl zstd; do
        if command_exists "$cmd"; then
            log_success "$cmd: $(command -v "$cmd")"
            ok=$((ok + 1))
        else
            log_error "$cmd: NOT FOUND"
            fail=$((fail + 1))
        fi
    done

    # --- Node.js version ---
    if command_exists node; then
        local node_ver
        node_ver=$(node --version | sed 's/v//' | cut -d. -f1)
        if [[ "$node_ver" -ge 18 ]]; then
            log_success "Node.js version: v$node_ver (>= 18)"
            ok=$((ok + 1))
        else
            log_error "Node.js version: v$node_ver (need >= 18)"
            fail=$((fail + 1))
        fi
    fi

    # --- npm tools that are installed but cannot run ---
    # See ensure_npm_tools_run.
    if command_exists asar && ! asar --version >/dev/null 2>&1; then
        log_error "asar: installed but does not run (current releases need Node.js 22.12+)"
        fail=$((fail + 1))
    fi
    local electron_pkg
    electron_pkg="$(npm_electron_dir)"
    if [[ -n "$electron_pkg" && ! -x "$electron_pkg/dist/electron" ]]; then
        log_error "Electron: the npm package is installed but its binary was never downloaded"
        log_error "  Fix (needs Node.js 22.12+): node $electron_pkg/install.js"
        fail=$((fail + 1))
    fi

    # --- Electron version vs the one this build ships with ---
    local el_state el_installed el_bundled
    read -r el_state el_installed el_bundled <<< "$(electron_version_state)" || true
    if [[ "$el_state" == ok ]]; then
        log_success "Electron version: $el_installed (build ships with $el_bundled)"
        ok=$((ok + 1))
    elif [[ "$el_state" == older ]]; then
        warn_if_electron_older
        warn=$((warn + 1))
    fi

    # --- Electron shared libraries ---
    # npm's electron dist links NSS/NSPR/ALSA that minimal installs lack
    # (issue #136). Skipped when there is no npm dist binary (e.g. Nix,
    # system electron) -- those package managers handle linkage themselves.
    local electron_dist=""
    if command_exists npm; then
        local npm_root
        npm_root=$(npm root -g 2>/dev/null)
        [[ -n "$npm_root" ]] && electron_dist="$npm_root/electron/dist/electron"
    fi
    if [[ ! -x "$electron_dist" ]]; then
        electron_dist="$HOME/.local/lib/node_modules/electron/dist/electron"
    fi
    if [[ -x "$electron_dist" ]] && command_exists ldd; then
        local missing_libs
        missing_libs=$(ldd "$electron_dist" 2>/dev/null | awk '/not found/ {print $1}' | paste -sd ', ' -)
        if [[ -n "$missing_libs" ]]; then
            log_error "Electron shared libraries missing: $missing_libs"
            log_error "  On Debian/Ubuntu: sudo apt install -y libnspr4 libnss3 libasound2t64 (or libasound2)"
            fail=$((fail + 1))
        else
            log_success "Electron shared libraries: all resolved"
            ok=$((ok + 1))
        fi
    fi

    # --- Claude Code CLI ---
    local claude_found=""
    for p in \
        "$HOME/.local/bin/claude" \
        "$HOME/.npm-global/bin/claude" \
        "/usr/local/bin/claude" \
        "/usr/bin/claude" \
        "/snap/bin/claude" \
        "/home/linuxbrew/.linuxbrew/bin/claude" \
        "$HOME/.linuxbrew/bin/claude"; do
        if [[ -x "$p" ]]; then
            claude_found="$p"
            break
        fi
    done
    # Also check claude-code-vm under XDG config
    local vm_root="${XDG_CONFIG_HOME:-$HOME/.config}/Claude/claude-code-vm"
    if [[ -z "$claude_found" && -d "$vm_root" ]]; then
        claude_found=$(find "$vm_root" -name claude -type f -executable 2>/dev/null | head -1)
    fi
    # Same PATH fallback as the runtime resolver (nvm, volta, custom prefixes)
    if [[ -z "$claude_found" ]] && command_exists claude; then
        claude_found="$(command -v claude)"
    fi
    if [[ -n "$claude_found" ]]; then
        log_success "Claude binary: $claude_found"
        ok=$((ok + 1))
    else
        log_warn "Claude binary: not found (Cowork will download it on first run)"
        warn=$((warn + 1))
    fi

    # --- /sessions symlink ---
    # Note: the fs path redirect patch in frame-fix-wrapper.js rewrites
    # /sessions/ paths to SESSIONS_BASE at runtime, so the symlink is
    # optional. It's still created when possible for compatibility.
    if [[ -L /sessions ]]; then
        local target
        target=$(readlink /sessions)
        log_success "/sessions symlink -> $target"
        ok=$((ok + 1))
    elif [[ -d /sessions ]]; then
        log_warn "/sessions exists but is a directory (should be a symlink)"
        warn=$((warn + 1))
    else
        log_warn "/sessions symlink not present (optional — fs patch handles path rewriting)"
        warn=$((warn + 1))
    fi

    # --- Secret service (D-Bus) ---
    if dbus-send --session --print-reply --dest=org.freedesktop.DBus /org/freedesktop/DBus \
         org.freedesktop.DBus.NameHasOwner string:"org.freedesktop.secrets" 2>/dev/null \
         | grep -q "boolean true"; then
        log_success "Secret service (org.freedesktop.secrets): available"
        ok=$((ok + 1))
    else
        if is_wsl; then
            log_warn "Secret service: not available (expected on WSL2 -- credentials use the basic password store; re-login after each WSL restart. Enable systemd + gnome-keyring to persist.)"
        else
            log_warn "Secret service: not available (will fall back to basic password store)"
        fi
        warn=$((warn + 1))
    fi

    # --- WSL2 ---
    if is_wsl; then
        log_info "WSL detected (/proc/version contains 'microsoft')"
        local wsl_wrapper="$HOME/.local/bin/xdg-open"
        if [[ -f "$wsl_wrapper" ]] && grep -q 'claude-cowork-wsl-xdg-open' "$wsl_wrapper" 2>/dev/null; then
            log_success "WSL xdg-open wrapper: installed"
            ok=$((ok + 1))
            local wsl_browser=""
            for b in firefox chromium chromium-browser google-chrome brave-browser; do
                if command_exists "$b"; then wsl_browser="$b"; break; fi
            done
            if [[ -z "${BROWSER:-}" && -z "$wsl_browser" ]]; then
                log_warn "No Linux browser found: http(s) URLs still open in Windows; copy the claude:// callback URL into the terminal manually after OAuth"
                warn=$((warn + 1))
            fi
        else
            log_warn "WSL xdg-open wrapper: not installed -- OAuth opens in a Windows browser and the claude:// callback may never reach the app. Run: ./install.sh --wsl-xdg-open"
            warn=$((warn + 1))
        fi
    fi

    # --- Asar version vs last tested ---
    local sentinel="$INSTALL_DIR/.installed-asar-version"
    local last_tested
    last_tested=$(compat_read_last_tested "$INSTALL_DIR/COMPAT.md")
    if [[ -f "$sentinel" ]]; then
        local installed
        installed=$(head -n1 "$sentinel" | tr -d '[:space:]')
        if [[ -n "$installed" && -n "$last_tested" ]]; then
            if compat_version_is_newer "$installed" "$last_tested"; then
                log_warn "Asar version: $installed (newer than last tested $last_tested -- see COMPAT.md)"
                warn=$((warn + 1))
            elif [[ "$installed" == "$last_tested" ]]; then
                log_success "Asar version: $installed (matches last tested)"
                ok=$((ok + 1))
            else
                log_success "Asar version: $installed (older than last tested $last_tested)"
                ok=$((ok + 1))
            fi
        fi
    else
        log_warn "Asar version sentinel not found; run install.sh to seed it"
        warn=$((warn + 1))
    fi

    # --- Extracted app ---
    local app_dir="${INSTALL_DIR}/linux-app-extracted"
    if [[ -d "$app_dir/.vite/build" ]]; then
        log_success "Extracted app: $app_dir"
        ok=$((ok + 1))
        # Check cowork patch. On split-entry builds the platform gate — and so
        # the marker — lives in a chunk, not in the index.js shim, so grepping
        # index.js alone always reported "not applied" on a correctly patched
        # install and sent users into a pointless reinstall.
        if grep -rqs --include='index.js' --include='index*.chunk-*.js' \
            'cowork-patched' "$app_dir/.vite/build" 2>/dev/null; then
            log_success "Cowork patch: applied"
            ok=$((ok + 1))
        else
            log_warn "Cowork patch: not applied (run install.sh to apply)"
            warn=$((warn + 1))
        fi
        # Check the automount patch (#172). Unpatched, the darwin rule refuses
        # everything under /home: a linked claude.ai chat lists no home folders.
        case "$(automount_patch_state "$app_dir/.vite/build")" in
            patched)
                log_success "Automount patch: applied"
                ok=$((ok + 1))
                ;;
            unpatched)
                log_warn "Automount patch: not applied -- folders under /home are refused, so a linked claude.ai chat sees no home folders (re-run install.sh; if this warning stays, this checkout's enable-cowork.py does not recognise this build's rule: update the checkout)"
                warn=$((warn + 1))
                ;;
        esac
        # launch.sh does not apply this one, so an updated checkout alone
        # leaves an existing install without it.
        case "$(nofollow_patch_state "$app_dir/.vite/build")" in
            patched)
                log_success "O_NOFOLLOW patch: applied"
                ok=$((ok + 1))
                ;;
            unpatched)
                log_warn "O_NOFOLLOW patch: not applied -- the app follows symbolic links where it means to refuse them (re-run install.sh)"
                warn=$((warn + 1))
                ;;
        esac
        # Check stubs
        if [[ -f "$app_dir/node_modules/@ant/claude-swift/js/index.js" ]]; then
            log_success "Swift stub: installed"
            ok=$((ok + 1))
        else
            log_error "Swift stub: MISSING"
            fail=$((fail + 1))
        fi
    else
        log_warn "Extracted app: not found at $app_dir (run install.sh)"
        warn=$((warn + 1))
    fi

    # --- device_bash sandbox (commands from a linked claude.ai chat) ---
    local bridge_problems
    bridge_problems=$(bridge_sandbox_problems)
    if [[ -z "$bridge_problems" ]]; then
        log_success "device_bash sandbox: bubblewrap, Landlock and python3 ready"
        ok=$((ok + 1))
    else
        log_warn "device_bash sandbox: can't run here, so commands from a linked claude.ai chat will be refused: $(paste -sd ';' - <<< "$bridge_problems" | sed 's/;/; /g')"
        warn=$((warn + 1))
    fi

    # --- Python (optional, for enable-cowork.py) ---
    if command_exists python3; then
        local py_ver
        py_ver=$(python3 --version 2>&1 | awk '{print $2}')
        log_success "Python: $py_ver (optional)"
        ok=$((ok + 1))
    else
        log_warn "Python 3: not found (needed for enable-cowork.py patch)"
        warn=$((warn + 1))
    fi

    # --- Optional: notify-send ---
    if command_exists notify-send; then
        log_success "notify-send: $(command -v notify-send)"
        ok=$((ok + 1))
    else
        log_warn "notify-send: not found (desktop notifications won't work)"
        log_info "  Install: $(install_hint notify-send)"
        warn=$((warn + 1))
    fi

    # --- Launcher resolution ---
    check_launcher_resolution "claude-desktop" "$HOME/.local/bin/claude-desktop"
    check_launcher_resolution "claude-cowork" "$HOME/.local/bin/claude-cowork"

    echo ""
    echo "=========================================="
    echo -e " ${GREEN}$ok passed${NC}  ${YELLOW}$warn warnings${NC}  ${RED}$fail failed${NC}"
    echo "=========================================="
    echo ""
    if [[ $fail -gt 0 ]]; then
        echo "Fix the failures above, then re-run: ./install.sh --doctor"
        return 1
    elif [[ $warn -gt 0 ]]; then
        echo "Warnings are non-fatal but may affect some features."
        return 0
    else
        echo "Everything looks good."
        return 0
    fi
}

# ============================================================
# Main
# ============================================================

usage() {
    cat << 'USAGE'
Usage: ./install.sh [options] [path/to/Claude.dmg|zip]

  --update          Re-fetch Claude Desktop and re-apply stubs and patches
  --force, --yes    Skip the download confirmation prompt
  --doctor          Run preflight diagnostics and exit
  --wsl-xdg-open    Install the WSL2 OAuth/xdg-open wrapper and exit
  -h, --help        Show this help and exit

Environment: CLAUDE_ARCHIVE, CLAUDE_INSTALL_DIR, CLAUDE_REPO_URL, CLAUDE_REPO_REF
USAGE
}

main() {
    local archive_arg=""
    local update_only=0
    for arg in "$@"; do
        case "$arg" in
            -h|--help)
                usage
                exit 0
                ;;
            --doctor)
                doctor
                exit $?
                ;;
            --update)
                update_only=1
                ;;
            --force|--yes)
                INSTALL_FORCE=1
                ;;
            --wsl-xdg-open)
                # Standalone action: install just the WSL xdg-open wrapper.
                # (During a full install on WSL2 the wrapper is offered
                # interactively, or forced with INSTALL_WSL_XDG_OPEN=1.)
                is_wsl || die "--wsl-xdg-open: not running under WSL (no 'microsoft' in /proc/version)"
                INSTALL_WSL_XDG_OPEN=1
                setup_wsl_support
                exit $?
                ;;
            -*)
                # Otherwise a mistyped flag is taken for the archive path, and
                # is only refused after dependencies and the repo were updated.
                die "Unknown option: $arg (see --help)"
                ;;
            *)
                if [[ -n "$archive_arg" ]]; then
                    die "Unexpected argument: $arg"
                fi
                archive_arg="$arg"
                ;;
        esac
    done

    # Positional arg → CLAUDE_ARCHIVE (CLAUDE_DMG kept for backward compat)
    if [[ -n "$archive_arg" && -z "${CLAUDE_ARCHIVE:-}" && -z "${CLAUDE_DMG:-}" ]]; then
        export CLAUDE_ARCHIVE="$archive_arg"
    fi

    echo ""
    echo "=========================================="
    echo " Claude Desktop for Linux - Installer"
    echo " Version: $VERSION"
    echo "=========================================="
    echo ""

    if [[ $EUID -eq 0 ]]; then
        die "Do not run as root."
    fi

    # Step 1: Dependencies
    install_dependencies
    echo ""

    # Step 2: Clone/update repo
    setup_repo
    echo ""

    # --update flow: re-fetch the asar, re-extract, re-apply stubs and
    # patches, re-seed the version sentinel, regenerate the launcher. Skip
    # env/icon setup (already in place from the original install).
    if [[ "$update_only" -eq 1 ]]; then
        local archive_path="$WORK_DIR/Claude.archive"
        get_archive "$archive_path"
        echo ""
        extract_archive "$archive_path"
        echo ""
        install_stubs
        echo ""
        apply_patches
        echo ""
        seed_version_sentinel
        echo ""
        # Regenerate the launcher too: it is generated code, and fixes to it
        # (flag handling, the quoted heredoc of #176) otherwise only reach an
        # install that is re-run from scratch.
        create_launcher
        echo ""
        warn_if_electron_older
        log_info "Update complete. Restart claude-desktop to pick up the new asar."
        exit 0
    fi

    # Step 3: Get Claude archive (ZIP or DMG)
    local archive_path="$WORK_DIR/Claude.archive"
    get_archive "$archive_path"
    echo ""

    # Step 4: Extract archive -> linux-app-extracted/
    extract_archive "$archive_path"
    echo ""

    # Step 5: Bake stubs into node_modules
    install_stubs
    echo ""

    # Step 6: Apply patches
    apply_patches
    echo ""

    # Step 7: Create launcher
    create_launcher
    echo ""

    # Step 8: Desktop entry + user dirs
    setup_environment
    echo ""

    # Step 8b: WSL2 support (no-op outside WSL)
    setup_wsl_support
    echo ""

    # Step 9: Icon extraction
    setup_icon
    echo ""

    # Step 9b: Seed version sentinel for COMPAT.md launcher warnings
    seed_version_sentinel
    echo ""

    # Step 10: Preflight validation
    log_info "Running post-install checks..."
    doctor || true
    echo ""

    # Done
    echo "=========================================="
    echo -e "${GREEN} Installation Complete!${NC}"
    echo "=========================================="
    echo ""
    echo "Launch Claude:"
    echo "  claude-desktop       (or claude-cowork)"
    echo ""
    echo "Options:"
    echo "  claude-desktop --debug      Foreground, verbose IPC logging + CLI I/O trace"
    echo "  claude-desktop --devtools   Foreground, with DevTools"
    echo "  claude-desktop --inspect    Foreground, Node inspector on 127.0.0.1:9229"
    echo "  claude-desktop --doctor     Run preflight diagnostics"
    echo "  claude-desktop --update     Re-fetch the Claude Desktop asar"
    echo "  bash install.sh --force     Skip the download confirmation prompt"
    echo "  bash install.sh --wsl-xdg-open  Install the WSL2 OAuth/xdg-open wrapper"
    echo ""
    echo "Update:"
    echo "  claude-desktop --update                    (preferred)"
    echo "  cd $INSTALL_DIR && git pull && bash install.sh --update"
    echo ""
    echo "Compatibility:"
    echo "  See COMPAT.md for the tested asar versions matrix."
    echo "  The launcher prints a [WARN] line once if your installed"
    echo "  asar is newer than the last tested version."
    echo ""
    echo "Installed: $INSTALL_DIR"
    echo "Logs:      \${XDG_STATE_HOME:-~/.local/state}/claude-cowork/logs/startup.log"
    echo ""
    echo "Make sure ~/.local/bin is on your PATH."
    echo ""
}

# Run main only when executed. `return` succeeds only in a sourced file, and
# unlike a BASH_SOURCE comparison it stays true for `curl ... | bash`, where
# BASH_SOURCE is unset. Sourcing is for tests (tests/test-extract-swap.sh
# drives extract_archive against a fixture tree).
if ! (return 0 2>/dev/null); then
    main "$@"
fi
