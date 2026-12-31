# The Mac app (Talos.app)

A small menu-bar app for your Mac. It is optional: everything in [`SETUP.md`](../SETUP.md) works without it. What it adds:

- **It runs your agent for you.** Talos starts your agent, keeps it running and starts it again (resuming the conversation) if it
  crashes. A new install needs no tmux and no terminal for this. An agent that still runs on the Claude Code CLI runs in a tmux
  session, and Talos presses Enter on its development-channel dialog ("Advanced: an agent on the Claude Code CLI", below); without
  tmux that one stops when you quit Talos.
- **A menu-bar icon** and one line under it that tell you how Talos is doing.
- **Windows**: the Talos web app in its own window, the agent's screen (an optional extra), and a quick-compose panel you can open from any
  app with a hotkey (default Control-Option-Space).
- **A screenshot hotkey** (default Control-Option-Command-S): drag over part of the screen and the picture waits in the
  last thread's message box, not sent.
- **Notifications** with fixed text only ("New reply in General"), never message content.
- **A desktop companion** (on for a new install; turn it off in Settings, This Mac, General): a small figure that shows when the agent is working or needs you.

[Download for Mac](https://github.com/treynortetik-creator/talos/releases/latest/download/Talos.dmg)<br>
<sub>Mac from 2020 or older with Intel? <a href="https://github.com/treynortetik-creator/talos/releases/latest/download/Talos-Intel.dmg">Download this one.</a></sub>

Open the file and double-click Talos. The first time, it moves itself to the Applications folder in your home folder,
where it can update itself, and goes on there. Dragging it into Applications works too. The rest of this page builds
it from source.

## What you need

- A Mac on macOS 14 or newer, with the Swift command line tools (`xcode-select --install`). You do not need Xcode.
- The bridge installed and working: [`SETUP.md`](../SETUP.md) steps 1 to 5. Use the bridge from this same checkout.
- `claude` (Claude Code) on your PATH.
- Optional: `tmux` 3.2 or newer (`brew install tmux`). Threads with their own CLI session and the agent's screen need it, and an
  agent on the Claude Code CLI needs it to keep running when you quit or update Talos. A new install does not.

## Build and install

From the repository folder:

```bash
apps/desktop/scripts/make-signing-identity.sh   # once: a free local certificate (one password prompt)
apps/desktop/scripts/build-app.sh               # builds apps/desktop/.build/app/Talos.app
apps/desktop/scripts/install.sh                 # copies it to ~/Applications and opens it
```

- The certificate matters because macOS ties its privacy grants (Desktop folder, microphone, and so on) to how an app is
  signed. An unsigned (ad hoc) build looks like a new app after every rebuild, so macOS asks again each time. Without a
  certificate `build-app.sh` stops before building and says how to make one; `TALOS_SIGN_ID=-` builds ad hoc on purpose. Set `TALOS_SIGN_ID` to use a different identity (a
  certificate's name, part of it, or its SHA-1; one that is not on this Mac, or that fits several, is refused before the build); with `TALOS_REQUIRE_SIGN_ID=1` only that one is used.
- `build-app.sh` ends by verifying the signature and running the app's self-test; if either fails, so does the script.
  `--release` builds the optimized version.
- `install.sh` installs for you only (it refuses `/Applications`, `/System` and the other system folders). It replaces an
  existing Talos, and refuses to touch any other app called `Talos.app`. If Talos is running it asks it to quit first (a
  tmux agent keeps running) and reopens the new copy. `--dest <folder>` picks another folder, `--no-open` and `--no-quit`
  do what they say.
- On a paired Mac, `install.sh` first waits (up to 10 minutes, checking every 15 seconds) until the relay serves the same
  build or a newer one, so the web app never shows "Talos on your phone or Mac is newer than this app" because the Mac got
  ahead of a relay deploy. If the relay is
  still behind, can't be reached or answers oddly, it stops with one line and installs nothing; run it again later, or pass
  `--no-relay-wait` to install anyway. `--rollback` never waits.

### The prebuilt app

A Mac that should not build Talos installs a prebuilt one instead: Developer ID signed with the hardened runtime, notarized by
Apple and stapled.

```bash
# on the publishing Mac (env: TALOS_PUBLIC_COMMIT, TALOS_RELEASE_SIGN_ID, ASC_KEY_PATH, ASC_KEY_ID, ASC_ISSUER_ID; see the script's header)
apps/desktop/scripts/release-app.sh                       # both disk images and the universal ZIP
# on the other Mac, from its own clone
apps/desktop/scripts/install.sh --from-release <https URL or path> --sha256 <sha256> --team <team id>
```

- `release-app.sh` writes the zip, its `.sha256` and a manifest (version, git sha, sha256, architectures, team id). The app
  carries no clone path. With no clone recorded, the app fetches one itself: the public repository at the tag for its own version
  (`mac-v<version>`, not main) into `~/Library/Application Support/app.talos.desktop/talos` (outside the folders macOS protects).
  It uses a clone only when it is outside the Talos home, the agent folder, every thread folder and the temp folders, has no link in its path, and is owned by the owner and writable by no one else, and only after the owner says yes to that exact path (kept in the Keychain; a different path asks again).
- **What a release carries.** Its own source tarball's sha256 and commit are sealed in Info.plist (`TalosSourceSHA256`, `TalosSourceCommit`); first setup checks its download before unpacking, so it needs no git and no Apple developer tools. Without git, setup takes a smaller archive (`talos-setup-<tag>.tar.xz`, `TalosSetupSHA256`) and copies the web files from the app, each checked against the list in that archive; updates use the full tarball. Until setup has its code, the checked tarball is kept beside the record; a setup that was cut short hashes it again and unpacks it anew, and never uses the folder that lies there (one with changed files is moved aside as `talos.old-…`). bun and tmux are in `Contents/Helpers`, last on the PATH, so a Mac's own copies win (`bundle-tools.sh` pins each). Claude Code's installer script is an exact pinned copy inside the app.
- **Its own Python.** On a Mac without Apple's tools the app copies its Python to `<Talos home>/python` and puts it first on `PATH` (`TALOS_PYTHON` names the real one). It has no pip and cannot load compiled packages from a venv: use uv, which brings its own.
- **"Allow Talos to update itself?"** is asked at launch about a recorded clone nobody has said yes to yet. It needs a real click. Not now hides it until the next release or launch. While the first setup runs it stays away: setup's own page asks.
- When the scheduler could not be added, setup still finishes and says so once ([`SETUP.md`](SETUP.md), "When the scheduler could not be added").
- The two first-install images come from one build. The smaller Apple silicon image ships only as `Talos.dmg`.
  `Talos-Intel.dmg` runs on either kind of Mac. Older relays link to the same image as `Talos-<version>-universal.dmg`.
  Before signing, the build copies the app, keeps only the arm64 part of Talos, bun, tmux and Python in that copy,
  and removes the Intel database module. Both apps go through the same signing and checks. Each app and its image
  are notarized and stapled. Each download has its own `.sha256`. Use `--arch arm64` for just the smaller image.
- Updates and `install.sh --from-release` use the universal ZIP. The signed `latest.json` stays the same.
  Both apps have the same version, build number and signing requirement. An update needs a newer version.
  Rollback can restore the saved copy on the same Mac.
- Run `bash apps/desktop/scripts/release-dryrun.sh` on Apple silicon to check both apps without notarization.
  The real release also needs Finder to draw the windows for the disk images. Run it from the signed-in desktop.
  The first time, macOS asks whether Terminal may control Finder. `scripts/release-cut.sh` asks this before the CI run and the public tag.
- The hardened build takes `Resources/entitlements-release.plist`: Apple Events, microphone (kept for the agent's own use; the web page never gets the microphone or camera: the window's media-capture delegate always refuses, since voice input was archived, [archived/voice.md](archived/voice.md)), camera, Contacts and Photos, the
  resources a local build already has. Without them the hardened runtime refuses them with no prompt.
- `install.sh --from-release` installs nothing unless, in this order, the sha256 matches, the zip holds only `Talos.app`, the
  signature verifies (`--strict --deep`), Gatekeeper accepts it as notarized Developer ID, and the signer is a Developer ID
  Application certificate of the given team through Apple's certificates (exit 9 otherwise). The team comes from `--team` or
  `TALOS_RELEASE_TEAM`, never from the app. The last three checks run again on the staged copy, after the relay wait. The tools
  are called by full path.
- What an IT reviewer can rely on: after all of those checks pass, and only then, `install.sh` removes macOS's download flag
  (`com.apple.quarantine`, which a browser puts on the zip and which spreads to every file unpacked from it) from the installed
  copy in `~/Applications/Talos.app`, and prints one line: "checked: sha256 matches, notarized by Apple, signed by team X;
  removed the download flag". It never removes it from the zip that was given, from a local build (`--app`), or when any check
  failed or `--sha256` or `--team` was missing.
- Node is needed only to compare the relay's version with the app's. A Mac with no relay set (not paired yet, as on a first
  install) skips that step with one line and needs no Node; a Mac with a relay but no Node installs anyway and says the relay's
  version was not checked.
- Any install refuses an app signed by another identity than the installed Talos (exit 10), because macOS keeps Screen
  Recording and Accessibility tied to the old signature. `--new-identity` installs it and prints how to grant them again. An
  installed ad hoc build is replaced without the flag. `--rollback` to a kept copy signed by another identity is refused the
  same way.
- After a signer change the new app cannot read the old signer's Keychain items (the launch seal's key, the screen helper's
  allowed-apps record). It keeps its own beside them, under a name for its signer, and leaves the old ones alone; so the
  development-channel card is answered once, and the allowed apps are chosen again once.

### Measuring a Mac release

Run this from the repo root before and after a change. Compare disk images for first installs and ZIPs for updates.
The app column counts file contents and link targets. The ZIP total includes headers and the directory.

```bash
cd apps/desktop/.build/release
stat -f '%z %N' Talos-*.dmg Talos-*.zip
python3 -I -B - Talos-*.zip <<'PY'
import collections, os, sys, zipfile
for path in sys.argv[1:]:
    sizes = collections.defaultdict(lambda: [0, 0])
    with zipfile.ZipFile(path) as archive:
        for f in archive.infolist():
            if f.is_dir():
                continue
            name = f.filename.removeprefix('Talos.app/Contents/').removeprefix('Resources/')
            part = name.split('/')[0]
            if name.startswith(('Helpers/', 'server/', 'python/', 'onboarding/')):
                part = '/'.join(name.split('/')[:2])
            if name.endswith('.pyc'):
                part = 'python/bytecode'
            if name.endswith(('.ttf', '.woff2', '.pfb')):
                part = 'fonts'
            sizes[part][0] += f.file_size
            sizes[part][1] += f.compress_size
    print(path, 'app bytes, ZIP bytes')
    for part, pair in sorted(sizes.items()):
        print(part, *pair)
    print('total', sum(a for a, b in sizes.values()), os.path.getsize(path))
    print('ZIP overhead', os.path.getsize(path) - sum(b for a, b in sizes.values()))
PY
```

To check both chips and the space used by symbols, unpack one release in a fresh folder. Compare the same files across builds.

```bash
out=$(mktemp -d)
ditto -x -k Talos-*-universal.zip "$out"
codesign --verify --strict --deep "$out/Talos.app"
cd "$out/Talos.app/Contents"
for f in MacOS/Talos Helpers/bun Helpers/tmux Resources/python/bin/python3; do
  lipo -detailed_info "$f"
  size -m -arch all "$f" | grep -E 'architecture|__DWARF|__LINKEDIT'
done
```

`__LINKEDIT` also includes the signature and data needed at launch. Only part of it can be saved.

### Automatic updates

A Talos installed from a release updates itself from the public repo's releases. Settings → This Mac → General → "Automatic updates" (`desktop.json` `auto_update`) turns it on or off. It is on for a new install. A `desktop.json` written before the
setting existed has no `auto_update` key and reads as off, so a Mac that is kept up to date another way stays that way until its
owner switches it on.

- On launch (a minute after) and about every hour (60 minutes, moved by up to 10 either way, drawn for each check) it fetches `latest.json` and `latest.json.sig` from the feed (`update_feed_url`,
  default `https://github.com/treynortetik-creator/talos/releases/latest/download/`; https only). The feed is only an address:
  the manifest names its signer's `kid` and must be signed (ECDSA P-256, raw low-S signature) by a release key the app trusts:
  the list pinned in the app (`RELEASE_KEYS` in `packages/protocol/src/release-manifest.ts`, `ReleaseTrust.keys` in
  `ReleaseManifest.swift`), then Developer ID and notarization. A build with no pinned key installs nothing and logs `no_release_key`.
- A check the timer makes that cannot reach the feed, or cannot fetch the release's code or its whole zip, says nothing and is made once more 2 minutes
  later; only if that one fails too does the update window say so, and the next check is about an hour on. A check the owner asked for
  says a failure at once. When the Mac wakes from sleep, a check is made at the first look at least 15 seconds later (a look comes
  every 30 seconds), so the network has time to come back; an update that is already waiting is left as it is.
- Rotation: a manifest that verifies under a key trusted now may add or retire keys (`keys: {add, retire}`).
- **Losing a release key:** there are two, each in the Secure Enclave of another Mac, and neither can be copied or backed up. If the
  publishing Mac is lost, the other one signs the next release, and that release retires the lost key and adds a new spare
  (`keys`, above). That Mac also needs an Apple signing certificate of the same team and the notarization key. Only a Mac whose
  Talos is older than the second key, or the loss of both keys, needs one install by hand.
- Only a newer version installs (`x.y.z`, compared as numbers). An app older than the release's `min_app_version` is told to
  install by hand; the update window then has **Download Talos for Mac**.
- The zip is downloaded into `$TALOS_APP_HOME/auto-update/`, its size and sha256 must be the manifest's, and then
  `install.sh --from-release <zip> --sha256 <sha> --team <team> --check-only` runs every check of an install and stops. The bridge checkout must have no changes of its own. Nothing moves yet.
- For a code folder without git the new code is then built beside it (`<folder>.next`), at low priority and for two minutes at most, before the
  update is offered. It is not built early with less than 2 GB free, when memory is short, when you pressed **Install this update** and wait for it, or when this Mac runs its own server from that folder. When it was not, or is not the same any more, it is built after the press. Nobody is
  told about an early build that failed. Until the update goes in it takes the room of a second code folder; it goes when updates are switched off, and at the first check after Talos was restarted.
- Then it looks for a quiet moment. This look sees only sessions that run in a terminal: Main and every thread session quiet (no turn, nothing asking you, nothing typed in a box, no key
  in an attached terminal for 2 minutes), and no background work under any of their panes (a shell that claude started, a
  command still running, or anything else that is not claude or one of its MCP servers). Quiet must hold for two looks 30 seconds
  apart. It never gives up: if an agent is still working, the default thread gets one line, and after 3 minutes the update goes in anyway. Only
  your own typing, or a message you just sent, still holds it. Unsent text in Main's box holds it until the text has been the same for 2 hours; a copy is kept.
- **An agent that runs inside Talos (the default for a new install) is not part of that look.** An automatic update can interrupt it in the middle of an
  answer, after the notice below. Talos sends that work again, or tells you.
  A thread there that runs background work is waited for like the others (3 minutes at most). The update ends that work; Talos then wakes the
  thread, tells it what was stopped, and names it in the main chat.
- Setup counts too. While the setup window is open, setup is unfinished and somebody was busy in it in the last 30 minutes (a
  press, typing, a new step, or a download or install still running), no automatic update swaps the app. A closed or abandoned setup
  holds nothing, and your own **Update now** does not wait for it.
- The default thread gets "Talos will update to 1.5.0 in about 3 minutes. Your main agent restarts then. Send any message to make it
  wait." (the 2-minute notice and the last two quiet looks). A message from you before the install (status.json `last_owner_at`
  changes) or a session getting busy postpones it by 30 minutes, with one line saying so.
