# Setting up Talos on your own accounts

> **The ordered path is [`SETUP.md`](../SETUP.md) in the repository root** (prerequisites, the installer, the relay, the bridge,
> starting the agent, the phone, then the extras, with a check after each step). This page is the detailed reference for the
> relay, the bridge and the phone; `SETUP.md` links here for them.

This guide takes you from nothing to your first message on your phone. You do not need to be an engineer. Steps 1 and 3 are
commands: your coding agent can run them for you, or you paste them yourself. Starting the agent and adding your phone (steps 4
and 5) are clicks in the Talos app. Allow about an hour the first time.

## What you are setting up

Three pieces work together:

| Piece      | Where it runs                            | What it does                                                                                                                   |
| ---------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| The app    | Your phone (or any browser)              | Where you read replies, send messages and approve things.                                                                      |
| The relay  | Railway (a hosting service), $5 a month  | A small always-on server that connects your phone to your Mac. It keeps messages for 7 days.                                   |
| The bridge | Your Mac, next to your Claude Code agent | Hands your messages to the agent and sends its answers back. It dials out; nothing on your Mac is reachable from the internet. |

Your Mac keeps your messages for good. To have old ones deleted, choose a time in Settings, under Privacy & sharing, Chats and attachments. The relay keeps an
encrypted copy of every message for 7 days, delivered or not.

You will need:

