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
      runs the release commit's own install.sh --from-release --no-relay-wait (it checks the release again, quits Talos, swaps with
      the old copy kept and opens the new one). Refused unless the checkout is still on SHA and clean. If install.sh fails, the
      checkout goes back to REF and the kept Talos is opened again. The app starts this one in a session of its own: it quits the app.
      --app-seal HEX (optional, both routes): the live app passes this only for the zip it checked, and only a release installer
      that knows the flag gets it. See “The staged app” below. The guard never installs from a saved seal.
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
before doing anything. They then run themselves again through /usr/bin/env -i with only HOME, USER, LOGNAME, TALOS_JS_RUNTIME,
TALOS_PYTHON and TALOS_APP_HOME (the kit step's python), the TALOS_APPLY_MAX_* caps and the proxy variables (when set; TALOS_MAC_PROXY names the one the app took from the Mac's settings: a download that fails
with it runs once more without it), PATH=<the TOOL_DIRS folders>, LC_ALL=C and LANG=C, and use only those folders for tools. pnpm also
ignores ~/.npmrc, the global npmrc and its own rc. TALOS_APP_HOME reaches install.sh only when the app's own
environment names it; otherwise install.sh uses the one in desktop.json or the default.
The ARCHIVE checkout: a Talos code folder that is an unpacked download (no `.git`, marked with `.talos-source.json` or first setup's
`.talos-commit`). No git call is made on this route and the git preflight above does not run; a folder with a `.git` of any kind is
refused here (it updates through git). Its code is auto-update-apply-archive.sh, a file beside this script that the app copies with it
and that only the archive modes read; the app's side is AutoUpdaterArchive.swift. A release's source tarball
(talos-source-mac-v<ver>.tar.gz, a release asset) is unpacked beside the checkout and swapped in. Its sha256 and commit are NOT in the
release manifest: they are sealed in the new app's Info.plist (`TalosSourceSHA256`, `TalosSourceCommit`), which the app reads only
after the zip's sha256 (from the signed manifest), its signature and its team passed (install.sh `--check-only --print-info`, the
app's own copy of install.sh), and the commit must be the manifest's `git_sha`. First setup trusts the same value and downloads from
the same address. DIR.next and DIR.previous are beside DIR (the same folder, so the renames are atomic) and are never followed when
they are links (a link there is refused, why "checkout").