- Then `auto-update-apply.sh` moves the checkout, swaps the app and opens it. Every mode, check and way back: [auto-update-apply.md](auto-update-apply.md).
- An app running from a translocated copy (a path under `AppTranslocation`, because it still carried the download flag) never
  updates: it fetches nothing and says once in the default thread "Talos is running from a temporary copy; move it to
  Applications and reopen it, then updates can install.".
- Right before the swap the running app must pass the same health check itself (Main running, the bridge live on the relay). "Update now"
  checks less: with the agent inside Talos it asks only that the agent is up, and a Mac whose setup never finished skips the check.
  Pressed on this Mac while the agent does not run, "Update now" and "Finish update" ask only that the Talos server answers: the new
  version may be the repair, and the health gate below still decides whether it stays.
  If the check fails, the checkout goes back, the default thread gets one line, and the update is tried again after 30 minutes, then less often, up to every 6 hours.
- The health gate: the swap then waits, in its own session, up to 5 minutes for the NEW app's own report that it came up healthy: Main running under the new app, and a live bridge on the relay running the release's commit. No report in time,
  whether the new app never started, hangs or never got ready: `install.sh --rollback` puts the previous app back, the code folder goes back to the previous
  commit, and the previous app opens and posts "Talos 1.5.0 didn't start properly, so it went back to 1.4.0. The update is paused
  for a week."