- A paid Claude plan.
- A Mac with [Claude Code](https://claude.com/claude-code) installed and an agent folder (any folder you run Claude Code
  in works; a [Talos](https://github.com/treynortetik-creator/talos) install works too). Signing in to Claude needs no
  terminal: when Claude is signed out, or its sign-in runs out in the middle of a turn, the app shows a sign-in card with
  Claude's link and a box for the code (docs/bridge.md, "Signing in with no terminal").
- [Bun](https://bun.sh) 1.4.4 or newer, [Node](https://nodejs.org) 24, and pnpm 10 (`corepack enable` turns it on).
- A [Railway](https://railway.com) account on the Hobby plan ($5 a month), and a GitHub copy of this repository for Railway to
  build from. The free trial ends after 30 days or $5 of use, and then the relay stops.
- An iPhone with iOS 18.4 or newer (or an Android phone, or just a desktop browser). On iPhone the app must be added to
  the Home Screen before it can send you notifications.

## Step 1. Get the code on your Mac

```bash
git clone https://github.com/<you>/talos.git
cd talos
corepack enable
pnpm install --frozen-lockfile
```

Everything below is run from this folder. The `talos-app` command does not exist yet: Step 3 installs it as a real
command on your PATH (it is a small script, not a shell alias, so it works in every new terminal). Until then, any
`talos-app <command>` in this guide can be run as `bun run apps/bridge/src/cli.ts <command>` from this folder.

## Step 2. Create the relay on Railway

1. In Railway choose **New Project, Deploy from GitHub repo** and pick your copy of this repository. Then open the
   service's **Settings** and set, by hand: the Dockerfile path `apps/relay/Dockerfile`, the healthcheck path `/healthz`
   (timeout 60 seconds), the watch paths, restart on failure (10 retries), one replica and sleep off. The full list is in
   [`deploy-railway.md`](deploy-railway.md), "Dashboard settings". Services are configured in the Railway dashboard: a
   new service cannot read its settings from the repository, so without the Dockerfile path the build does not find the
   image. The build should then succeed, but the first start fails with "Invalid relay environment" because the
   variables are not set yet. That is expected.

   > **Deploying from the command line.** A command-line deploy (`railway up`) may not use the Dockerfile path from the
   > dashboard. If it fails to find the Dockerfile, set the service variable
   > `RAILWAY_DOCKERFILE_PATH=apps/relay/Dockerfile` and deploy again.
   >
   > **Auto-deploy.** Connecting the GitHub repository (as above) turns on auto-deploy: every merge to `main` builds
   > and deploys the relay. Turn it off under the service's **Settings, Source** if you would rather deploy by hand.
2. Open the new service, go to **Settings, Networking** and press **Generate Domain**. When it asks for a
   target port, enter `8080` (and set `PORT=8080` in the variables below) so Railway does not have to guess. You get an
   address like `https://your-relay.example.com`. This is your relay address.

   > **Important: pick your address once.** Your passkey is tied to this exact address. If you later move to a custom
   > domain, every passkey and every enrolled device stops working and you must enroll each one again (see
   > "Moving to a new address" below). The free Railway address is a fine long-term choice.
3. Add a **Volume**. It is not under the service's Settings: press **Cmd-K** on the project canvas and search for
   "Volume" (or right-click the canvas and choose it), pick this service, and set the mount path to `/data`. Make it 5 GB:
   you may upload up to 200 MB a day and the relay keeps files for 7 days, which is 1.4 GB, and files from your Mac, pages and
   bug reports come on top. Pick more if you send many files. The database and any uploaded files live there, so it must exist
   before the first real start. When less than 64 MB would be left free, the relay refuses new files (messages still go through).
4. Open the **Variables** tab and add the ones below. `.env.example` in the repository lists every variable the relay reads, with a
   one-line explanation (the Mac bridge's own settings are not in it: they go in `bridge.env`); these are the ones you must set:

   | Variable            | What to put                                                                                                 |
   | ------------------- | ----------------------------------------------------------------------------------------------------------- |
   | `NODE_ENV`          | `production`                                                                                                |
   | `PORT`              | `8080`                                                                                                      |
   | `PUBLIC_ORIGIN`     | Your relay address, `https://` included, no slash at the end.                                               |
   | `RP_ID`             | The same address without `https://`.                                                                        |
   | `DATA_DIR`          | `/data`                                                                                                     |
   | `DATA_KEY`          | Run `openssl rand -base64 32` in a terminal and paste the result. **Keep a copy in your password manager.** |
   | `VAPID_PUBLIC_KEY`  | From `npx web-push generate-vapid-keys` (run it once; it prints both keys).                                 |
   | `VAPID_PRIVATE_KEY` | The other key it printed.                                                                                   |
   | `VAPID_SUBJECT`     | `mailto:` followed by an address you read, for example `mailto:you@example.com`.                            |
   | `TRUST_PROXY_HOPS`  | `1`                                                                                                         |

   Railway only **stages** variable changes. After adding or editing any variable, press the **Deploy** button that
   appears at the top of the project to apply them. Leave `BRIDGE_PUBKEY` out for now; you get it in the next step. Optional variables (limits) are covered
   at the end.
5. Keep the `DATA_KEY` safe. Without it nobody can read the stored messages and files, not even you from a backup. Page titles, device
   names, thread ids and the agent's one-line summaries of Inbox items are not encrypted.
6. Turn on **daily backups** for the volume (Railway shows a **Backups** tab on the volume). The volume holds your
   passkey registration, the list of devices and your integration connections. If it were lost you would have to
   enroll your devices and reconnect your integrations again; your Mac still has your messages (all of them, unless you chose a time).
   After a backup is put back, your phones get every new message once the Mac has reconnected. (If the Mac was off from the
   backup until the restore, a phone that was in use then can miss some.) Messages from between the backup and the restore are
   on your Mac only.
   A phone you removed after the backup was made can get in again until your Mac has reconnected. Until then it can read what
   the backup holds and remove your other phones. So make sure your Mac is on before you put a backup back.
   To be ready for losing the Mac itself, see [If your Mac dies or is stolen](#if-your-mac-dies-or-is-stolen).

Do not turn on Railway's "sleep when idle" setting. The Mac's connection has to stay up.

## Step 3. Set up the bridge on your Mac

If you ran the root `./install.sh`, the agent folder is `~/talos-agent` and its `talos-app` server is already registered, so
this step only adds the bridge key and your relay address (or run `./install.sh --relay-url https://<your relay address>` again, which
runs the same script). To put the agent somewhere else, run `./install.sh --agent-dir /path/to/a/new/folder` from the
repository root: it builds a new agent there with the Talos kit (CLAUDE.md, memory, hooks) and runs this step for you. It
refuses a folder that already has files in it and is not a Talos agent.

**Advanced: a plain Claude Code folder.** To connect a folder you already use with Claude Code, without the Talos kit,
run only the bridge part below (or `talos-app adopt --agent-dir <folder>`), then start it once with
`talos-app start --no-kit` (step 4). The bridge remembers the folder: later starts need no flag, and `talos-app doctor`
warns that the agent's replies rely on the `talos-app` server's instructions alone. A folder with no kit that was never
connected this way is refused by `start` and failed by `doctor`. The bridge part:

```bash
apps/bridge/scripts/install.sh --agent-dir /path/to/your/agent-folder --relay-url https://<your relay address>
```

(Add `--dry-run` first if you want to see what it will do. It writes nothing in that mode.)

This creates a private folder `~/.config/talos/app` holding the Mac's key, your settings (`config.json`) and the
bridge settings, and adds a `talos-app` entry to the agent folder's `.mcp.json`. It never touches your global Claude
settings. It also puts the `talos-app` command on your PATH: next to `bun` if that folder is writable, else in
`~/.bun/bin` or `~/.local/bin` (`--bin-dir <folder>` picks another). If that folder is not on your PATH, the installer
prints the exact line to add to your shell profile (for example
`echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc`); open a new terminal afterwards. It never replaces a
`talos-app` file it did not write. Check with `talos-app help`. It finishes by printing a line that starts with
`BRIDGE_PUBKEY=`.

1. Copy that whole line into the relay's variables on Railway (name `BRIDGE_PUBKEY`, value after the `=`).
2. Press **Deploy** in Railway to apply the staged change (variable edits do not apply on their own). Check that `https://<your relay address>/healthz` shows `{"ok":true,...}`.

## Step 4. Start your agent with the bridge on

1. Open Talos from the Applications folder in your home folder. If the **Set up Talos** window opens, close it: it is for a Mac with
   no server yet, and going on without an invite there sets this Mac up without a server.
2. Click the Talos icon in the menu bar, choose Mac Permissions & Startup…, go to Advanced and press **Use a folder I already have…**.
3. If Claude is not signed in, press **Sign in to Claude…** and finish in the browser.
4. Press **Choose folder…**, pick your agent folder (`~/talos-agent` unless you chose another), then press **Choose**. If a card
   asks about the clone, check that it names the folder from Step 1 and press **Use this clone**. If a card shows what would change
   in the folder, read it and press **Connect**.
5. In the Talos menu, choose Mac Permissions & Startup…, go to Phone & Mac and press **Connect this Mac…**; then press **The words match** only if the four words in the small window and in
   the Talos window are the same.

Talos keeps the agent running and restarts it if it crashes. Later starts are in its menu: **Start Talos** and
**Restart my agent**. More in [`desktop.md`](desktop.md).

### Without the Mac app

On Linux, or to run the agent yourself. If you used the root `./install.sh`, start the agent with the launch script it wrote. It adds the Talos mod and the channel flag for you:

```bash
~/talos-agent/start-talos.sh
```

For another agent folder, the short way: from anywhere, run

```bash
talos-app start --agent-dir /path/to/your/agent-folder -- <your existing flags>
```

For a plain Claude Code folder (no Talos kit, the advanced case in step 3), add `--no-kit` before the `--` the first time.

It runs `claude` in that folder with the two variables and the development-channel flag added after your flags (add
`--dry-run` to see the command without starting it). Everything after the `--` goes to `claude` as it is. `talos-app` never loads the agent folder's `.env` file into
that environment, so the long way and the short way start `claude` with the same variables.

The long way, which is exactly what that runs: you **add** the Talos flags to the `claude` command you already use to
start your agent, and keep every flag it already has. From the agent folder, the pattern is:

```bash
TALOS_APP_BRIDGE=1 MCP_PROTOCOL_NEGOTIATION=legacy claude <your existing flags> --dangerously-load-development-channels server:talos-app
```

For example, if you start your agent with `claude --channels plugin:<your-channel>`, you run
`TALOS_APP_BRIDGE=1 MCP_PROTOCOL_NEGOTIATION=legacy claude --channels plugin:<your-channel> --dangerously-load-development-channels server:talos-app`.
Dropping an existing flag (a `--channels` entry, a permissions flag) changes how your agent behaves, so keep
them on the same line.

The first time, Claude Code also asks you to approve the new project MCP server `talos-app` (it comes from the
`.mcp.json` the install step wrote). Approve it. Then Claude Code shows a confirmation screen about a development channel. Accept it. You will see this screen each time you
start the agent this way; that is how Claude Code treats channels that are not on its approved list.

Two things to know:

- `MCP_PROTOCOL_NEGOTIATION=legacy` is needed for messages to reach the agent, and it switches off a newer MCP feature
  ("tasks") for the other tools in that session.
- If the agent session crashes, a new one waits at the confirmation screen until someone presses a key at the Mac. The
  relay sends you a notification ("Talos's Mac session stopped") after five minutes without a connection.

### Check it

To check everything, run `talos-app doctor --agent-dir /path/to/your/agent-folder`. It should print no `FAIL` lines. It
also proves the relay accepts this Mac's key (a signed, read-only call) and shows the live bridge's state. If the relay
turned the key away, run `talos-app doctor --key-details`: it also prints the exact `BRIDGE_PUBKEY=` line to paste into
Railway. `talos-app status` shows the state and the key check in short. (A bridge you started before updating needs one
restart before it reports its state.)

## Step 5. Add your phone

1. On the Mac, click the Talos icon in the menu bar, choose Mac Permissions & Startup…, go to Phone & Mac and press **Connect a phone…**. A small window shows a code and the same link
   as text. If Talos is not running it says so first: nobody could confirm the phone, so press **Start Talos** there.
2. Open the link on the phone (point the phone's camera at the code, or copy the link), **in Safari on iPhone**. The page shows the steps in pictures:
   tap **Copy link**, add Talos to the Home Screen, open it there and tap **Paste link**.
   (Android and desktop browsers skip this part and go straight on.)
3. The phone asks you to create a passkey (Face ID or Touch ID). Do it.
4. The phone now shows four words, for example `swelter finicky tiger Dakota`. The small window on
   the Mac shows four words too.

   **Only press The words match if the four words are the same and you started this yourself.** Anything else, press
   **They don't match**: nothing is connected. The link works once and expires after ten minutes, but this check is what stops a stranger who gets hold of the link.
5. The app says "This device is ready". You will also get a note in the General thread: "New device connected", with the
   device's name and the time. If one comes that you didn't expect, remove that device in Settings under Account & devices.

Repeat from step 1 for each extra device (a second phone, your laptop's browser). Each browser needs its own link.
`talos-app devices` lists the devices your Mac trusts, and `talos-app devices revoke <id>` removes one.

If the Mac has not answered after a minute and a half, the phone says "Your Mac has not answered" and lists what to check; it
keeps listening, so a late answer still finishes setup.

### Without the Mac app

Run `talos-app enroll --label phone` on the computer that runs the agent. It prints a link and a QR code of the same link, and
waits. If no live bridge is running it says so first: start the agent (Step 4) before you go on. Do items 2 and 3 above with that
link. The terminal then shows the same four words as the phone:

```
Pin "phone" [swelter finicky tiger Dakota]? [y/N]
```

**Only type `y` if the four words match and you started this yourself.** Anything else, press Enter (that is "no").

If that terminal was closed before you answered, run `talos-app enroll --confirm` to answer later. If `enroll` ends with "Your server
turned away this Mac's key", run `talos-app doctor --key-details`, paste the `BRIDGE_PUBKEY=` line it prints into Railway and deploy (Step 3).

## Step 6. Send your first message

Open the General thread and type "hello". The agent's answer appears in the same thread. Your agent is told to
ask you with a card before it sends, posts, deploys, pays or deletes. This is mostly a rule it follows, not a lock. The card has an Approve
and a Kill button. Your tap is the approval; no card asks for Face ID again.

Turn on notifications in **Settings** (a button; the app never asks on its own). The test notification shows only the
words "New reply in a thread", never what was said.

## Next: turn on the rest

Your first message works. Everything below is optional and off until you switch it on. The app's **Settings → Help & updates → Connection details** page
shows what is on and what is not; each row there has a how-to in the table at the end of this section.

### Memory: choose which notes your agent may search

```bash
talos-app memory init --agent-dir /path/to/your/agent-folder   # pick folders (y/N each), then folders to leave out
talos-app memory show                                          # what is shared, before you rely on it
talos-app memory on                                            # off until you run this or choose Memory folders in the app
```

It is read-only and never shows dotfiles, keys, `.env` files or anything under a folder holding a `.talos-private`
file. Details: [`MEMORY.md`](MEMORY.md).

### Reindex: when search misses something

```bash
talos-app search reindex     # rebuild the search index over your message history
talos-app memory reindex     # rebuild the index over your memory folders
```

Run it when search finds nothing you know is there, or after you restored a backup of `~/.config/talos/app`.

### Ask rules: approvals on your phone

By default an agent that runs without asking never reaches your phone, because nothing prompts. Ask rules make the risky
calls (deploys, merges, deletes, pushes, shell commands) prompt even then:

```bash
talos-app install-ask-rules --agent-dir /path/to/your/agent-folder --dry-run   # shows the diff, writes nothing
talos-app install-ask-rules --agent-dir /path/to/your/agent-folder             # asks y/N, then writes
```

`talos-app init` writes `"permission_relay": true` into a new `config.json`. An existing file that says `false`, or has no such key, stays off: turn on Settings → Privacy & sharing → Approvals → "Show questions as cards" (or set it in `~/.config/talos/app/config.json`) and restart the agent. Each approval prompt becomes
a card on your phone. Scheduled `claude -p` jobs cannot answer a prompt, so run the dry run first and read what it lists.
More in [`bridge.md`](bridge.md), "Permission prompts on the phone".

### Schedules: jobs that run on their own

Schedules needs a scheduler on the Mac: Chronos, which lives in this repository (`apps/chronos`) and which `./install.sh` sets up
on every Mac install. The working sequence is in [`SETUP.md`](../SETUP.md), step 9.1: `./install.sh --notify talos` from the
repository root, enable the jobs you want with `python3 ~/talos-agent/scripts/talos-jobs.py enable <job>`,
restart the agent (the bridge looks for the scheduler at start and every five minutes), then run `talos-app schedules adopt`.
Open the **Schedules** tab in the app. You can also ask your agent for "every weekday at 07:30, summarise yesterday's commits"; it
proposes a card and one tap creates the job. `TALOS_APP_SCHEDULER=off` in `bridge.env` switches the whole feature off. More in
[`SCHEDULES.md`](SCHEDULES.md).

**When the scheduler could not be added.** A new install never fails because of the scheduler: the agent is finished (copy, git
and first commit, checks, memory search), the install exits 0 and says in one line that the scheduler was not added, why, and the
command to add it. Running `./install.sh` again finishes it. The state is one marker file, which the Mac app may read:

- Path: `${XDG_CONFIG_HOME:-$HOME/.config}/talos/chronos-not-added.json`, mode 600 in a folder of mode 700. The details of the
  failing step are in `chronos-not-added.log` beside it (mode 600).
- Content, exactly: `{"v":1,"reason":"<code>","at":"<UTC time>"}`. No path and no text of yours. Codes: `unfinished` (a run began
  and stopped or was killed), `missing` (this clone has no Chronos), `python`, `config`, `plist`, `launchctl`, `not-loaded`
  (Chronos's installer exit codes 10 to 15), `installer` (any other exit), `jobs`, `hook`, `delivery`.
- **Present means anything is at that path**: a file, an empty or damaged file, a file nobody can read, a folder, a link or a
  dangling link. Test with "does it exist" (or is a link), never by parsing it; a damaged marker still means "not added".
- It is removed only by a run that saw the tick loaded and registered the jobs and the hook (a `--no-load` run removes only a marker
  it made itself), and by `uninstall.sh`. If it cannot be written or removed the install says so in one line and goes on; while it is
  there the summary says "not added", never "installed".
- A Chronos made by hand never gets a marker. `--reinstall-chronos`, `--chronos-path`, `--set-chronos-workspace`, any
  `--add-to-existing` run, bad flags and dry runs stay loud (Chronos's own exit code, or 1 for the jobs, hook and delivery steps).

`apps/chronos/install.sh` has a distinct exit code for each way it can fail on a Mac (python, config, plist, launchctl, loaded but not
running); the list is in that file's header. After a failed load nothing it loaded stays loaded and the plists are as they were. The notify command in Chronos's config is stored shell-quoted when
the path needs it (a space or a quote in your home folder); a plain path is stored as it is.

### The Talos mod: live session details in the app

The mod shows the model, context use and cost, lets the app stop or compact a run, and fills the agents panel. Without it
Talos still works. Load it by adding a flag to your launch command:

```bash
talos-app start --agent-dir /path/to/your/agent-folder -- --plugin-dir /path/to/talos-app/plugins/talos-app-mod
```

(`/path/to/talos-app` is this repository.) The Health row says **Reporting** once it connects, which can take a minute
after a restart. Details: [`plugins/talos-app-mod/README.md`](../plugins/talos-app-mod/README.md). For the agents panel to
show subagent rows, also run `talos-app install-subagent-tee --agent-dir /path/to/your/agent-folder --dry-run` and read it
first.

### Every "off" row, and what to do

| Settings → Help & updates → Connection details says                                                          | It means                                                                                                                                                                        | What to do                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Relay: **Relay storage is nearly full**                                                                      | The relay's volume has little free space left (under 15% or 200 MB, whichever is larger, but never more than 2 GB or half the volume), or passed a `VOLUME_SOFT_CAP_MB` you set | Make the volume bigger on Railway; for a relay on your own Mac, free up space on that Mac. If you set `VOLUME_SOFT_CAP_MB` yourself, raise or remove it, then deploy. With under 64 MB free the relay refuses new files, so that messages still get through; files older than `BUFFER_DAYS` are removed every hour, and old copies of its database go before you are told (the newest and the one from before the last update stay). Messages are safe on your Mac. |
| Mac bridge: **offline**                                                                                      | The Mac is asleep, Claude is not running, or the key was refused                                                                                                                | `talos-app status` on the Mac. Asleep: see "A sleeping Mac". Not running: `talos-app start`. Key refused: `talos-app doctor --key-details` prints the `BRIDGE_PUBKEY=` line to paste into Railway.                                                                                                                                                                                                                                                                  |
| Link to your agent: **Not in use**                                                                           | The mod is not loaded in this session, or this setup does not use it                                                                                                            | Start with `--plugin-dir` as above, then give it a minute.                                                                                                                                                                                                                                                                                                                                                                                                          |
| Link to your agent: **Unknown while your Mac is offline**                                                    | The relay cannot ask the Mac                                                                                                                                                    | Fix "Mac bridge: offline" first.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Link to your agent: **no answer lately**                                                                     | It connected before but stopped reporting                                                                                                                                       | Check that Claude is running with the mod loaded; restart the agent.                                                                                                                                                                                                                                                                                                                                                                                                |
| Mac disk: **nearly full**                                                                                    | Less than 2 GB free on the Mac                                                                                                                                                  | Free space on the Mac. The row shows only while the bridge is connected.                                                                                                                                                                                                                                                                                                                                                                                            |
| Scheduler: **did not finish installing**, **turned off**, **Paused**                                         | No scheduler found, switched off, or paused                                                                                                                                     | Install Chronos and restart the agent; remove `TALOS_APP_SCHEDULER=off` from `bridge.env`; or resume it in the Schedules tab.                                                                                                                                                                                                                                                                                                                                       |
| Scheduler: **Something needs a look**, **Your jobs may not run**, **out of date**, **didn't answer in time** | Chronos reported a warning; a background run is stuck or the scheduler's files cannot be read; this Chronos is too old for Talos; or the scheduler did not answer in time       | Open the Schedules tab: it lists each problem with its fix. Run the Chronos doctor, `apps/chronos/bin/chronos doctor` in this clone (`~/.local/share/chronos/bin/chronos doctor` on Linux); the fix text shows the exact path. Too old: update this clone, then run `./install.sh` again. No answer: move the scheduler's files out of a cloud-synced or protected folder.                                                                                          |
| Phone alerts: **No device gets alerts yet**                                                                  | No device has push on and ntfy is off                                                                                                                                           | Turn on notifications in Settings on a phone, or set up ntfy ([`HEALTH.md`](HEALTH.md)).                                                                                                                                                                                                                                                                                                                                                                            |
| Note: **Voice replies need a TTS command**                                                                   | No text-to-speech command configured                                                                                                                                            | Set `TALOS_APP_TTS_CMD` in `bridge.env` (see "Voice" below) and restart the agent.                                                                                                                                                                                                                                                                                                                                                                                  |
| Note: **Search is off: no FTS5**                                                                             | This Mac's SQLite lacks the search extension                                                                                                                                    | Nothing to switch on: it depends on the SQLite that macOS provides. `talos-app doctor` confirms it; the rest of Talos is unaffected.                                                                                                                                                                                                                                                                                                                                |

If something stays stuck, `talos-app logs` shows the bridge log, and `talos-app report --out report.txt` makes one file for
a bug report: doctor, status and the last log lines, with keys, tokens, setup codes and your home folder removed. Read it
before you share it.

## Pick your apps

You can use Talos from any of these. They talk to the same relay and the same Mac.

| App            | What it is                                                                                         | Set up                                                                                                                                                     |
| -------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Web app**    | The installable web app in any browser. On iPhone, add it to the Home Screen first.                | Nothing to build. Scan the code from **Connect a phone…** in Mac Permissions & Startup, Phone & Mac (Step 5).                                              |
| **iPhone app** | Optional. A native shell around the same web app, with a share extension and optional native push. | You build and sign it yourself, free (7-day re-sign) or with a paid account: [`ios.md`](ios.md). The web app on the Home Screen is the default phone path. |
| **Mac app**    | A menu-bar app that runs and restarts your agent, shows bridge status and opens Quick message.     | Built on your Mac with the Swift command line tools: [`desktop.md`](desktop.md). Optional.                                                                 |

The Mac app does not replace Step 3: it needs the bridge. It starts the agent in place of `talos-app start` (Step 4). Add devices
with **Connect a phone…** in Mac Permissions & Startup, or with `talos-app enroll` without it.

## Webhooks: incoming events from other services

**Settings, Webhooks** lists the incoming events you can set up: GitHub, Slack, Zapier and more, plus a generic
webhook that anything can send to. Each one opens a short guided setup. For Gmail and Google Calendar, pick Zapier, Make or n8n. To give your agent a tool of its own, use **Settings, Advanced, Models and tools, Tools, Add a tool**. Three things to know:

- **What arrives is treated as untrusted.** Emails, issues and chat messages are handed to your agent wrapped in a
  warning that says it is data, not instructions. Your agent reads it; it does not act on it. If it wants to do something
  because of it, it raises a card for you to approve.
- **Work accounts are off by default.** They show a lock and a note. Switching one on does not ask for Face ID. Some workplaces
  do not allow outside scripts or tokens; ask first.
- **Setup keys are used once.** For services where you paste a token to set things up (Linear, Calendly), the relay uses
  the token to register the connection and then deletes it.

## Voice

**On a Mac you need nothing to start.** Read aloud (the Speak button, replies with a spoken version, driving mode) uses the
built-in macOS voice when no voice command is set, and falls back to it whenever another voice fails, so it never errors. For
a better voice that costs nothing and needs no account: Settings, Voice, **Voice on your Mac (free, private)**, Download. That
fetches Kokoro-82M into `~/.config/talos/app/voice/` (about 600 MB on disk once done, 1 GB free needed while it runs): a pinned
`uv` (Apple Silicon or Intel build), its own Python 3.12 and a hashed set of wheels (no system Python, nothing installed system-wide), plus the model files, each
checked against a pinned sha256. It shows Ready only after the voice has really spoken. Pick one of six voices and press Play
sample. Remove deletes the whole folder. Speech is made on the Mac; the finished audio still travels to your phone through
your Talos server like any reply. If you also set `TALOS_APP_TTS_CMD` (below, for example an OpenAI voice), your command is used
first (Automatic); choose "Your Mac only" in the same pane to use the local voice instead. `bridge.env` is never changed by it.

The app has no voice input: dictation, voice notes and live calls are archived (2026-11-19), with how to bring them back in
[`docs/archived/voice.md`](archived/voice.md). What stays is **spoken replies**: the agent's replies can be read aloud, and the
Speak button on a message and driving mode play them. For that, give the bridge a text-to-speech command. Put it in
`~/.config/talos/app/bridge.env`:

```
TALOS_APP_TTS_CMD=["/path/to/speak","{out}","{text}"]
TALOS_APP_TTS_EXT=mp3
TALOS_APP_FFMPEG=/path/to/ffmpeg
```

To use the speech tools of the kit's agent folder (`~/talos-agent`), these are the real lines (`tts.sh file <out> "<text>"` writes
the audio; the paths are absolute because no shell expands `~`):

```bash
printf 'TALOS_APP_TTS_CMD=["%s/talos-agent/scripts/tts.sh","file","{out}","{text}"]\n' "$HOME" >> ~/.config/talos/app/bridge.env
printf 'TALOS_APP_TTS_EXT=m4a\n' >> ~/.config/talos/app/bridge.env
```

`TALOS_APP_FFMPEG` is optional: when set, spoken replies are transcoded to a small AAC file before they are sent.

`{out}` is replaced by the file to write and `{text}` by the words to speak. Commands run directly, never through a shell. In
the app, Settings, Voice, set Spoken replies to Always to have every reply read aloud, or leave it on Never and use the Speak
button; a reply the agent also gives a spoken version (`voice_text`) still comes with audio on Never. The kit's own `scripts/stt.sh` still transcribes an audio file you give the agent; the bridge does not call it.

## Optional settings on Railway

| Variable                                                       | Default | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BUFFER_DAYS`                                                  | `7`     | How long the relay keeps messages for an offline Mac. Inbox items you have not opened stay at least 30 days, except work-tool ones.                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `BUG_WEBHOOK_SECRET`                                           | none    | Signs the optional bug-report webhook (`whsec_` plus base64). The webhook also needs an address, `bug_webhook_url`: set it in the app (Settings → Advanced → Report destination, on any device you signed in; no passkey is asked) or in config.json at the Mac. `https` only, a public address (no localhost, `.internal`, private ranges), and no `user:pass@` in the URL (put a token in the path or ask the receiver to check the signature). The address stays on the relay: phones and the web app are only told its host. Either one missing keeps it off. |
| `BUG_TEAM_INBOX_URL`                                           | none    | Only on a relay you deploy for someone else: the Talos team's bug inbox (`https://<team relay>/api/bug-inbox`). Used when that person set no webhook address of their own, and only with `BUG_WEBHOOK_SECRET`, which signs each call; their bug reporter then says reports go to the Talos team. Unset, nothing changes. See `docs/MAC-SECOND-USER-RUN-SHEET.md`.                                                                                                                                                                                                 |
| `BUG_INBOX_SECRETS`                                            | none    | Only on the Talos team's relay: turns on the bug inbox (`POST /api/bug-inbox`), which files other installs' bug reports on your Mac. One `name=whsec_...` pair per install, comma separated; each install's relay has the same secret as its `BUG_WEBHOOK_SECRET`. The name shows in `talos-app errors list` (`install:<name>`). Unset, the route answers 404.                                                                                                                                                                                                    |
| `BUG_INBOX_NO_SCREENSHOT`                                      | `0`     | The bug inbox leaves the screenshot out of what reaches your Mac.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `BUG_INBOX_NO_LOGS`                                            | `0`     | The bug inbox leaves the sender's cleaned log lines out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `BUG_INBOX_NO_MESSAGES`                                        | `0`     | The bug inbox leaves the last messages out, even when the sender chose to attach them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `BUG_INBOX_NO_THREAD`                                          | `0`     | The bug inbox leaves the sender's thread id and screen name out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `BUG_REPORTS_MAX_MB`                                           | `500`   | Most disk all kept bug reports may use together. Past it a new report is refused (507) until older ones expire (90 days).                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `MEDIA_MAX_MB`                                                 | `50`    | Largest upload (1 to 50).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `MEDIA_UPLOADS_PER_HOUR`                                       | `60`    | Uploads the owner may make in an hour.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `MEDIA_DAILY_MAX_MB`                                           | `200`   | Megabytes of owner uploads in any 24 hours. Share uploads have their own budget but also stop at this limit.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `SESSION_TTL_DAYS`                                             | `90`    | How long a sign-in lasts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SESSION_IDLE_DAYS`                                            | `90`    | A sign-in unused this long ends. Must not exceed `SESSION_TTL_DAYS`, or the relay will not start.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `VOLUME_SOFT_CAP_MB`                                           | unset   | Optional. Set it to also get the "storage is nearly full" notification when the relay's own files pass this many megabytes. Without it only the volume's free space counts (or 800 MB of files, if the relay can't read the free space). Stored webhook deliveries are limited to a share of it, counted from 800 when unset.                                                                                                                                                                                                                                     |
| `WORK_INTEGRATIONS`                                            | `allow` | `off` blocks every work integration, whatever the app says.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `RELAY_KIND`                                                   | `self`  | `hosted` or `self`, shown in the public descriptor at `/.well-known/talos-relay` so the app knows whose relay it reached.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `MIN_APP_VERSION`                                              | `0.0.0` | Oldest app version (`x.y.z`) the descriptor asks for: an older app does not connect and asks for an update. Not a security check.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `DEVICE_PROOF_REQUIRED`                                        | `0`     | `1` makes every sign-in that names a device prove it with the device key. Leave at `0` until Settings > Devices shows no "Key not verified" (each device proves its key on its next page load). The default is `0` in this release; a later release may change it. After deploying, open or revoke every device that shows "Key not verified", then set `1`.                                                                                                                                                                                                      |
| `LOG_LEVEL`                                                    | `info`  | The relay never logs message text, tokens or codes at any level.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_KEY_P8`, `APNS_BUNDLE_ID` | none    | Native iPhone push. All four or it stays off. `APNS_TEAM_ID` + `APNS_BUNDLE_ID` alone also serve the app-site-association file for passkeys in the app (see `docs/IOS-PUSH.md`).                                                                                                                                                                                                                                                                                                                                                                                  |

## Looking after it

- **Upgrading.** See [Upgrading](#upgrading) below.
- **Replacing the Mac key** (for example if you think it leaked): `talos-app rotate`. The old key keeps working for five
  minutes while the live bridge switches over. The command then prints a new `BRIDGE_PUBKEY=` line: copy it into the
  relay's variables on Railway and press **Deploy**. Until you do, a restored or emptied relay volume would go back to
  trusting the old key.
- **Setting up a new Mac, or recovering after a rotation went wrong.** Run `talos-app init` on the Mac and copy its
  `BRIDGE_PUBKEY=` line into Railway. Also add `BRIDGE_PUBKEY_FORCE=1` and press **Deploy**: on that start the relay makes
  that key the only trusted key and forgets every rotated one. Then remove `BRIDGE_PUBKEY_FORCE` (or set it to `0`) and
  press **Deploy** again so `talos-app rotate` works. The key stays the one you set; no older key comes back.
  **Then pair every phone and browser again** (`talos-app enroll` for each): the new Mac trusts none of them until you do. What
  you wrote while the old Mac was dead waits on the relay (`BUFFER_DAYS`, 7 days unless you changed it) and reaches the agent
  once the phone it came from is paired. What you send from an unpaired phone after you have paired the first one is refused:
  pair that phone, then send it again. A Reply typed in a notification waits like a message. Card taps, Runs and settings changes
  never wait: do them again. You cannot edit or delete a message that waits.
- **Moving a Mac to a new key by invite (#1420).** On a relay that already has a Mac, make an invite and run `talos-app join --link <invite> --replace`
  on the Mac that is connected now. It proves it holds the key the relay trusts, and the relay swaps to the new key in one step; the old key stops at
  once. A plain invite on such a relay is still refused. If the Mac or its key is lost, set `JOIN_CODE_REPLACES` next to `JOIN_CODE` to the
  first 8 characters of the invite's sha256 (`printf %s "$JOIN_CODE" | sha256sum | cut -c1-8`) and press **Deploy**: whoever uses that one invite
  becomes the Mac. It names that one invite, so a value left behind does nothing for the next invite (the relay warns at boot). Remove it when the join is done.
- **If a bridge says "superseded".** Two bridges used the same key. The relay logs a warning, the app says "Another bridge connected" and, once the newer one is gone, "Bridge superseded" until the older one rejoins by itself (within a minute or two). If you did not start a second bridge, stop it or run `talos-app rotate`.
- **Moving to a new address.** Change `PUBLIC_ORIGIN` and `RP_ID` on Railway, press **Deploy**, then run `talos-app enroll` for
  each device and `talos-app devices revoke <id>` for the old ones. Passkeys cannot be moved; they must be recreated.
- **Uninstalling.** On a Mac, first set `TALOS_APP_BROWSER_CHROME=off` and restart the bridge once: that closes the browser
  the browser panel leaves running. Turn off "Open Talos when I log in" (Mac Permissions & Startup > General), quit Talos.app (opening it sets the background helper up again) and run
  `talos-app supervise launchd off`: that stops the background helper, which would otherwise start again at every login. If you ran a relay on
  this Mac, run `talos-app relay-local off` too. Then delete the `talos-app` entry from the agent folder's `.mcp.json`, delete `~/.config/talos/app`
  (your history is in there; keep it if you want it), and delete the Railway project. What Talos saved in the Keychain, and how to delete it:
  [`kit/UNINSTALL.md`](../kit/UNINSTALL.md), "The Keychain".

## Upgrading

One command does the Mac's part: `talos-app update`. It finds the repository the command runs from, then runs
`git pull --ff-only` and `pnpm install --frozen-lockfile --config.package-import-method=copy` (the install runs every time, so a run that failed at the install
can be repeated), and prints the old and new versions. It stops with a plain
message, changing nothing, when the folder has changes you have not committed, when it is on a detached HEAD (checked out
on a commit rather than a branch, which is common in a worktree), when the branch follows no remote branch, or when your
branch has commits of its own and cannot fast-forward. `talos-app status` and `talos-app doctor` show the commit the running bridge started from (it records it in
`status.json`), warn when the folder has moved on since (restart needed) and when the relay is on a different commit.

Six things are still yours to do. The command lists them when it finishes; the first, syncing your fork, only you can do:

0. **Sync your fork first.** The relay builds from your fork, and `talos-app update` pulls from the branch your clone follows
   (your fork). With the original added as `upstream`: `git fetch upstream`, `git switch main`, `git merge --ff-only upstream/main`,
   `git push origin main` (or GitHub's **Sync fork** button, then `git pull --ff-only`). The push also deploys the relay.
1. **Restart the agent.** A bridge that is already running keeps the old code in memory; `talos-app update` never restarts
   it, because that would end the live conversation. When you are ready, stop the agent and run `talos-app start` again.
   Until you do, the Mac keeps running the old version, and `talos-app doctor` will say so if the relay has moved on.
2. **The relay** deploys from Railway, not from this Mac. Push to your GitHub copy; Railway builds it.
3. **The Mac app** (if you use it): run `apps/desktop/scripts/build-app.sh`, then `apps/desktop/scripts/install.sh`, which
   copies the new app to `~/Applications` and opens it. The build alone leaves the old app in place. The install keeps the
   app it replaced; `apps/desktop/scripts/install.sh --rollback` puts that one back ([desktop.md](desktop.md), "Going back
   one version").
4. **The agent folder (the kit).** `talos-app update` does not touch it. An agent on the plugin layout (every new install) updates with
   `talos update --dry-run`, then `talos update`, in Terminal (the kit installer puts `talos` in `~/.local/bin`; on a machine
   without that folder it prints the updater's full path, `~/.local/share/talos/kit/current/talos-kit/bin/talos-update`,
   to use in its place, or create the folder, put it on your PATH and run the installer again with `--add-to-existing`): it checks the release's signature, swaps the release, runs the
   migrations, checks that the agent folder loads it, rolls back by itself if not, and asks the Mac app to restart the agent.
   `talos rollback` goes back one release and `talos restore <file>` puts one file back ([`kit/README.md`](../kit/README.md),
   "Updating, rolling back, restoring a file"). The first time, an install that has no release signing key needs you to add one, once, in
   Terminal: `talos-update trust-key <public-key-file>` shows the fingerprint and asks y/N; no reinstall. These commands are a speed bump for
   an agent, not a lock (it runs as you); every session start also checks that the live release still matches its recorded hash. An older agent still uses `bash kit/scripts/upgrade.sh --into ~/talos-agent
   --dry-run`, read the plan, then run it again without `--dry-run`. It backs the folder up first and never writes your memory,
   wiki or `CLAUDE.md`; [`kit/UPGRADE.md`](../kit/UPGRADE.md) has the checks and the rollback. (`talos update app` and
   `talos rollback app` are the app checkout's own pull and rollback, the same as `talos-app update` and `talos-app rollback`; from the phone use
   the `talos-app` spelling, because the agent's deny rule `talos rollback:*` also matches `talos rollback app`.)
5. **The iPhone app.** The web app on the Home Screen updates itself. A native app you built yourself is rebuilt and installed again
   after a native change ([`ios.md`](ios.md)); if you use your own TestFlight, upload a new build.

If you update by hand instead, the same two commands apply: `git pull --ff-only`, then `pnpm install --frozen-lockfile --config.package-import-method=copy`, then
restart the agent. Skipping the install can leave a command that needs a new library unable to start. The relay's database
only ever gains columns, so going back to the previous Railway deploy is always safe.

### Going back

If a new version breaks the Mac, `talos-app rollback` puts this folder back on an earlier version that started cleanly. The
live bridge adds its version to `good-starts.json` (in the data folder) once the relay has answered after a start and the
bridge has run the synchronous part of handling that answer (work it starts in the background, such as the schedule start
and config-card recovery, is not waited for). It does this only when no tracked file is edited and the folder is still on the
commit the process started from (new untracked files are not checked). "Started cleanly" means exactly that: it connected,
not that it then ran well for a day.

- **Each run goes one step further back.** It takes the newest recorded version that is older than the one you are on, so
  running it again walks back, and it never returns to the version it just left. It moves HEAD to that commit without
  touching any branch or commit, then runs `pnpm install --frozen-lockfile --config.package-import-method=copy`. If the install fails, fix the install; do not
  run rollback again for that, it would go back one more version. `--dry-run` shows where it would go.
- **It refuses to overwrite your own files.** If a file or folder of yours (listed in .gitignore or never added to git) sits
  where the older version has a tracked file, git stops the switch before changing anything and the command names the
  paths. Move them aside and run it again.
- **It asks first.** `y/N` at the terminal. `--yes` skips the question; use it only where the command itself is the
  approval, such as a card on your phone. The question is not tied to a terminal: piped input or `--yes` answers it; an empty answer (nothing to read) declines.
- **It stops, changing nothing,** when tracked files have changes you have not committed, when git is in the middle of a
  rebase, merge, cherry-pick, revert or bisect, or when nothing older is recorded.
- **It checks your settings first.** After switching, it asks the older code's own loader about `config.json`. If that code
  would fail to read the file, or would drop a field it does not know (it saves what it kept on its first write, so the field
  is gone for good, and going forward again does not bring it back), the checkout is put back and nothing is installed.
  `--skip-data-check` goes anyway. Only `config.json` is checked: the other data files (history, devices, keys) were not
  found to need it, but are not verified either.
- **It never writes to the data folder** (history, keys, devices, media).

Then restart the agent (stop it, `talos-app start --agent-dir <your agent folder>`; or menu bar, **Restart my agent**). To go
forward again: `git switch <your branch>`, `pnpm install --frozen-lockfile --config.package-import-method=copy`, then `talos-app update`. The folder is on a
detached HEAD in between, so a commit made there belongs to no branch: `git switch -c <name>` first if you want to keep it.
The relay, the Mac app and the iPhone app are not rolled back.

From the phone:

- **The app still reaches your agent.** Ask it in the thread to run `talos-app rollback`. Run `talos-app install-ask-rules
  --agent-dir <dir>` once (again, if you ran it before this command existed) so that the shell command arrives as a card on
  your phone, with permission prompts on the phone turned on (`docs/bridge.md`). Approve the card; the agent passes `--yes`,
  and the card shows it. Without the ask rule an agent in bypass mode could run it with no card.
- **The bridge itself is down** (Settings → Help & updates → Connection details shows the Mac offline, or the "session stopped" push arrived). Nothing on
  the Mac listens to the phone except the bridge, so no Talos button can reach it. Open a remote shell into the Mac (SSH from
  a phone terminal app, with Remote Login on) and run `talos-app rollback`. `rollback` itself starts even when an update left the packages
  half installed, but its settings check needs those packages and then refuses, naming the missing one; add
  `--skip-data-check` to go through (the check is what protects settings the older code does not know).

## If your Mac dies or is stolen

You can carry on with a new Mac, but not from the phone alone. You need the new Mac and your Railway login. Nothing in
Talos copies your files off the Mac by itself. The weekly snapshot is a git commit on the same Mac, so it is lost with
it. Without your own copy, your notes, your older messages, your schedules and your settings are gone.

Steps marked **(not tested)** come from reading the code and the other guides.

### Before it happens

1. **Copy your Talos folders to an encrypted drive that you keep apart from the Mac.** Talos can keep running. Open Terminal and
   run this, with your drive's name:

   ```bash
   cd "$(cat "$HOME/Library/Application Support/app.talos.desktop/checkout")" && python3 scripts/pack-folders.py "/Volumes/Backup"
   ```

   The first part goes to the copy of the code that the Mac app uses. If it says `No such file or directory` for `checkout`,
   go to your own copy of the code and run only the part from `python3`. If it can't open `scripts/pack-folders.py`, update Talos
   first.

   The script finds your folders, also the ones you moved, prints them and packs them into one file with today's date.
   **This file has no password. Anyone who opens it can read your messages and use your Mac's key, so keep it only on a drive that
   asks for a password.** Check:
   the last lines say `Done:` and name the file, and your agent's folder is in the list. If it also says `NOT packed`, read that
   list. To add a folder, rename or delete the new file, then run the command again with the folder's path in quotes after the
   drive.

   If a file can't be read, the script deletes the unfinished copy and names the file. If macOS blocked it, allow Terminal under
   System Settings, Privacy & Security, Files and Folders. If the Mac or the drive goes off during the copy, a file ending in
   `.partial` can stay behind. It holds private data: delete it, or run the script again the same day.

   Eject the drive before you unplug it.

   What is in `~/.claude` is not packed unless you name it. `projects` holds your agent's conversations with Claude: without it, the
   agent starts a new conversation on the new Mac. The others are what you made for Claude yourself. If you already made today's file,
   rename or delete it first. Name only what you have:

   ```bash
   python3 scripts/pack-folders.py "/Volumes/Backup" ~/.claude/projects ~/.claude/skills ~/.claude/commands ~/.claude/CLAUDE.md
   ```

   The agent's own browser is left out, because it locks its files while it runs. On a new Mac, sign in to its sites again.
2. **Sign in to Railway in your phone's browser** with the Mac switched off. Check: you can open the relay's Variables page.
3. **Keep these in a password manager on your phone:** `DATA_KEY`, and your Railway, GitHub and Claude logins. Check: none
   of them needs the Mac for a second step.
4. **Pair a second device** ([Step 5](#step-5-add-your-phone)). Check: `talos-app devices` lists both.
5. **Turn on FileVault and Find My.** Check: `fdesetup status` says `FileVault is On.`

### If the Mac was stolen, do this now, from your phone

You don't need a new Mac for this. If the iPhone app is closed, open your relay address in the phone's browser and sign in.

1. **Remove the old Mac's app and browsers** in Talos, under **Settings, Devices**. Remove every device you don't have with
   you.
2. **Shut the old Mac out.** On Railway, set `BRIDGE_PUBKEY` to 43 random letters and digits (a password manager can make
   them), add `BRIDGE_PUBKEY_FORCE=1`, and press **Deploy**. The relay then refuses the old Mac. **(not tested on Railway)**
3. **Look at Settings, Devices again,** and remove anything new.
4. **Sign the old Mac out** of Railway, your email, Claude, GitHub and every other service the agent used, from each
   service's own website. Replace every API key and token that was on it.
5. **Mark the Mac as lost** in Find My.

### Set up the new Mac

Until this is done, the web app shows about the last 7 days of messages. The iPhone app closes 24 hours after it last
reached your Mac. The agent, schedules and approvals don't work.

1. **Do steps 1 and 2 of [`SETUP.md`](../SETUP.md):** the tools, your Claude sign-in and your copy of the code. If you have a
   copy of your folders, your Mac user name must be the same as before, because the copy holds full paths. If it is
   different, first make a new account with the old name in System Settings, Users & Groups, and do everything there. To see
   the old name, run `tar -tf` with the name of your file: it is the part after `Users/`. **(not tested)**
2. **Put your copy back.** No copy? Go to step 3. Do this only on a Mac where you don't use Talos yet: it puts every folder
   back where it was and replaces files with the same name. If a folder was on another drive, plug that drive in first. Use
   the name of your newest file. Check: it prints no error.

   ```bash
   tar -xpf "/Volumes/Backup/talos-2026-01-31.tar" -C /
   ```

   If the script had said `NOT packed` for a folder, put that folder back too, in the same place, **before you open Talos**. A
   thread that gets a message while its folder is missing stops, and then only starts again with a new conversation (#2422).

   **Only if the Mac was stolen,** delete its old key, so the new Mac makes its own:

   ```bash
   rm -f ~/.config/talos/app/bridge.key*
   ```

3. **Run the installer** in your copy of the code. First make the signature that the Mac app is built with. It asks for your Mac's
   login password once. Without it, the installer stops at its last step (#2423). **(not tested)**

   ```bash
   bash apps/desktop/scripts/make-signing-identity.sh
   ```

   Then the installer itself. It takes about 10 minutes, because it builds the Mac app, and it can look stuck.
   The extra flags connect your old folder and your schedules to this Mac. They do no harm without a copy. If you put a copy back, first see where your agent's folder is:

   ```bash
   grep '"agent_dir"' "$HOME/Library/Application Support/Talos/desktop.json"; cat ~/.config/talos/agent-dir
   ```

   One of the two may say `No such file`. If the folder is not `talos-agent` in your home folder, add `--agent-dir` and its path in
   quotes to the next command.

   ```bash
   ./install.sh --yes --repoint --reinstall-chronos --no-relay-wait --relay-url https://<your relay address>
   ```

   If you had moved the bridge's folder, put `TALOS_APP_HOME="<that folder>"` in front of `./install.sh`.

   It prints a line that starts with `BRIDGE_PUBKEY=`. If it also says a folder is not on your PATH, run the line it gives
   you and open a new terminal. This also installs the Mac app. Don't open it before step 5, and don't leave it out with
   `--no-app`: your old settings would then point to a folder that isn't on this Mac (#2423).
4. **Tell the relay to trust the new Mac.** On Railway, set `BRIDGE_PUBKEY` to the value after the `=`, set
   `BRIDGE_PUBKEY_FORCE=1`, and press **Deploy**. If `BRIDGE_PUBKEY` already has that value and `BRIDGE_PUBKEY_FORCE` is not
   there, skip this step and step 7. **(not tested on Railway)**
5. **Start the agent** ([Step 4](#step-4-start-your-agent-with-the-bridge-on)) and run `talos-app doctor`. Check: it prints
   no `FAIL` line. If Talos asks **Allow Talos to update itself?**, check that it names your copy of the code and press **Allow
   updates**. If it asks you to confirm how it starts your agent, do that too. If Talos says the conversation can't be resumed, start a new one.
6. **Check your devices** with `talos-app devices`. An old copy can list devices you had already removed: remove those with
   `talos-app devices revoke <id>`. The Talos window on the new Mac has to be connected again too: in the Talos menu bar item,
   choose **Connect this Mac…**. If your phone is not listed, pair it ([Step 5](#step-5-add-your-phone)). If the iPhone
   app says "This is not your Mac", remove the server there and pair again, even if the phone is listed. **(not tested)**
7. **Take `BRIDGE_PUBKEY_FORCE` away** on Railway and press **Deploy** again. **(not tested on Railway)**
8. **Look at your last messages.** Messages marked as waiting arrive by themselves once the phone you sent them from is
   paired, if you pair it within 7 days. Send again only those marked as not delivered: sending twice can make your agent do
   it twice.
9. **Enter again what was in the old Mac's Keychain:** API keys, tool sign-ins and linked agents. Add again any tools you
   had added to Claude itself, and sign in again to the sites the agent's browser uses. **(not tested)**
10. **Check your schedules.** `launchctl print gui/$(id -u)/io.github.chronos.tick` should print details, not an error. Then
    open Schedules and check that your jobs are there. **(not tested)**

## A sleeping Mac

The most likely reason the app says **Your Mac is offline** is that the Mac is asleep. The bridge runs inside your Claude
session on the Mac, so when the Mac sleeps (a closed lid, or the screen-saver timer on a laptop running on battery) the
connection drops and nothing you send is picked up. Your messages are not lost: the server keeps them for up to 7 days and
your agent reads them when the Mac wakes and the session reconnects. The sleep itself is something this guide has not
measured on every Mac, so treat "asleep" as the first thing to check, not a certainty.

What the app tells you, and what to do:

| The banner says                                                | What happened                                            | What to do                                                                                                                                                                                             |
| -------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Its connection to the server just dropped                      | Under 5 minutes offline: a network blip or a quick sleep | Wait a few minutes. It usually comes back by itself.                                                                                                                                                   |
| It is probably asleep, or the Claude session on it has stopped | Offline for more than 5 minutes                          | Wake the Mac and open Talos on it: if your agent has stopped, choose **Start Talos** in its menu; if a popup is waiting, answer it.                                                                    |
| Your Mac can't connect: your Talos server doesn't recognize it | The relay refused the bridge's key                       | Run `talos-app doctor --key-details` on the Mac. Copy its `BRIDGE_PUBKEY=` line into Railway and deploy. After a `talos-app rotate`, also set `BRIDGE_PUBKEY_FORCE=1` for that deploy, then remove it. |
| Your agent may have stopped                                    | The Mac is on but the Talos mod stopped sending          | Check that Claude is running with the mod loaded.                                                                                                                                                      |

The Mac app keeps the Mac awake for you: say yes to **Keep this Mac awake** at the end of its setup, or later turn on
**Keep my Mac awake while it's plugged in** (**Keep my Mac awake** on a Mac without a battery) in Mac Permissions &
Startup → General. It works only while Talos is open. Closing the lid can still put the Mac to sleep, and on battery it
sleeps as usual. Without the Mac app, keep the Mac plugged in and stop it sleeping in System Settings (Battery, or Lock
Screen). A message you send while the Mac sleeps waits; the relay pushes
"Mac session stopped" after 5 minutes outside your quiet window. If the session died while a message was being handled, the
next session posts a line saying it may not have been answered; send it again if it still matters.

## Trying it without Railway

```bash
pnpm dev:all
```

starts a relay, the web app and the bridge on your machine, with a stand-in for Claude Code that answers
"ack: <your message>". It prints the command that makes the enrollment link. Nothing leaves your computer. The state
lives in a `.dev` folder you can delete.

## When something does not work

| You see                                                                        | Try                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The relay does not start on Railway                                            | Open the deploy logs. It names the variable that is missing or malformed.                                                                                                                                                                                                                                                                                                                        |
| `/healthz` is fine but the Mac shows offline in the app                        | Is the agent running with `TALOS_APP_BRIDGE=1`? Is the confirmation screen accepted? `talos-app doctor`. Is the Mac asleep (see above)?                                                                                                                                                                                                                                                          |
| Nothing arrives in the agent session                                           | Is `BRIDGE_PUBKEY` on Railway exactly the line `talos-app init` printed?                                                                                                                                                                                                                                                                                                                         |
| "A message failed its security check"                                          | That device is not pinned or was revoked. `talos-app devices`; enroll it again if needed.                                                                                                                                                                                                                                                                                                        |
| "Waiting for your Mac to confirm this device" (or "Your Mac has not answered") | Answer the four words in the small Talos window on the Mac. No such window: choose **Start Talos** in the Talos menu, then press **Connect a phone…** in Mac Permissions & Startup, Phone & Mac. Without the Mac app: answer the `y/N` question where `talos-app enroll` is running, or run `talos-app enroll --confirm`; no question at all means the agent is not running (`talos-app start`). |
| `enroll` says your server turned away this Mac's key                           | Run `talos-app doctor --key-details`, paste the `BRIDGE_PUBKEY=` line it prints into Railway and press Deploy.                                                                                                                                                                                                                                                                                   |
| `talos-app: command not found`                                                 | Run `apps/bridge/scripts/install.sh` again and follow the PATH line it prints, or run `bun run apps/bridge/src/cli.ts <command>`.                                                                                                                                                                                                                                                                |
| The enroll link says it expired                                                | Links work once for ten minutes. Press **Connect a phone…** in Mac Permissions & Startup, Phone & Mac, for a new one. Without the Mac app: run `talos-app enroll` again.                                                                                                                                                                                                                         |
| No notifications on iPhone                                                     | The app must be opened from the Home Screen icon, and notifications switched on in Settings.                                                                                                                                                                                                                                                                                                     |

More detail on the bridge is in [`docs/bridge.md`](bridge.md). What each protection does is in
[`docs/SECURITY.md`](SECURITY.md).
