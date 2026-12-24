# Compatibility

This file tracks which Claude Desktop asar versions have been verified
to work with claude-cowork-linux. `install.sh` and the launcher grep the
machine-readable lines below; the table further down is for humans.

<!-- machine-readable; do not remove the next two lines -->
<!-- LAST_TESTED_ASAR_VERSION=1.26832.0 -->
<!-- LAST_TESTED_DATE=2026-08-07 -->

## Tested versions

| Asar      | Status     | Date       | Notes                                                |
|:----------|:-----------|:-----------|:-----------------------------------------------------|
| 1.6259.1  | [OK]       | 2026-05-14 | v5.1.0 baseline. Activity stubs and bridge rails verified via test suite. |
| 1.6608.2  | [PARTIAL]  | 2026-05-07 | `/setup-cowork` reports "Unsupported platform: linux-x64" -- see issue #114. |
| 1.6700.0  | [UNTESTED] | -          | Not yet exercised by any contributor.                |
| 1.19367.0 | [OK]       | 2026-07-15 | First **split-entry** build: `index.pre.js` + `index.js` shim that require()s the real code from `index.chunk-*.js`. Requires the entry-routing fix (#154/#157) and chunk-aware patching (install.sh/launch.sh/enable-cowork.py discover and patch the chunk; identifier matching generalized for per-build minifier rotation). End-to-end launch + Cowork session reported by contributors in #152/#154; patch logic covered by `tests/test-cowork-patch.sh`. Not re-exercised via a GUI session by a maintainer. |
| 1.20186.0 | [PARTIAL]  | 2026-07-15 | Split-entry bundle; installer/launcher patching applies as on 1.19367.0. The **AUR** `PKGBUILD` still needs split-bundle handling and a `package.json` `main` rewrite -- see #156. Contributor reports the packed app reaches startup and passes the test suite on this version. |
| 1.22209.x | [PARTIAL]  | 2026-07-23 | Two contract changes land here, both handled in #160. CoworkSpaces file ops changed from `(path)` to `(spaceId, path)` (the stubs accept both shapes, so a rollback still works), and artifact/upload/attachment/transcript writes moved to a native safe-fs API (`openRootDir` + `*Beneath`), implemented for Linux in `stubs/@ant/claude-native/safe_fs.js`. Contributor-reported live; not exercised by a maintainer. |
| 1.24012.9 | [PARTIAL]  | 2026-08-01 | Local MCP servers failed to connect ("Server disconnected" before any JSON-RPC): the bundle routes MCP spawns through the macOS disclaimer wrapper, which our unwrap rejected for user-installed binaries, and `realpath` walked npm-global shims out of the allowlist entirely (#164). Fixed by removing the unwrap's per-callsite carve-out so admission runs through the one shared rule, and by admitting user binaries the user declared as MCP servers instead of any file sitting in a user-writable directory. Contributor-reported; fix not exercised by a maintainer on this build. The 1.24012.1 `DeviceRegistry` blocker below is unrelated and still applies. |
| 1.24012.1 | [PARTIAL]  | 2026-07-24 | Cowork sessions fail to link: the asar's own `DeviceRegistry.signCreateSessionBind` throws "device not registered (no row-PK for this account)", producing the "Couldn't link this session to a computer" banner. Not stubbable -- signing that binding here would forge a device-identity check (see #161). `BuddyBleTransport.reportState`, reported alongside it, is stubbed as a no-op. |
| 1.26832.0 | [OK]       | 2026-08-07 | Patching restored after three regressions that together made every patch silently no-op (installer reported "Cowork patch matched no target"). (a) A second chunk series, `index2.chunk-<hash>.js`, now carries the Cowork platform gate — `ke()` here. (b) The minifier switched to backtick template literals (`` `darwin` ``, `` `hidden` ``), so every double-quote-anchored pattern missed; the gate also uses `let` and a bare `throw Error(`, and minified values gained dots/negations (`r.default`, `!1`). (c) Chunks require() each other transitively, so following only the shim's requires missed 202 of 333 chunks — the `--effort` builder in `index2.chunk-Cqfh0Vpp.js` among them. With those fixed: app launches, all 8 launch.sh patches apply, `[Cowork] Linux support enabled`, 21 CoworkSpaces handlers registered, and all four `cowork-startup` rails report ok. Verified on Manjaro + Cinnamon/X11, Electron 43.1.1, Node 26, built both via `install.sh` and via `makepkg` from the PKGBUILD. Sign-in through the `claude://` callback works and live Cowork sessions are reported working in day-to-day use by the contributor, on the account that hit this. Note the UI moved upstream between 1.1.x and here: Cowork is no longer a top-level tab but a `Chat`/`Cowork` mode toggle on the composer — its presence is a useful signal that the platform gate is patched, since stock upstream shows Chat only. The 1.24012.1 device-binding failure below was **not** reproduced on this build, but nobody deliberately re-tested that path, so treat #161 as unconfirmed here rather than fixed. |
| 1.28929.0 | [PARTIAL]  | 2026-08-14 | Contributor-reported in #171 against an **independent** fix for the same three 1.26832.0 breakages, not against the code in this tree. The patching landed here is a superset of what that report needed — quote-agnostic gate matching, the `index2.chunk-*` series, and auxiliary passes that no longer key off the gate's own chunk — so it is expected to apply, but nobody has run this tree against this build. Reported working on Fedora 44 + GNOME Wayland, Electron 43.2.0: update/extract/repack, Cowork session start, and tool permission prompts. **One known gap:** internal MCP Apps (Visualize) need host `Read` to reach SDK-spooled results under `.claude/projects/*/tool-results/*`, which Linux's safe-path resolver rejects before the allowed-root check runs. That fix was not carried over — it rewrites security-sensitive path resolution and is tracked separately in #172. |
| 1.30096.5 | [PARTIAL]  | 2026-09-02 | Contributor-reported in #187 (Ubuntu 24.04, Electron 42.1.0, Node 24 for `install.sh`), with the app running and signed in. What the report establishes is the **Claude-in-Chrome bridge**: the bundle picks between Electron's `net.WebSocket` and the bundled `ws` package behind a remote feature flag, and Electron 42.1.0 has no `net.WebSocket` at all, so with the flag on every connect attempt threw `o.net.WebSocket is not a constructor` 21 ms in and the bridge gave up after 100 retries. Easy to misread as an extension sign-in problem; it is neither auth nor network. Two `patch-index.sh` passes (#187) gate that choice on `typeof require("electron").net.WebSocket` and fall through to the `ws` transport the code already uses when the flag is off. With them applied the extension pairs and tool calls complete end to end. Both sites verified against the real chunk (rewrite, idempotent, `PATCH_INDEX_STRICT_SYNTAX=1` clean) and live by the contributor; not exercised by a maintainer. The 1.40609.0 `--` separator below was not part of this report. No pinning row -- see below. |
| 1.40609.0 | [PARTIAL]  | 2026-09-01 | Contributor-reported in #185/#186 (CachyOS + KDE Plasma/Wayland, Electron 42.1.0, Node 26.7.0; `install.sh --doctor` 20 passed, 1 warning). **Argv-shape change:** the bundle now invokes the disclaimer wrapper as `disclaimer -- <cmd> [args...]`, and the CLI it hands over lives at `claude-code/<ver>/claude.app/Contents/MacOS/claude`. `resolveDisclaimerCommand()` read the command from `args[0]`, saw `--`, could not resolve it (`[exec-capability] BLOCKED (unresolvable): --`), and fell through to the fail-closed disclaimer stub, so every Cowork session died on spawn with exit 127 and the "Claude Code crashed" banner. #186 skips a leading separator before the command is read; admission is unchanged, and a path refused before is still refused behind the separator. `launch.sh`'s Code-tab Mach-O replacement is not the lever on this build: it only matches the flat `claude-code/<ver>/claude` layout, and the bundle re-downloads the macOS binary at session start anyway. Contributor confirms sessions spawn after the fix; not exercised by a maintainer. No pinning row -- see below. |
| 1.46388.3 | [UNTESTED] | 2026-09-05 | Reported failing in #189 via the **AUR** package, and the failure was not this version's fault: `makepkg` aborted with `Platform-gate function not found in .../.vite/build/index.js`, which is what a recipe that patches `index.js` alone prints on any split-entry bundle. The AUR listing was pinned at `pkgrel` 10 (its last successful publish, 2026-03-26) while chunk sweeping landed in `pkgrel` 12 -- the publish workflow had been failing on a malformed `AUR_SSH_KEY` since 2026-04-23. Because `source=` clones this repo unpinned, the reporter ran a current `enable-cowork.py` from an old `build()`. A second reporter on the same issue puts the gate at `EIn()` in `index.chunk-CDE6UiKb.js` on the asar bundled with Claude Desktop 2.110.0, which `enable-cowork.py`'s regex fallback matches (covered by `tests/test-cowork-patch.sh` section 7). **Still `[UNTESTED]`:** nobody has reported a successful build on this version, and the fix for #189 makes the failure legible rather than proving the bundle works. Do not read this row as a green light. Separately, #190 reports bridge file write-back failing on this build with `ERR_INVALID_ARG_TYPE`: `openBeneath()` returned an `fs.promises` FileHandle where the bundle drives a raw numeric fd through the `node:fs` callback APIs. Fixed by returning a raw fd; the contributor exercised that end to end on a real install, against the version before this tree hardened the `*Beneath` ops (pinned-parent anchoring, fd-based mode copy). Status left as is: that report is of the write path, not a full Cowork session. No pinning row -- see below. |
| 2.7032.0  | [UNTESTED] | 2026-09-24 | Contributor-reported in #195 (Arch + KDE Plasma/Wayland, AUR package, system Electron) with three packaging failures, each fixed here but not yet run against this bundle by a maintainer. (1) Launch died on `systemPreferences.registerDefaults is not a function` (also #191 on 2.110.0); the rest of the darwin-only `systemPreferences` surface is now stubbed in one pass with refusing answers to every capability question. (2) **Argv-shape change:** the bundle invokes the wrapper as `disclaimer --pgroup -- <cmd> [args...]`. `resolveDisclaimerCommand()` read `--pgroup` as the command (`[exec-capability] BLOCKED (unresolvable): --pgroup`), and the AUR `Helpers/disclaimer` then ran `exec --pgroup` (exit 2). Flags before the separator are now consumed when every one is flag-shaped; the AUR script was also made fail-closed, since it used to `exec` any command the registry refused. `--pgroup` is ignored, not emulated. (3) The AUR package installed no icon for `Icon=claude-cowork`. No pinning row -- see below. |
| 18.35363.2 | [UNTESTED] | 2026-12-06 | Reported failing in #209 on 18.19841.1 via the **AUR** package (Arch + KDE Plasma, Electron 44): launch died on `systemPreferences.setUserDefault is not a function`. **Entry-point change:** `package.json` `main` is now `.vite/build/launcher.js`, not `.vite/build/index.pre.js`, so neither `PKGBUILD` nor `launch.sh` repointed it and `frame-fix-wrapper.js` never loaded. `launcher.js` only sets up a V8 compile cache for the shipped macOS/Windows bytecode and then `require()`s `./index.pre.js`, which `frame-fix-entry.js` loads itself; both scripts now rewrite either name, and the recipe fails the build on any other. The bundle also ships no top-level `Resources/*.json` (i18n lives inside the asar), which aborted `package()`. Checked statically against the real 18.35363.2 bundle, not launched: the entry rewrite applies, `patch-index.sh` passes its strict syntax check, and `enable-cowork.py --sweep` finds the platform gate. **Needs Node 24+ at build time:** under Node 22, 93 of the unpatched chunks already fail `node --check`. Three `patch-index.sh` passes find no target here (titlebar options, `--effort`, the bridge `net.WebSocket` fallback), and the automount check is the `(net|home|network)` form of #210. The reporter confirms the app starts with the entry-point workaround; nobody has run this tree against this build. |
| 19.28495.1 | [PARTIAL]  | 2026-12-16 | Contributor-tested in #215 on openSUSE Tumbleweed + KDE Plasma 6 Wayland, Electron 44 (npm), Node 26, with that PR's own safe-fs and add-on stubs: the app starts without `is not a function` errors and the startup log no longer shows `[download] not placed` or `[rc-serve] owed deletes`. The bundle treats safe-fs roots as directory fds and calls more `*Beneath` ops than 18.x. This tree covers the same calls with the implementations from #222, not run on this build. Not verified: sign-in flow, Cowork sessions, downloads and attachments in use, printing. No pinning row. |
| 19.39161.7 | [PARTIAL]  | 2026-12-22 | First **19.x** build run against this tree, contributor-verified in the GUI (Ubuntu 24.04 + GNOME Wayland, npm Electron **45.7.0** -- the bundle's own Electron -- with `--no-sandbox`), installed from the first-party `.zip` pinned below. **Needs Electron >= 45:** the bridge (Claude-in-Chrome, remote control, voice) now uses `net.WebSocket` with no `ws` fallback (the `forceWs` passes in `patch-index.sh` find no target), and internal windows load `claude-ui://bundle/...` through `protocol.registerSource`, called outside its try. npm Electron 42.1.0 has neither, so internal windows load blank; 45.7.0 has both (probed headless). `install.sh` only installs Electron when none is present, so an existing 42.x install has to be upgraded by hand. Layout: `main` is `launcher.js` (as on 18.x); 1235 `index.chunk-*` files; platform gate `v6a()` in `index.chunk-gi3tjcrw.js`; IPC origin guards are 2 factory sites (helper `CMe`) plus 6 inline in `index.chunk-ikp0o06d.js`; the preloads carry 1 + 9 validators, none natively `file:`-exempt; the automount check is the `(net|home|network)` form; `--effort` is a single `--effort=` argv element, so that pass finds no target (harmless). The report ran this tree plus #222, #223 and #224. Their fixes are now in the tree: two main-process validators accept `claude-ui://bundle` only when packaged (`patch-index.sh`); `@ant/claude-native` gained `verifyLeafBeneath` -- without it every open of an existing file threw "older than safe-fs expects" -- plus `symlinkBeneath`, `mountsInMacFolder`, `anyProcessRunsFrom` and the 47 optional add-on calls the bundle makes as `loader()?.X()`, e.g. `getFrontmostAppInfo`, which broke sending in the Code tab; and `frame-fix-wrapper.js` stubs `app.isActive`, read on the first window focus at launch, and `app.setActivationPolicy`. One differs from what the contributor ran: #223 patched the disclaimer wrap out of the worker bundles and disabled the new `ChildProcess.prototype.spawn` hook that reroutes script spawns into the exit-127 stub; here the wrap stays and `stubs/cowork/spawn_gate.js` answers it through the exec registry in every process. In the contributor's run, Cowork session start with Opus 5.6, MCP servers connected, and the Code tab work; the contributor also reports the tool consent prompt, About, find-in-page and Chrome pairing working. **Why `[PARTIAL]`:** `launch.sh --perf` cannot work on this build -- the app exits when given `--remote-debugging-port` -- and the report does not cover the whole checklist: it was an `install.sh --update` over an existing install (not a first run), with an existing login (the `claude://` OAuth callback was not exercised), and neither the in-app shell / PTY panel nor an explicit MCP tool call was checked. Not exercised by a maintainer. |
| 20.3155.1 | [UNTESTED] | 2026-12-24 | What the download page served on release day. Built with the **AUR** recipe's own `prepare`, `build` and `package` steps (Node 24.24.0) and started as packaged, on Electron 45.8.2 (the bundle's own version) under Xvfb in an Ubuntu 24.04 container: the main window opens and the log has no `is not a function`, `ENOENT` or `BLOCKED` lines. **Not signed in**, since the container could not reach claude.ai, so chats, the Code tab and Cowork sessions are all unverified. Patch sites match 19.x: one platform gate, 6 IPC origin guards, one automount check, one no-follow open flag; the passes that find no target are the same ones as on 19.39161.7. Two add-on calls are new. `guardMacEmojiButton` is optional and only logs that it is missing. `typeTextPacedInFront` types text for computer use, which the stubs do not implement on any build. Likely needs Electron >= 45, as 19.39161.7 does. |

Status legend:

- `[OK]`       -- end-to-end exercised, ships clean.
- `[PARTIAL]`  -- launches and most features work, but at least one known regression. See Notes.
- `[FAIL]`     -- known to be broken; do not update to this version.
- `[UNTESTED]` -- no contributor has reported results.

## Pinning a tested version

This project never hosts or redistributes the Claude Desktop archive --
the binary is Anthropic's and the installer always fetches it from
Anthropic's own CDN (the same place `claude-desktop --update` pulls the
latest from). What we *can* record here is a pointer to a known-good
build plus its checksum, so that if the latest CDN release regresses you
can fetch the last tested version yourself and verify the bytes match
what was exercised.

| Asar      | CDN URL (Anthropic)                                                                                   | SHA-256 |
|:----------|:------------------------------------------------------------------------------------------------------|:--------|
| 1.6259.1  | `https://downloads.claude.ai/releases/darwin/universal/1.6259.1/Claude-5095e7dddcba4ca974d351ee397e17d204814f07.dmg` | `98c9de8dde01f083b73e7ef08cfaf7adfd2c1386e88d2995b4202dea1a31e898` |
| 1.19367.0 | `https://downloads.claude.ai/releases/darwin/universal/1.19367.0/Claude-1a5be1fbf83d1832486e03a667557c18f0a0ec7a.dmg` | `<pending>` |
| 1.26832.0 | `https://downloads.claude.ai/releases/darwin/universal/1.26832.0/Claude-056ee2be623b207f6a4d24dfb1b2fb5a82db0ecf.zip` | `6b0f2c51c5e1c3f6db3885233ad96e48f92e61438b0bd9892c69f2ea11c54950` |
| 1.28929.0 | `https://downloads.claude.ai/releases/darwin/universal/1.28929.0/Claude-d1a6bcd4ef8627d603a8290548a984220b6701cf.zip` | `d56ea682de438242b9fd142b0e4f8b55ba65c01a4ab22def02e881ef924bde8a` |
| 19.39161.7 | `https://downloads.claude.ai/releases/darwin/universal/19.39161.7/Claude-8886f361d995f1da5d3c7526d77094a0002371a4.zip` | `5265b8b87b72ee58b4412ead3fb6dcd438b27dece71f0cb2b9d71ce5fe4a866f` |

The URL for each release embeds a per-release hash, so it cannot be
constructed from the version number -- a build has a pinnable URL only if
someone recorded it here. `install.sh` reads this table: when you answer
`t` ("show instructions for installing the tested version") at the
download prompt, it prints the recorded URL and checksum for
`LAST_TESTED_ASAR_VERSION` directly, and tells you plainly when there is
no row rather than printing a placeholder you cannot fill in (#165).

The 1.19367.0 URL was contributed in #165 and has not been re-fetched or
checksummed by a maintainer; it is a `.dmg`, so the LZFSE note below may
apply. If you download it, please compute the SHA-256 and open a PR
filling in the `<pending>` cell.

The 1.26832.0 row was contributed in #167 and re-checked live there (HTTP
200, `application/zip`, 350467183 bytes); the SHA-256 is of the archive
that build was actually verified against.

The 1.28929.0 row was contributed in #171. Neither its URL nor its
checksum has been re-fetched here, so treat it as a contributor pointer
until someone verifies the bytes. `LAST_TESTED_ASAR_VERSION` deliberately
stays at 1.26832.0: that is the newest build exercised end-to-end against
*this* tree, and the machine-readable line drives the installer's
"newer than tested" warning, so moving it to a version nobody has run
here would suppress a warning that is still earned.

The 19.39161.7 row was contributed in #224: the SHA-256 is that of the
file the contributor downloaded on 2026-12-22 and installed from. It does
not move `LAST_TESTED_ASAR_VERSION` either, for the same reason, and that
build needs Electron >= 45, which the installer does not enforce.

Neither 1.30096.5 (#187) nor 1.40609.0 (#185) has a pinning row: those
reports recorded the version but not the CDN URL they downloaded from,
and the URL embeds a per-release hash that cannot be reconstructed here.
If you have either archive, please open a PR adding its URL and
`sha256sum`.

To pin and verify a tested version:

```sh
# 1. Download the tested build directly from Anthropic's CDN. Use -o to name
#    the file predictably; curl -fLO would keep the long hash-based filename.
#    The last tested build, 1.26832.0, is a .zip:
curl -fL -o Claude-1.26832.0.zip "<CDN URL from the table above>"

# 2. Verify the checksum matches the SHA-256 recorded above.
sha256sum Claude-1.26832.0.zip

# 3. Install from the verified archive (the installer does not re-download).
CLAUDE_ARCHIVE="$PWD/Claude-1.26832.0.zip" bash install.sh
```

These URLs and checksums are best-effort pointers contributed by users,
not an endorsement to redistribute. If a recorded SHA-256 shows
`<pending>`, compute it locally and open a PR to fill it in.

> **Note on DMG vs ZIP:** older `.dmg` CDN URLs now serve LZFSE-compressed
> images that `p7zip`/`7zz` cannot open. Recent releases ship as `.zip`
> (the artifact the Homebrew cask tracks), which extracts cleanly — prefer
> the `.zip` when pinning. `node fetch-dmg.js --json` prints the current
> version, `.zip` URL, and SHA-256.

## Reporting a tested version

Open a PR that bumps `LAST_TESTED_ASAR_VERSION` (the HTML comment line
above), adds a row to the tested-versions table, and **adds the archive
you tested to the pinning table too** -- the CDN URL you downloaded from,
plus `sha256sum` of that exact file.

Without that row the next person has a version number recorded as working
and no way to obtain it: the URL is not derivable from the version, and
`install.sh`'s "install the tested version" path has nothing to print.
That was #165. `tests/test-compat-pins.sh` checks that whatever
`LAST_TESTED_ASAR_VERSION` points at has a pinning row.

In the PR body, include:

1. Distro and desktop environment (e.g. "Arch Linux + Hyprland (Wayland)").
2. Electron version (`electron --version` from your install).
3. Which features you exercised:
   - First-run install via `install.sh`
   - Login via the `claude://` OAuth callback
   - Cowork session start with a tool permission prompt
   - In-app shell / PTY panel
   - At least one MCP tool call

Reports that only confirm "the app launches" are useful but should be
flagged with `[PARTIAL]` until a fuller exercise is recorded.

## Why this file exists

`install.sh` no longer auto-downloads the latest Claude Desktop asar
without prompting. The installer reads `LAST_TESTED_ASAR_VERSION` from
this file, fetches the latest version available on Anthropic's CDN, and
warns if the latest is newer than the last tested. The user decides
whether to proceed.

The launcher (`claude-desktop`, `claude-cowork`) reads the installed
asar version from `$INSTALL_DIR/.installed-asar-version` (written by
`install.sh` at the end of install/update) and prints a `[WARN]` line
to stderr if the installed version is newer than the last tested. The
warning fires once per version change -- after the user sees it once,
they will not see it again for the same installed asar.

To re-trigger the warning manually, delete
`$XDG_STATE_HOME/claude-cowork/logs/.last-warned-asar-version`.

## A row here is about this repo, not about the AUR

Every status above describes the recipe and scripts **in this tree**. The AUR
package is a separate artifact, pushed by a workflow that can fail, and when it
fails it keeps serving an older recipe silently. #189 is what that costs: a
version whose patching this tree handled correctly was unbuildable for anyone
installing with `yay -S`, for five months, and was twice diagnosed as a
per-version pattern mismatch before anyone compared the two version numbers.

So when a report of bundle-version breakage arrives, establish which artifact
the reporter built before reading it as a compatibility problem:

```bash
./check-aur-sync.sh     # published AUR version vs. this tree's pkgver-pkgrel
```

If they differ, an AUR reporter's build ran an old `build()` against current
helper scripts — `source=` clones `master` with no tag or commit pinned — so
the failure may be entirely the drift and tell you nothing about the asar
version. `[OK]` on a row means `install.sh` or a clone's `makepkg`, never
`yay -S`.

## See also

- README.md "Recovery" section for what to do if your install breaks
  after an update.
- `install.sh --doctor` reports the installed-vs-tested version state
  as an `[OK]` or `[WARN]` line.
- `claude-desktop --update` re-runs the download/extract/repack flow
  with the same prompt as a fresh install.