- The guard (`AutoUpdaterGuard.swift`): after a power cut in the middle of the swap, the scheduler's timer finishes or undoes it, 12 tries at most, five minutes apart. There is none on a Mac without the scheduler or with its timer off, or for a Talos home in another place than `~/.config/talos/app`.
- `$TALOS_APP_HOME/auto-update/skipped.json` holds the versions the health gate rolled back and when; each is skipped for 7 days
  and then tried once more (a newer version is tried at once). Delete the file to try again sooner.
- Anything that fails before the swap leaves the app and the checkout as they were; a failure after the checkout moved puts it
  back. Two cases stay as they are and say so: a code folder with settings Talos doesn't trust stays on the new version, and a way back that can't be checked waits
  for **Try again** in the update window. The default thread gets one line: "Updated to 1.5.0, your agent restarted."
  ("Talos updated to 1.5.0." when Main did not have to restart) or "Talos couldn't update to 1.5.0: <why>. It's still on 1.4.0." A failure is said once per version and reason, and that version is not tried again for a day. Every step is a row in the Mac app's log (`auto_update ...`).
  To see where the time goes: `prepared_early`, `update_now`, `prepared` (`early=1`: nothing was built again), `applying` (the swap starts), then from the new app `app_opened`, `helper_kick` (the background helper restarts), `bridge_up`, `healthy`.
  Once the new app is healthy, every agent folder the app knows gets that release's Talos files and hook list; a folder that fails keeps what it had, and the owner gets a second plain line.