Changes of its own, as in the git route: a released file edited or removed, or a file added that is not one Talos, a build or macOS
writes (node_modules, dist, __pycache__, .env files, databases, keys, Claude Code's types folder and the like), refuses the update
(why "dirty") at the check and again right before the first rename. What a person keeps there (.env, keys, databases, a local relay's
built pages) is copied into the new folder. A folder with no list (set up before this route) can not be compared: it updates, and the
old folder is kept as DIR.before-update-<time> instead of being deleted.

  auto-update-apply.sh --preflight --archive --checkout DIR --result FILE
      the folder is a download with no changes of its own, or why "checkout" or "dirty". Exit 0 ok, 20 refused.
  auto-update-apply.sh --move-in --archive --checkout DIR --commit SHA --version VER --tree-sha256 HEX --result FILE
      the folder half of --swap --archive, for an app that was installed by hand and is VER already: the prepared DIR.next goes in place of
      DIR (now DIR.previous) with the same checks, and the kit release is made. No app is touched or restarted: the app that asked restarts the
      agent, and then runs --cleanup (it came up) or --restore (it did not). Answers and exit codes as --swap --archive before install.sh.
  auto-update-apply.sh --cleanup --archive --checkout DIR --result FILE
      after a healthy update: DIR.previous goes, if the updater made it.
  auto-update-apply.sh --prepare-archive --checkout DIR --tarball FILE --sha256 HEX --commit SHA --tag TAG --version VER --result FILE
      FILE is copied into a private 0700 folder beside DIR (.apply-tar.XXXXXX, removed on every way out) and ONLY that copy is hashed,
      listed and unpacked; its sha256 must be HEX (why "sha256", checked again just before unpacking; a missing or unreadable FILE is
      why "tarball"). It is refused before anything is unpacked (why "archive") when it unpacks to more than 2 GB or has more than
      200000 entries, or holds an absolute path, a . or .. component, anything outside its single top folder, a device, fifo or socket,
      or ANY link (the repo has none; soft and hard links are refused outright, in the listing and again on the unpacked files).
      It is unpacked into a fresh DIR.next (an earlier one of its own is removed first) without the top folder, owner or setuid bits (the top folder
      0755, group and other can not write), DIR.next/.talos-source.json is written ({"v":1,"tag":TAG,"version":VER,"gitSha":SHA},
      0644), and the packages are installed there, LOCKED DOWN: pnpm install --frozen-lockfile --ignore-scripts (no lifecycle script
      of anything runs: not the root `prepare`, which would run git, and not a workspace package's), with --config.ignore-pnpmfile=true (the flag --ignore-pnpmfile does not exist for rebuild; a
      .pnpmfile.cjs is code) and --config.manage-package-manager-versions=false (no other pnpm is fetched for a packageManager pin),
      then pnpm -r rebuild of exactly the packages in ARCHIVE_BUILD_ALLOW (the same two as package.json's pnpm.onlyBuiltDependencies:
      better-sqlite3 and esbuild, dependencies of workspace members; a test keeps the lists equal). Without pnpm: the release's own
      scripts/install-bridge.mjs (bun install --frozen-lockfile --ignore-scripts from scripts/bridge.lock), as at the first setup. When the
      release has none or it fails: bun install --frozen-lockfile --ignore-scripts --filter=@talos-app/bridge from pnpm-lock.yaml, which
      the git route uses. Neither runs a script of any package (so no native build of better-sqlite3, which only the relay uses, and not
      esbuild's postinstall, which only checks its binary), and both bring only the bridge's packages. A DIR with a built relay
      (apps/relay/dist/index.js) gets every package.
      A packages failure removes DIR.next, why "deps". DIR is never touched.
      The inode of the DIR.next it makes is written to `next-folder` beside FILE of --result. Only that folder is ever deleted; another one of that name is
      set aside as DIR.kept-<time>. The app deletes by the same record, and never while a run holds apply.lock.
      --tree-sha256 HEX --list-sha256 HEX (optional): what an earlier run of this mode answered. With --tree-stamp save, the early build
      also returns tree_stamp, a hash of mtree's physical listing including names, types, modes, owners, sizes, modification and change
      times, inodes and link targets. At the press, --tree-stamp HEX can save one read of the contents. A missing or changed stamp
      requires the full digest here. With a match, the right commit and version, and the same list digest, nothing is built and the answer has "reused":true. In any other
      case, and when DIR has a built relay, it is built from FILE as above. The app builds it once while it checks a release, before it offers it, at low priority
      and for two minutes at most, and runs this mode again at the press. The swap digests the tree once more, as ever.
      Failures: {"v":1,"ok":false,"step":"prepare-archive","why":W} with W: tarball (FILE missing or unreadable), sha256, archive,
      deps, checkout (DIR.next is a link, DIR is a git checkout, or the private folder or DIR.next could not be made), stopped (another run
      holds apply.lock), no_space. Exit 0 ok; 20 refused (nothing
      changed); 21 stopped by a signal (stopped, nothing changed: DIR.next and the private copy removed); 64 bad arguments.
  auto-update-apply.sh --swap --archive --checkout DIR --zip PATH --sha256 HEX --team TEAM --dest DIR --commit SHA --version VER
                       --tree-sha256 HEX --result FILE [--health-file FILE --health-wait SECONDS] [--to REF: ignored]
      --commit, --version and --tree-sha256 are required. Refused, nothing moved (exit 20), unless DIR.next holds a tree whose stamp
      says that commit and version (why "checkout", also for a link in the way) and whose digest, recomputed here before any rename,
      is the --tree-sha256 prepare printed (why "archive": the stamp is the script's own file and proves nothing alone). Then DIR
      becomes DIR.previous (an older one is deleted first only when the updater made it, else it is set aside as DIR.kept-<time>) and
      DIR.next becomes DIR, and the NEW tree's install.sh --from-release runs exactly as in the git swap, with the same health gate. When it
      fails, or the new app is not healthy, or the swap is stopped, the new tree is removed and DIR.previous is DIR again, undone by how
      far the swap got ("restored":true|false, as in the git swap). DIR.previous is deleted only after the new app's healthy report. Exits as the git swap: 0, 21 failed (restored or not), 22 not
      healthy or rollback_failed.
      --checked-sha256 HEX (optional): the zip that passed `install.sh --check-only` in the app that started this swap. When it is --sha256, and
      the new tree's install.sh knows the flag, it is passed on: when unpacking again, install.sh hashes and unpacks its private copy, but runs codesign, Gatekeeper and
      the team requirement only on the staged copy, inside its lock, before Talos quits. That round is never left out.
  auto-update-apply.sh --restore --archive --checkout DIR --result FILE
      puts DIR.previous back as DIR (a release tree in the way is removed, or kept when somebody changed a file in it; anything else is set aside): the app's way back after a
      crash. Refused (why "checkout", exit 20) unless DIR.previous is the folder a swap recorded and has a stamp, a `.talos-commit` or
      a .git folder, with no link in the way. 21 if a rename failed.
The health gate (--swap with --health-file): after install.sh put the new app in place and opened it, the swap waits up to
--health-wait seconds (default 300) for the NEW app's own report that it came up healthy, the file it writes once it is (named
for its version, removed here before the swap so no older one counts). The old app never writes it. No report in time, the
new app's process gone for 30 seconds in a row (unless the owner quit it: run/app-quit), or the swap stopped while it waits: install.sh --rollback puts the kept previous app back, the checkout goes back to REF, the result says
"unhealthy", and the previous app is opened. This runs in the swap's own session, so it happens whether or not the new app ever
started. If the rollback itself fails, the checkout stays with the app that is installed, the kept copy (.Talos.app.previous)
is left where it is, and the result says "rollback_failed".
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
pnpm runs with PATH=<the TOOL_DIRS folders>:<its own folder> (it needs node, found after the system folders).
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
gives), never from the checkout's own remote.
```

## The staged app

With at least 2.5 GB free on the app's volume, the updater reserves a private `.Talos.app.stage` beside Talos. It records the
inode for cleanup. The check uses `--check-only --stage-app --dest DIR`. On the same volume it can rename the
already checked app straight into that folder as `incoming`. That keeps about 350 MB until the swap. Without room, on a different
volume or if staging fails, the normal install still works. The updater removes only its own folder when an update is dropped,
fails or settles, and clears leftovers on the next check or when updates are off.
An empty folder of that name, left by a power cut before the record, is replaced at the next check.

The check returns a SHA-256 over the signed manifest's zip hash and team plus a physical listing of the app with a SHA-256 for
every file, names, types, modes, owners, flags, sizes, modification times, inodes and link targets. The running app keeps this
value in memory. Under the install lock the installer checks it alongside the zip hash and the usual deep signature, Gatekeeper
and team checks. The signing identity still has to match. A failed comparison deletes the staged copy to free its room and takes the ordinary path from the zip before quit.
After the rename the installer checks the installed signature and the seal again before letting the old copy rotate or opening
the new one. A failure here puts the old app back. The code folder's full content check and the live folder's check run together
before either moves.

## Timing a small update

Seconds since **Update now** on an idle Mac. The first column of times is a reported 0.1.100 to 0.1.101 run. The estimates
assume both folders were prepared, local storage and a prompt Gatekeeper answer. Use a starting build with the new updater.
The steps after the app opens are as before: about 5 s to the new agent process and 5 s more until it is ready.

| Milestone         | Before (measured) | After (estimate) |
| ----------------- | ----------------: | ---------------: |
| Prepared          |                 6 |              1–2 |
| App closed        |                22 |              5–9 |
| App open          |                27 |            10–14 |
| New agent process |                32 |            15–19 |
| Agent ready       |                37 |            20–24 |
| Updated           |                60 |            43–48 |

Synthetic files only, no installer run. For 26,000 files, the median of three reads was 1.24 s for the content and modes,
0.09 s for the metadata and 0.28 s for the 8,000 source files alone. A 345 MB mock bundle took 0.35 s to seal and 0.17 s
for a strict signature check with an ad hoc signature. Copying its 345 MB zip took 0.55 s, hashing took
0.77 s (median), unpacking 1.93 s and copying the app 1.37 s. Real downloads compress differently.

- Compare repeated runs on the same test Mac, with staging on both folders and with the ordinary fallback. Check
  `app_checked` with `staged=1`, `prepared_early`, `update_now`, `archive_preflight`, `prepared` with `early=1` and `applying` in the app log.
  The `ms` on `prepared` times the folder operation alone. In `apply.log`, check for reuse and time the two folders,
  kit, zip, staged app, release checks, identity, quit and installed app. Compare the copy and unpack times on fallback.
  Parallel times overlap.
- Record quit and reopen, `app_opened`, `helper_kick`, the new process start, `bridge_up`, the first real reply,
  `healthy` and `updated`. The last health check needs 20 steady seconds. A ready message alone does not measure a reply.
- On disposable copies, change a staged byte while restoring the modification time, swap a link, remove a file, change the zip,
  and run low on space. Confirm fallback or refusal, cleanup and no launch of the changed copy. Interrupt before and between
  renames and before the health report. Check recovery of the app, code folder, drafts and pending messages.
