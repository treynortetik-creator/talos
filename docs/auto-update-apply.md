# The updater's apply script

`apps/desktop/scripts/auto-update-apply.sh` does the last steps of the Mac app's own update. This is its full description: each mode,
its arguments, what it answers and why each check is there. "Here" and "below" mean the script. How an update goes as a whole is in
[desktop.md](desktop.md).

```text
  auto-update-apply.sh --prepare --checkout DIR --commit SHA --result FILE
      refuses a checkout with changes of its own (tracked or not), then moves it to SHA (the release's PUBLIC commit, which the
      app fetched while waiting) and installs its packages. Any failure puts the checkout back. The app waits for this one.
  auto-update-apply.sh --swap --checkout DIR --commit SHA --to REF --zip PATH --sha256 HEX --team TEAM --dest DIR --result FILE
                       [--health-file FILE --health-wait SECONDS --version X.Y.Z]
      runs the release commit's own install.sh --from-release --no-relay-wait (it checks the zip again, quits Talos, swaps with
      the old copy kept and opens the new one). Refused unless the checkout is still on SHA and clean. If install.sh fails, the
      checkout goes back to REF and the kept Talos is opened again. The app starts this one in a session of its own: it quits the app.
  auto-update-apply.sh --swap ... --resume
      the guard (AutoUpdaterGuard.swift), started by the scheduler's timer: the same swap, cut short (power lost, or this process killed). Nothing is
      installed again. With the new app in place it is opened and given --health-wait seconds for its healthy report, then rolled back
      as below. With the old app in place (or only the copy that was set aside) that app is opened, and it puts the checkout back itself.
      An update that has ended (a result, or no pending.json beside it) is left alone, and so is one whose swap or
      guard still runs. Stopped while it waits: the timer starts it again. The same when the previous app could not be put back, up to
      RESUME_TRIES times; only then, or once the update has ended, does the guard remove itself.
  auto-update-apply.sh --restore --checkout DIR --to REF --result FILE
      puts the checkout back on REF (a branch or a commit) and installs its packages: after a prepare when the sessions were no
      longer quiet, or when an earlier run was stopped before it said how it ended.
      Every way back (this one, and a failed --prepare or --swap) is forced, because a git that was cut off leaves files of both
      versions: ok, and "restored":true, only when every tracked file is REF's. A changed file that is neither version's is first copied to
      changed-files-<time> beside FILE; a file git does not know is left where it is. A lock file a stopped git left (index.lock,
      HEAD.lock) is removed when no git process works in the checkout; otherwise the way back fails and can be run again.
  auto-update-apply.sh --preflight --checkout DIR --result FILE
      runs ONLY the checks below (the plain-clone preflight and the strong clean check): moves nothing, fetches nothing, installs nothing.
      {"v":1,"ok":true,"step":"preflight"}, or ok:false with why "checkout-config" (not a plain clone), "checkout" (no git checkout) or
      "dirty". Exit 0 ok, 20 refused, 64 bad arguments. The app calls this before any git call of its own in the checkout.
RUNNING THE ARCHIVE MODES: the app must start them as `/bin/bash -p /path/to/auto-update-apply.sh --prepare-archive ...` (or --swap/--restore
--archive). Without -p (bash's privileged mode, which ignores exported functions, BASH_ENV, ENV, SHELLOPTS, PS4 and the like) they exit 64
before doing anything. They then run themselves again through /usr/bin/env -i with only HOME, USER, LOGNAME, TALOS_JS_RUNTIME, the
TALOS_APPLY_MAX_* caps and the proxy variables (when set), PATH=<the TOOL_DIRS folders>, LC_ALL=C and LANG=C, and use only those folders for tools. pnpm also
ignores ~/.npmrc, the global npmrc and its own rc. NOTE (a later Swift item): an app home that is only in the environment (TALOS_APP_HOME)
no longer reaches install.sh, which then uses the one in desktop.json or the default: the app should pass the resolved app home as an argument.
The ARCHIVE checkout (no git anywhere on this path: no git call is made, and the git preflight above does not run). A release's
source tarball (talos-source-mac-v<ver>.tar.gz, byte-stable, its sha256 in the signed manifest) is unpacked beside the checkout and
swapped in; the checkout it replaces is kept as DIR.previous. DIR.next and DIR.previous are beside DIR (the same folder, so the
renames are atomic) and are never followed when they are links (a link there is refused, why "checkout"):
  auto-update-apply.sh --prepare-archive --checkout DIR --tarball FILE --sha256 HEX --commit SHA --tag TAG --version VER --result FILE
      FILE is copied into a private 0700 folder beside DIR (.apply-tar.XXXXXX, removed on every way out) and ONLY that copy is hashed,
      listed and unpacked; its sha256 must be HEX (why "sha256", checked again just before unpacking; a missing or unreadable FILE is
      why "tarball"). It is refused before anything is unpacked (why "archive") when it unpacks to more than 2 GB or has more than
      200000 entries, or holds an absolute path, a . or .. component, anything outside its single top folder, a device, fifo or socket,
      or ANY link (the repo has none; soft and hard links are refused outright, in the listing and again on the unpacked files).
      It is unpacked into a fresh DIR.next (a stale one is removed first) without the top folder, owner or setuid bits (the top folder
      0755, group and other can not write), DIR.next/.talos-source.json is written ({"v":1,"tag":TAG,"version":VER,"gitSha":SHA},
      0644), and the packages are installed there, LOCKED DOWN: pnpm install --frozen-lockfile --ignore-scripts (no lifecycle script
      of anything runs: not the root `prepare`, which would run git, and not a workspace package's), with --config.ignore-pnpmfile=true (the flag --ignore-pnpmfile does not exist for rebuild; a
      .pnpmfile.cjs is code) and --config.manage-package-manager-versions=false (no other pnpm is fetched for a packageManager pin),
      then pnpm -r rebuild of exactly the packages in ARCHIVE_BUILD_ALLOW (the same two as package.json's pnpm.onlyBuiltDependencies:
      better-sqlite3 and esbuild, dependencies of workspace members; a test keeps the lists equal). Without pnpm: bun install
      --frozen-lockfile --ignore-scripts, which runs NO script at all (so no native build of better-sqlite3, which only the relay
      uses, and not esbuild's postinstall, which only checks its binary). A packages failure removes DIR.next, why "deps". DIR is
      never touched. The result carries the digest of the tree (every file's sha256 and mode, every folder, every link,
      fifo and the like, the stamp and node_modules included, taken after the packages are installed): {"v":1,"ok":true,"step":"prepare-archive","tree_sha256":"HEX"}.
      Failures: {"v":1,"ok":false,"step":"prepare-archive","why":W} with W: tarball (FILE missing or unreadable), sha256, archive,
      deps, checkout (DIR.next is a link, or the private folder or DIR.next could not be made). Exit 0 ok; 20 refused (nothing
      changed); 21 stopped by a signal (stopped, nothing changed: DIR.next and the private copy removed); 64 bad arguments.
  auto-update-apply.sh --swap --archive --checkout DIR --zip PATH --sha256 HEX --team TEAM --dest DIR --commit SHA --version VER
                       --tree-sha256 HEX --result FILE [--health-file FILE --health-wait SECONDS] [--to REF: ignored]
      --commit, --version and --tree-sha256 are required. Refused, nothing moved (exit 20), unless DIR.next holds a tree whose stamp
      says that commit and version (why "checkout", also for a link in the way) and whose digest, recomputed here before any rename,
      is the --tree-sha256 prepare printed (why "archive": the stamp is the script's own file and proves nothing alone). Then DIR
      becomes DIR.previous (an older one is deleted first; a git checkout converts this way on its first archive update) and DIR.next
      becomes DIR, and the NEW tree's install.sh --from-release runs exactly as in the git swap, with the same health gate. When it
      fails, or the new app is not healthy, or the swap is stopped, the new tree is removed and DIR.previous is DIR again, undone by how
      far the swap got ("restored":true|false, as in the git swap). Exits as the git swap: 0, 21 failed (restored or not), 22 not
      healthy or rollback_failed.
  auto-update-apply.sh --restore --archive --checkout DIR --result FILE
      puts DIR.previous back as DIR (the current DIR is removed): the app's way back after a crash. Refused (why "checkout", exit 20)
      without a DIR.previous that has a valid stamp or a .git folder, or with a link in the way. 21 if a rename failed.
The health gate (--swap with --health-file): after install.sh put the new app in place and opened it, the swap waits up to
--health-wait seconds (default 300) for the NEW app's own report that it came up healthy, the file it writes once it is (named
for its version, removed here before the swap so no older one counts). The old app never writes it. No report in time, or the
swap stopped while it waits: install.sh --rollback puts the kept previous app back, the checkout goes back to REF, the result says
"unhealthy", and the previous app is opened. This runs in the swap's own session, so it happens whether or not the new app ever
started. If the rollback itself fails, the checkout stays with the app that is installed, the kept copy (.Talos.app.previous)
is left where it is, and the result says "rollback_failed".
The relay is not waited for: a newer bridge talks to an older relay through the features each side lists (features-cap.ts), and
the relay updates on its own.
The outcome goes to --result (JSON, 0600) before Talos is opened again: {"v":1,"ok":true,"step":"prepared|swapped|restored"} or
{"v":1,"ok":false,"step":"...","why":"<AutoUpdate.Failure>","restored":true|false} ("restored" only when the checkout had moved).
Exit codes: 0 done; 20 refused or failed with nothing moved; 21 failed after the checkout moved (put back, or "restored": false);
22 the new app did not report healthy and was rolled back (or the rollback failed: see the result);
64 bad arguments. git and pnpm (or bun, when there is no pnpm) come from PATH (the app passes its login shell's) in the git modes.
The ARCHIVE modes ignore the caller's PATH: every system tool (tar, shasum/sha256sum, find, stat, cp, mv, awk, ...) is resolved by tool() to a
full path in the TOOL_DIRS folders (/usr/bin /bin /usr/sbin /sbin: ONE assignment near the top, no override at run time, no environment
variable consulted), and PATH itself, for the children they start, is exactly those folders. pnpm and bun
are taken by ABSOLUTE path from --pnpm FILE and --bun FILE (each an executable regular file, else exit 64; the git modes ignore them):
the runtime is bun when TALOS_JS_RUNTIME=bun or there is no --pnpm, else pnpm; with neither given, prepare-archive refuses, why "deps".
pnpm runs with PATH=<the TOOL_DIRS folders>:<its own folder> (it needs node, found after the system folders). The new tree is trusted once its sha256
checked out, and some of its code does run before the swap: pnpm reads its .npmrc, bun its bunfig.toml, and the allowlisted packages'
own install scripts (esbuild's postinstall, better-sqlite3's) run in it; no other script of the tree does (--ignore-scripts, no pnpmfile).
The checkout is a folder an agent can write to (its .git/config, hooks and refs), so every git call here runs hardened (g below): no
fsmonitor program and no hook runs, no GIT_* variable from the caller steers it, no system or user git config is read, no prompt,
stdin from /dev/null. Moving to a commit also needs HEAD (and a --restore REF, and the swap's way back to REF) to be in the release's
history: a checkout with commits of its own is refused (why "local-commits", exit 20, nothing moved), never moved back to and installed;
a release older than HEAD is refused as "older-release".
The checkout's own files steer git as well (config keys, .git/info/attributes, grafts, refs/replace, a .git that is a link), so before
any other git call preflight() refuses a checkout that is not a plain clone (why "checkout-config"): .git a real folder, every key of
its own config on a short list, none of those control files, --show-toplevel the checkout itself. The clean check also sees files hidden
by .git/info/exclude, a planted .gitignore, and assume-unchanged / skip-worktree entries (what the tracked .gitignore files ignore is
left alone: `clean`). The release's commit is fetched only from --repo-url (an https address the app
gives), never from the checkout's own remote. This is a TRIPWIRE for the git path: the main protection is the write guard on the
checkout's folder (kit/hooks/pre-tool-guard.py, apps/bridge/src/guards/rules.ts); the real fix is the sha256-pinned release tarball
(the archive checkout, which has no .git at all).
The archive modes start over with a CLEAN environment: the script runs itself again through `/usr/bin/env -i` with only the variables below,
so nothing the caller exported reaches any child of the archive path (pnpm, bun, the new tree's install.sh, open, osascript, tar, ...):
not exported functions (BASH_FUNC_x%%, which bash -p ignores for THIS shell but which stay in the environment for every child bash),
not SHELLOPTS, TAR_OPTIONS, GZIP, NODE_OPTIONS, npm_config_*, PERL5OPT, PERL5LIB, TMPDIR, PS4, CDPATH, GLOBIGNORE, ... What is passed:
PATH=<the TOOL_DIRS folders>, LC_ALL=C, LANG=C, and (when set) HOME, USER, LOGNAME, TALOS_JS_RUNTIME, the two TALOS_APPLY_MAX_* caps, and the proxy
variables the packages' download may need. install.sh needs nothing else (it reads TMPDIR, defaulting to /tmp, and TALOS_APP_HOME, see
below). The second run is told by its first argument, --env-cleaned, which only the app (whoever builds the argument list) could add.
```