- The first change to `kit/` after a release raises `kit/VERSION` once; later ones ride along (`scripts/kit-version-check.py`, red in CI and at publishing otherwise).
- **Check for Updates.** The Talos menu (under About) has "Check for Updates..."; it runs the check now
  and opens a small window (`UpdateWindow`) that shows the updater's live step (`UpdateStatus`). Once a release is downloaded and verified the menu bar menu shows "Install update...", the other two read "Update to x..."
  with a dot and a banner says so once (a panel that never takes focus and can never become key). "Update now" needs a real click. **It does not wait for your agent**: what the agent was doing
  is cut off, and Talos sends it again or tells you. Only your own typing, or a message you just sent, still holds it. After 2 hours of waiting it gives up with nothing moved. "Later" keeps it pending.
- `talos-app update` asks for a check now, through `$TALOS_APP_HOME/auto-update/check-now.json`.
- Main's launch always carries `--dangerously-load-development-channels server:talos-app` (`MainChannelFlag`, added to the launch
  and saved in the command too), so a command saved or imported without it still gets pushed messages after an update.
- `install.sh` keeps a clone that is already recorded when it runs from another checkout, and says which it kept;
  `--use-this-clone` switches. An update writes the record again with the same folder.
- Turning the switch off stops a check or a waiting update at the next look (30 seconds), putting the checkout back if it had
  moved; a swap already started finishes.

**Publishing a release** (the owner's Mac, by hand): `scripts/release-cut.sh cut <version> <notes-file>`, then `release-cut.sh promote <version>`. It dispatches the full CI run, makes the public snapshot and the tag, builds, signs, notarizes and publishes a release candidate, and refuses in one plain line. Every step and what it needs is in the header of that script; the same for `release-app.sh`, `release-sign-manifest.sh` and `release-publish.sh`, which it runs.

### Going back one version

**Turn off "Automatic updates" first.** With it on, the older app sees the newer release at its next check, about a minute after it opens, and
installs it again; going back by hand does not skip that version.

Each install that replaces a Talos keeps the copy it replaced, hidden beside the app as `~/Applications/.Talos.app.previous`.
One copy is kept, and only if it still passes `codesign --verify`. To put it back:

```bash
apps/desktop/scripts/install.sh --rollback
```

- It quits a running Talos, swaps the kept copy into `Talos.app` and reopens it, the same way an install does (`--dest`,
  `--no-open` and `--no-quit` work here too). It prints which version, build and commit (`build-app.sh` stamps the git sha) is now installed and which is kept.
- The version you rolled back from becomes the kept copy, so running `--rollback` again goes forward to it.
- It changes only the two bundles. Your login item, `~/.config/talos`, your settings and the agent's tmux session are left alone.
- It refuses, and changes nothing, when no previous version is kept (exit 3), or when the kept copy is a link, is not Talos
  or no longer verifies. The message says which. A first install keeps nothing, so there is nothing to go back to until
  the second.
- If it is killed outright (power loss, `kill -9`), `Talos.app` can be missing until you run `install.sh` again: it puts the copy back before doing anything else.
- With the local signing certificate, the copy you go back to is signed the same way, so macOS keeps its privacy grants.
  Ad hoc builds are asked again, as after any rebuild.
- This goes back the app only. `talos-app rollback` ([SETUP.md](SETUP.md), "Going back") puts the checkout and the bridge back.

## First run

Open Talos. On a Mac with no Talos yet, the **Set up Talos** window opens by itself; every step is a click. Close it and the Talos
menu brings it back with **Set up Talos…**.

If Talos restarts in the middle of setup (an update, a restart of the Mac), setup opens again where you were, with a pasted invite
link still in its box; nothing presses **Join** for you.
Until setup is finished or closed, the big Talos window does not open by itself, and a
click on the Dock icon brings setup forward. The one exception is connecting this Mac: the window opens there so you can press
**Continue**, and setup comes back in front once the Mac is connected.

Did you already make the agent folder and connect your own server ([`SETUP.md`](../SETUP.md), steps 3 to 5)? Close that window and
use "Advanced: use a folder I already have" below: without an invite, the setup window sets this Mac up with the server inside the app.

1. **Welcome to Talos**: press **Get started**. Your agent does everyday work on its own and asks before anything risky; the line beside the button says so. Tick **Ask me before changes** there if you want to be asked first. Settings, This Mac, Permissions changes it later.
2. Talos and Claude load behind the next two pages; one line at the bottom says how far they are.
3. **Got an invite? Paste it. No? Continue.** An invite link comes from someone who runs a Talos server: press **Join**, and Talos then also works on your phone. **Continue** gives you the whole app on this Mac alone; your phone can come later.
4. **Get Talos going**: you need a paid Claude plan. **Install Claude** if it is missing, **Sign in with Claude** (your browser opens by itself on a new Mac). Then Talos starts by itself, and one line says what it is doing; **Stop** ends that. Without an invite, your chat opens next. If you could bring recent Claude chats along, or an agent moves to this Mac, press **Start Talos**.
5. **Connect this Mac** (only with an invite). If Talos asks you to check four words, compare the ones in the small Talos window with the ones in the chat window, then press **The words match**.
6. **Use Talos on your phone?** Without an invite, the chat asks this once, after your agent's first answer or, if you set up your own agent, after its questions: **Connect my phone** shows the ways to do it, and **Use Talos on your phone…** in the Talos menu and in Settings, This Mac, Accounts, does the same later. With an invite, setup asks here: scan the code, and press **The words match** only if both show the same four words. **Connect a phone…** in Settings, This Mac, Accounts, does it later.
7. Whether this Mac stays awake, your agent asks in the chat after your first reminder. A closed lid can still put it to sleep. Change it in Settings, This Mac, General.

The Talos window then asks "How do you want to start?": write a message, plan your day or make a checklist, right away. Below that, you can set up your own
agent with a few short questions, or start a project. Close it and your agent greets you with the same three things.

Permissions come later, when a task needs one. To give them now: the Talos menu, Settings…, This Mac, then Permissions. Add Full Disk
Access, Accessibility and Screen Recording only if you want the agent to use them.

If Claude is signed out later, a sign-in card with Claude's link and a box for the code comes to your phone, or choose
**Sign in to Claude…** in the Talos menu.

The agent's screen is an optional extra. Setup, sign-in and everyday use never need it on a new install.

### Advanced: use a folder I already have

In Settings, This Mac, Setup, **Use a folder I already have…** opens a checklist: green rows for what is installed, one line of
fix for the rest. Nothing blocks.

**Agent folder** is the first row: press Choose folder… and pick a folder, then press one of three.

- **Create** runs this clone's `install.sh` for a new Talos agent (the folder must be new or empty, or already a Talos
  agent, which is left as it is; it refuses a folder that is not empty and not a Talos agent, and a cloud-synced one; it
  never deletes). If it stops part-way it says so and
  leaves the folder for you to move aside.
- **Adopt** connects a Claude Code folder you already use.**Connect** changes only the
  folder's `.mcp.json` (your other servers stay) and Talos's own hooks in `.claude/settings.local.json`.
  CLAUDE.md, `memory/`, `wiki/` and your skills are never touched. Invalid JSON changes nothing, and a `talos-app` entry
  that runs another clone is replaced only if you say so.
- **Choose** uses a Talos agent folder you already have.

On first setup each one saves your folder, flags and environment in `~/Library/Application Support/Talos/desktop.json`
(mode 0600: closed to other users of this Mac, not to programs running as you) as its last step, then starts the session unless Claude is not signed in. After setup they change
only the folder, which applies the next time the agent starts. Adopt runs `talos-app adopt` for
you.

Your own launch command still works: Settings, This Mac, Setup, **Import my start command**, paste the whole `claude ...` line (including your existing flags) and
press Import; it saves and starts the session. **Take over a running agent**, **Look for one**, reads the folder, flags and session id of a
session that is already running in Terminal; it cannot read environment variables, so Import the command first if
yours sets any.

**Permission mode**: on the first setup screen, and later in Settings, This Mac, Permissions, one choice: Auto (recommended), Ask me or
Bypass all. Picking one
replaces the permission flag in your saved launch command (`--permission-mode auto`, `--permission-mode default`,
`--dangerously-skip-permissions`; never two) and restarts the agent for you, a cold start: Talos stops the old claude process
and starts it again with the saved command and the same conversation; an agent on the Claude Code CLI then asks you to confirm the
development-channel dialog once.
A choice that lets the agent ask less than now counts only as your own press, with this Mac's mouse or keyboard; one that a program makes changes nothing. The start command and the import under Setup take the
same press. macOS can't tell a press with VoiceOver from a program's, so with VoiceOver on Talos says the way on a phone: ask your agent there, and press Allow if a card asks.
While a turn is running it asks first. A command with no permission flag shows Auto (Claude Code's own default since 2.1.283);
an imported command with `--dangerously-skip-permissions` shows Bypass all; any other combination (plan, accept edits, two
flags that disagree) shows "Custom (set in Setup)" and is left alone until you choose a mode. Under Bypass all
no permission cards reach your phone.
**An agent that runs inside Talos (the default for a new install)** changes its mode at once when you ask it to: no restart, no popup on the Mac, and one line in the thread
("Main changed its permission mode to Auto."). Bypass is refused there unless Main was started with it allowed.The agent can change the mode when you ask it to (`permission_mode`, docs/bridge.md); the Mac does it only while **Lock
Talos settings** is off, and a change toward more freedom (Auto or Bypass all) after text from outside reached the agent
waits for your Allow on a card. A switch by the agent to Bypass all always posts a visible line to your phone.

**Sign this device in**, lower on the same screen, does what **Connect this Mac…** in the Window menu does: it pairs the Talos window
with your relay as another device. It runs `talos-app enroll --label "Mac app"` for you and shows four words in a small window; press
**The words match** when they are the ones in the Talos window (the same check as [`SETUP.md`](../SETUP.md) step 6).

### Advanced: an agent on the Claude Code CLI

An agent that runs on the Claude Code CLI instead of inside Talos (one set up before that was the default, or one
Talos took over while it was running) starts in a pane, and Claude Code asks about the development channel at every start. A new install never sees this.

If that agent is still running in a terminal, quit it there, then choose **Start Talos** in the Talos menu. The pane shows the warning;
Talos presses Enter for you, every time, when it is exactly the warning for the one channel Talos adds, `server:talos-app`. Anything
else stays on screen and the menu says Talos needs you, and the warning comes up as a **Needs-you popup on the Mac**: "Allow Talos's development channel?" with the screen's own two buttons,
"I am using this for local development" and "Exit". When nobody may be at the Mac, the phone gets one plain line ("Main is waiting at your Mac: answer the Talos popup there"); the answer is at the Mac. Your real click on the first button is your confirmation (a click sent by a script, Accessibility or another program does nothing, and one through Screen Sharing, Sidecar or Voice Control may not either); "Exit"
presses Exit and leaves Main stopped until you start it again. An Enter you press in the pane lets that one start through, but is not
remembered (anyone with tmux can press one), so the next changed start asks again. The popup names any channel Talos did not add, and, when it is your start command that changed (another program,
flag, environment variable or folder), says which piece (never a value): the first start after a change waits for your click
once, and the next starts are automatic again.

**The seal.** The launch you confirmed is stored in `desktop.json` (`confirmed_launch`) together with a MAC
(`confirmed_launch_mac`) made with a 32-byte key kept in your Keychain (service `com.talos.app.launch-seal`, this Mac
only, never read with a prompt), so a program that only writes the file cannot make an edited launch look confirmed. A missing
key, a missing or wrong MAC or a Keychain that cannot be read all count as "not confirmed": the warning waits for your click
on the Mac popup, and the click seals it again. The key survives an update signed with the same certificate; an unsigned (ad hoc) build asks at every start.

**What the seal does not stop.** It stops accidental and casual auto-accepts of a changed launch: an edited confirmed launch
in `desktop.json` is not trusted. `desktop.json` is writable by anything running as you. It does not stop an agent running as you with access to tmux, which can press Enter on Main's dialog itself; agent guards
do not block tmux. Nor does it stop a program running as you that sets out to forge it: Apple's `security` tool can overwrite the
key's value with one that program knows, with no prompt and without changing who may read it, and the program can then seal a
changed launch itself. The one development channel the app ever answers is still `server:talos-app`.

Turn **Answer Claude's start-up question for me** off in Settings, This Mac, Setup, and Talos never presses the key by itself.

While the same agent is still running in Terminal, Talos refuses to start a second one ("another session holds the
channels"), so a chat channel does not lose its connection by accident.

### Advanced: the rest of that checklist

- **Tools.** claude, bun and tmux (optional on a new install) are found by absolute path through your login shell's environment (never a bare name) and
  shown with their version and path. A missing one has a button: claude and bun open their official install pages; tmux runs
  `brew install tmux` as you (never an administrator) when Homebrew is installed, else opens brew.sh.
- **Sign in to Claude.** Your browser opens; if the page shows a code instead of coming back, there is a box for it. This signs in Claude Code, not Talos (that is **Sign this device in**, above). Talos never keeps the code.
- **Start Talos.** An agent on the Claude Code CLI asks about its development channel, answered in the Talos popup. This step says "done" only when
  Main's Talos bridge is live (`status.json`, written by a process of Main's group).
- **Rules for your agent.** One box of plain sentences, empty by default (for example a rule to keep patient details out
  of anything the agent writes). Saved as `<agent folder>/.claude/rules/owner-rules.md`, which Claude Code reads at the
  start of a session, so it applies the next time the agent starts. It is a file of its own beside the kit's
  `talos-defaults.md` and `talos-memory.md`: an update never replaces it, and Talos only ever changes a file it wrote (it carries a first line
  saying so). Empty text removes that file.
- **Join a server.** Settings, This Mac, Setup, "Join a server...": paste the link from email or Slack; Talos asks "Join this Talos?" first. The invite code never shows in `ps`, the log or Copy details. **Go back to <earlier server>** undoes the last change of server.

## What the menu bar shows

| Icon                 | Means                                                                   |
| -------------------- | ----------------------------------------------------------------------- |
| Talos's head         | The session is up, the bridge is connected and the relay answers        |
| Head with pulse arcs | The agent is working                                                    |
| Head with a dot      | Something needs you: a dialog in the pane, or a card waiting in the app |
| Head with a slash    | The session, the bridge or the relay is down                            |
| Faint head           | The session is up but the bridge or relay cannot be confirmed           |

The menu under the icon is short, with no submenus:

1. One line that says how things are ("Talos is working", "Your agent is off", "Talos can't reach its server", ...), and at
   most one button under it that fixes it.
2. **Open Talos**, **Send a quick message…**, **Restart my agent** (not shown while the button above is **Start Talos**).
3. **Sign in to Claude…** (always there for an agent that runs inside Talos), **Install update…** and **Allow updates…** (only when there is something to do), **Settings…**, **Settings in a Separate Window…**, and, below a divider, one Quit item:
   **Quit Talos** when the agent keeps running (tmux or the SDK), **Quit Talos and my agent** when it stops with the app.

**Settings…** opens the Settings inside the Talos window. While that page cannot help (no server joined, signed out, or it
cannot load) it opens the Mac's own window instead. On the Mac the agent runs on, that page has a group **This Mac**: General and Agent, which
the page draws, and Accounts, Permissions and Setup, which the app draws in the room the page leaves, as it does with the state, Start, Stop and
Restart at the top of Agent. **Settings in a Separate Window…** opens the same five tabs by themselves. With VoiceOver, Voice Control or a shared
screen it is the place to change the seven settings that need a real click or key (`press` in `packages/protocol/src/mac-settings-rows.ts`).

The bridge's state is read from `$TALOS_APP_HOME/status.json`, which the live bridge rewrites every 15 seconds and whenever
its connection changes (see [`bridge.md`](bridge.md), "status.json"). It says healthy only if the file is under 45 seconds
old, the process in it is still running, it is the live bridge, and it is connected to the relay. **A bridge that was
already running before you updated never wrote that file: restart the agent once** (**Restart my agent**);
until then the menu can keep saying "Talos is checking the connection…". `talos-app status` and `talos-app status --json` show the same facts from a terminal.

## Everyday use

| I want to...                                                   | Do this                                                                                                                                                                                                                                          |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Open the app in a window                                       | Menu, **Open Talos**. Closing the window only hides it.                                                                                                                                                                                          |
| Read Help                                                      | **Talos Help** under Help at the top of the screen.                                                                                                                                                                                              |
| Optional: see or type into an agent on the Claude Code CLI     | Window, **Show my agent's screen…**, or **Show my agent's screen** in Settings, This Mac, Setup. It is the real session; closing it stops nothing.                                                                                               |
| See the agent or a thread's session in the Talos window        | The three dots beside Settings, **Terminal** (Mac app only), then the tabs across the top (below). Leaving it ends only the view.                                                                                                                |
| Send a quick message from any app                              | The compose hotkey, type or dictate, Command-Return. Esc closes without sending. Change it: Settings, This Mac, Setup.                                                                                                                           |
| Put a screenshot in a thread from any app                      | Control-Option-Command-S, drag a region: it waits in the last thread's box, unsent. Change it: Settings, This Mac, Setup.                                                                                                                        |
| See a thread's own session, or answer a question it stopped on | Window, **Show my agent's screen…**, then pick the thread in the sidebar (below).                                                                                                                                                                |
| Stop or restart the agent                                      | Menu, **Restart my agent**. It is stopped in Settings, This Mac, Agent, as **Stop**; **Quit Talos and stop my agent** in Setup ends the agent where quitting alone would leave it running; a thread that runs without a window may keep running. |
| Quit Talos with the keyboard                                   | Hold Command-Q for about a second and let go, or press it twice. Change it: Settings, This Mac, General.                                                                                                                                         |
| Start Talos when I log in                                      | Settings, This Mac, General. Off by default.                                                                                                                                                                                                     |
| Turn the companion on or off                                   | Settings, This Mac, General, or the Window menu.                                                                                                                                                                                                 |
| Update Talos                                                   | It updates itself. Look now: **Install update…** in the menu, when one is ready. A build of your own: build again and run `install.sh`; a tmux agent keeps running through it.                                                                   |
| Go back to running it in Terminal                              | Settings, This Mac: **Copy the terminal command** in Setup, **Stop** in Agent, then paste it in Terminal.                                                                                                                                        |

## How a new reply reaches you

With the companion on, a new reply in a thread comes from him, not from a macOS banner:

- His bubble shows the thread name in capitals with "new reply" ("WORK · new reply"), the first line of the reply (cut with "…"), and two buttons. **Open**, or a click on the bubble, takes you to that thread. **Later** puts it away; the reply stays in Talos.
- It stays until you press Open or Later, or for 30 seconds. A pointer on him or on the bubble holds it, and a new reply restarts the clock.
- **What is on screen.** The first line of the reply is never put in a notification and never stored, but a screenshot or a screen share can show the bubble. If the text of a reply must never be seen, turn him off or snooze him.
- **A reply is never lost.** Each ends as exactly one of: his bubble, a macOS banner, or the page's own banner. When he can't speak (snoozed, off, a call, quiet hours), the page or macOS shows it.
- He keeps off open sheets, the message box and every control on the page (`modal_view` and `controls_view` in `packages/protocol/src/native.ts`).
- Quiet hours (Settings, quiet window) hold his bubble back and add no banner. The app does not read macOS Focus, so Focus silences the macOS banner but not his bubble, as with every other bubble of his; turn him off or snooze him to silence it.
- Settings, This Mac, General: **It brings me new replies** (on by default). Off gives the short one-line "New reply in <thread>" bubble and the page's own banners. **Also show reply banners with the Talos character**, in Agent (off by default), also posts the macOS banner when Talos is in the background; it does nothing while you are working in the Talos window.

## The agent's screen: Main and every thread session

Settings, This Mac, Setup, **Show my agent's screen** opens one window, titled Talos Terminal (so does Window → **Show my agent's screen…** at the top of the screen; it has no key, because ⌘K is Search in the Talos window). The **Sessions** tab has a sidebar listing Main and
every thread session, each with a state badge: Working, Idle, Parked, Stopping, Failed or Needs you (Main shows Live, Starting,
Stopping or Not started). Click an entry, or press ⌘1 to ⌘9 while the window is in front, and the terminal beside the list
switches to that tmux session. The list follows the sessions live.

- **Live, idle, working or starting:** the terminal is that session's real pane.
- **Needs you:** the pane is waiting on a Claude Code prompt (such as "trust this folder"). Answer it in the terminal; Talos
  types into a dialog only for a tap on a card (folder trust, MCP consent: Up or Down and Enter, see OPTION-C "Needs-you prompts"),
  never otherwise. The thread also got one plain line saying so, unless the bridge made a card for it.
- **Parked or not started:** nothing is running, so a **Resume** (or **Start**) button stands in for the terminal. It asks the
  session to start, resuming the same conversation.
- **Failed:** the error in words, no terminal.

The **Thread agents** tab lists only the threads. Pick one, then press **Attach** to see its session. A thread that stopped at a question
only the Mac can answer has **Open claude in this folder** instead: answer the question there, then press Restart in the thread's settings.

## The Terminal screen: a tab for every session

The three dots beside Settings, **Terminal** (in the Mac app; on a phone or in a browser the same entry offers a remote terminal, with a shell choice, once your Mac allows it). Across the top is a strip
of tabs: **Main**, then every thread that has its own session, each with a state dot and a word: working, live, parked, needs you,
failed (also starting, stopping, not started). The picked tab is underlined; the raw Claude CLI terminal is below it. The list is
the same one the agent's screen window shows, so the two always agree.

- **Switch:** click a tab, use the arrow keys, Home and End on the strip, or press **Ctrl+1 to Ctrl+9** (Main is 1). On this screen
  those chords pick tabs instead of opening thread 1 to 9. A number with no tab does nothing. The tab you picked last is
  remembered for that window.
- **Switching is safe:** the Mac re-points only its own `tmux attach` at `=agent` or `=t-<thread>` on Talos's tmux server.
- **Parked or not started:** a Resume (or Start) button stands in for the terminal.
- **Failed:** the error in words, no terminal. **Needs you:** the terminal shows the prompt; answer it there.
- The terminal needs room for 80 columns by 24 rows. Click inside it before typing: the page never moves your typing into it.
- **Needs attention because it stopped at a question only this Mac can answer** (a session from before a prompt was kept for
  you, or one nobody answered for 15 minutes): nothing is waiting in a pane. The tab shows what the dialog said and a button,
  **Open claude in this folder**, which starts a plain `claude` in the thread's folder in the tab. You read the dialog and
  answer it yourself. Closing the window ends that claude. Then open the thread's settings in the app and press **Restart**:
  that resumes the same conversation. (A message alone does not start it; while the thread shows Needs attention, your message waits
  and a card lets you give it to Main. **Start fresh** begins a new conversation.)

**Choose… for a thread's folder.** The Folder box in a thread's own-session settings has a Choose… button. In the Talos window it sends `pick_folder`
(a request id and, optionally, where to start); the Mac shows an `NSOpenPanel` (folders only, one folder, nothing created; the page cannot change
that) and answers `folder_picked` with the absolute path or `null` for Cancel.

**A folder dropped on a thread.** The page sees that a folder was dropped, not where it is. The Mac app keeps the folder's place in its memory under a random id, for 10 seconds and only for a signed-in page. On the owner's signed request it copies the folder into the Talos home, and the bridge checks the copy and puts it into the thread's folder.

## The Terminal pane: your own shell beside a thread

Beside a thread, the Terminal pane is your own login shell, started in that thread's folder when the thread has its own
session, and in the agent folder otherwise. `+` opens another tab; closing the pane ends its shells, hiding it does not. It exists only in the Mac app, and
nothing reaches it over the relay. More in [`docs/TERMINAL-PANE.md`](TERMINAL-PANE.md).

## When something is wrong

- **"Blocked: another session holds the channels".** The agent is still running somewhere else (Terminal). Stop that one
  first.
- **The menu keeps saying "Talos is checking the connection…".** The bridge has not written `status.json` yet. Restart the agent so it runs this
  version of the bridge.
- **The menu says Talos can't reach its server, but the agent is running.** Run `talos-app status` and `talos-app doctor` in a terminal;
  `talos-app logs` shows the bridge log.
- **Sign in cannot find `talos-app`.** Run `apps/bridge/scripts/install.sh` again (it puts `talos-app` on your PATH), or
  type the command in Settings, This Mac, Setup, **talos-app command**, for example `bun run <repo>/apps/bridge/src/cli.ts`. Talos also finds the bridge
  folder from the agent folder's `.mcp.json`.
- **The agent restarted itself.** That is the crash restart working. The log says why: `~/Library/Logs/Talos/supervisor.log`
  (event names, ids, reasons and sometimes file names, never your messages).
  A restart that cannot launch is tried five times, then the Mac posts one line to your default thread.
  An agent that ends by itself with exit code 0 (an `/exit`, a self-update) is started again too, after the shortest wait, but is
  not counted as a crash; more than ten such exits in an hour leave it stopped, with one line on your phone. To keep Main off, use Stop, not `/exit`. With auto-restart off no exit restarts it. A conversation that can't be resumed stops Main with "can't be resumed", never quietly empty.
- **"Talos couldn't start: its settings file (desktop.json) can't be read".** `~/Library/Application Support/Talos/desktop.json`
  is there, but it is not valid JSON or holds a value of the wrong kind (a number where text belongs, say). Talos starts nothing
  and saves no setting while that is so, and posts one line to your default thread when the app opens. Fix the file, or move it out of the folder to set up again, then quit and reopen Talos.
- **You reopened Talos and Main is "starting", with the popup up.** Main was still on the development-channels warning when the
  app went away. The app does not press Enter on a session it re-attached to (an earlier copy may already have): click the
  popup, or press Enter in the pane.
- **The menu says Talos put back the last good setup.** The agent crash-looped, or the bridge stayed down for five minutes
  (counted while the Mac is awake, after the bridge was up in this start). It happens by itself once, then waits for ten healthy minutes. If the restore failed, nothing was restarted: run
  `talos-app restore-last-good --list` in a terminal. Restoring by hand stays in the Mac menu and Terminal; the phone can
  only restart the agent.
- **A phone restart is ignored while you have stopped the agent at the Mac** (the menu says so): your Stop wins. The app acts on one phone request per two minutes. For an agent in a window, your
  Stop is not remembered across a quit: after you reopen the app it is no longer stopped, so a new phone Restart tap sent after
  the reopen does start the agent. Nothing happens then if the app is not running.
- **Main running without its bridge.** Within 60 seconds (`bridgeWait`) of the warning being answered, the bridge must have written a live `status.json`. If not, Needs you says "Your agent is running but
  Talos on your Mac didn't start", with the last line of Claude Code's log for that server when it can be read
  (`~/Library/Caches/claude-cli-nodejs/<agent folder>/mcp-logs-talos-app/`). A damaged `config.json` in the Talos home (not valid
  JSON, so the bridge refuses to start) is named as the reason first, since that log often says only that the connection closed.
  Main is not stopped. The line clears when the bridge goes live.
- **Main's bridge live but off the relay.** Once the bridge has been seen live, `status.json` saying `relay.connected: false` for 3
  minutes (the contract's `relay_down_s`) is Needs you: "Talos on your Mac can't connect to the Talos server", with the reason and what
  to do from `relay.trouble` (docs/bridge.md, `status.json`); with no reason it says that Talos keeps trying by itself and, if it
  lasts longer than a few minutes, to turn off any VPN or firewall, try another network, or tell whoever runs your Talos server. A bridge that another copy of Talos replaced says "This Mac's Talos is not getting your messages". Nothing is restarted; the line clears when the bridge connects again.
- **Main not picking up messages.** `status.json`'s `unseen_oldest_at` (an owner message Main was told about, with no bridge tool call
  since) 5 minutes old (`unseen_s`), with Main's pane silent for 2 minutes (`unseen_quiet_s`) and nothing printed since that message, is
  Needs you: "Main isn't picking up messages". Talos never restarts it for that by itself.
- **Main's environment** is your login shell's plus `desktop.json` `env` (its `PATH` wins; if the login shell cannot be read in 5
  seconds the app's own environment stands in, with `desktop.json` on top, and the log says `login_env_unreadable`). Under tmux it reaches Main only through a launch file (0600, deleted as soon as it runs), so no value is in a tmux argument.
- **A thread session's environment** is built the same way at each start: your login shell's plus `desktop.json` `env` as it is
  then (its `PATH` wins). A login shell that cannot be read keeps the last good answer; while `claude` is not on the `PATH` in use, a start is held (the log says `worker_start_held`). If a Finder-opened app keeps saying
  `path_from=app`, pin `PATH` in `desktop.json` `env`.
- **`.mcp.json` names bun by its absolute path**, because Main can start with a bare PATH. `talos-app doctor`
  warns about a bare `bun` and says to run `talos-app install-mcp --agent-dir <dir>`. A `PATH` you put in the entry is kept; the one an earlier Talos wrote is removed on the next `install-mcp`.
- **macOS asks for the Desktop folder again.** The app was signed differently from last time. Use the local signing
  certificate above, or grant it again.
- **A bug report.** `talos-app report --out report.txt` bundles doctor, status and the log with keys, tokens and your home
  folder removed. Read it first.

## Files

| Where                                              | What                                                                                                                             |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `~/Applications/Talos.app`                         | The app (by default)                                                                                                             |
| `~/Applications/.Talos.app.previous`               | The version the last install replaced (`--rollback`)                                                                             |
| `~/Library/Application Support/Talos/desktop.json` | Your session settings (0600)                                                                                                     |
| `~/Library/Logs/Talos/supervisor.log`              | What the supervisor did, and why something in the app failed: event names, ids, reasons and sometimes file names, never messages |
| `$TALOS_APP_HOME/status.json`                      | The bridge's health, written by the bridge, read by Talos                                                                        |

## Tests

`apps/desktop/scripts/test.sh` runs the Swift suites; `apps/desktop/scripts/ci.sh` is what CI runs.
