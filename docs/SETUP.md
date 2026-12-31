# Hosting and troubleshooting

> **The ordered path is [`SETUP.md`](../SETUP.md) in the repository root** (prerequisites, the installer, the relay, the bridge,
> starting the agent, the phone, then the extras, with a check after each step). This page has the details behind it, and what to
> do when something does not work.

## Get the code

[`SETUP.md`](../SETUP.md), steps 1 to 3. Until the bridge is set up, any
`talos-app <command>` in this guide can be run as `bun run apps/bridge/src/cli.ts <command>` from this folder.

## Railway settings

Keep this order: the variables before the volume. A server that finds a volume but no `DATA_KEY` makes a key of its own and keeps it
on the volume, and after that it refuses to start with yours.

1. In Railway choose **New Project, Deploy from GitHub repo** and pick your copy of this repository. Then open the
   service's **Settings** and set, by hand, the values in [`deploy-railway.md`](deploy-railway.md), "Dashboard settings": a new
   service cannot read them from the repository, so without the Dockerfile path the build does not find the
   image. The first start fails until the address and the variables are there. That is expected.

   > **Deploying from the command line.** A command-line deploy (`railway up`) may not use the Dockerfile path from the
   > dashboard. If it fails to find the Dockerfile, set the service variable
   > `RAILWAY_DOCKERFILE_PATH=apps/relay/Dockerfile` and deploy again.
   >
   > **Auto-deploy.** Connecting the GitHub repository (as above) turns on auto-deploy: every merge to `main` builds
   > and deploys the relay.
2. Open the new service, go to **Settings, Networking** and press **Generate Domain**. When it asks for a
   target port, enter `8080` (and set `PORT=8080` in the variables below) so Railway does not have to guess. You get an
   address like `https://your-relay.example.com`. This is your relay address.

   > **Important: pick your address once.** Your passkey is tied to this exact address. If you later move to a custom
   > domain, every passkey and every enrolled device stops working and you must enroll each one again (see
   > "Moving to a new address" below). The free Railway address is a fine long-term choice.
3. Open the **Variables** tab and add the ones below. `.env.example` in the repository lists every variable the relay reads, with a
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
4. Now add a **Volume**. It is not under the service's Settings: press **Cmd-K** on the project canvas and search for
   "Volume" (or right-click the canvas and choose it), pick this service, and set the mount path to `/data`. Make it 5 GB:
   you may upload up to 200 MB a day and the relay keeps files for 7 days, which is 1.4 GB, and files from your Mac, pages and
   bug reports come on top. Pick more if you send many files. Press **Deploy** if Railway asks. The database and any uploaded
   files live there, so add it before you connect your Mac. When less than 64 MB would be left free, the relay refuses new files (messages still go through).
5. Without the `DATA_KEY` nobody can read the stored messages and files, not even you from a backup. Page titles, device
   names, thread ids and the agent's one-line summaries of Inbox items are not encrypted.
6. Turn on **daily backups** for the volume (Railway shows a **Backups** tab on the volume). The volume holds your
   passkey registration, the list of devices and your integration connections. If it were lost you would have to
   enroll your devices and reconnect your integrations again; your Mac still has your messages (all of them, unless you chose a time).
   After a backup is put back, your phones get every new message once the Mac has reconnected. (If the Mac was off from the
   backup until the restore, a phone that had not yet connected with Talos 0.1.101 or later, on the phone and on the server,
   can miss some.) Messages from between the backup and the restore are on your Mac only.
   A phone you removed after the backup was made can get in again until your Mac has reconnected. Until then it can read what
   the backup holds and remove your other phones. So make sure your Mac is on before you put a backup back.

Do not turn on Railway's "sleep when idle" setting. The Mac's connection has to stay up.

## Connect your Mac

The normal way is [`SETUP.md`](../SETUP.md), step 5.

**Advanced: a plain Claude Code folder.** To connect a folder you already use with Claude Code, without the Talos kit,
run only the bridge part below (or `talos-app adopt --agent-dir <folder>`), then start it once with
`talos-app start --no-kit` ("Start your agent"). The bridge remembers the folder: later starts need no flag, and `talos-app doctor`
warns that the agent's replies rely on the `talos-app` server's instructions alone. A folder with no kit that was never
connected this way is refused by `start` and failed by `doctor`. The bridge part:

```bash
apps/bridge/scripts/install.sh --agent-dir /path/to/your/agent-folder --relay-url https://<your relay address>
```

(Add `--dry-run` first if you want to see what it will do. It writes nothing in that mode.)

It never touches your global Claude settings and never replaces a `talos-app` file it did not write. `--bin-dir <folder>` picks where the
`talos-app` command goes.

## Start your agent

With the Mac app: [`SETUP.md`](../SETUP.md), step 6.

### Without the Mac app

For another agent folder, the short way: from anywhere, run

```bash
talos-app start --agent-dir /path/to/your/agent-folder -- <your existing flags>
```

For a plain Claude Code folder (no Talos kit, the advanced case above), add `--no-kit` before the `--` the first time.

It runs `claude` in that folder with the two variables and the development-channel flag added after your flags (add
`--dry-run` to see the command without starting it). Everything after the `--` goes to `claude` as it is. `talos-app` never loads the agent folder's `.env` file into
that environment, so the long way and the short way start `claude` with the same variables.

The long way, which is exactly what that runs: you **add** the Talos flags to the `claude` command you already use to
start your agent, and keep every flag it already has. From the agent folder, the pattern is:

```bash
TALOS_APP_BRIDGE=1 MCP_PROTOCOL_NEGOTIATION=legacy claude <your existing flags> --dangerously-load-development-channels server:talos-app
```

Dropping an existing flag (a `--channels` entry, a permissions flag) changes how your agent behaves, so keep
them on the same line.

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

## Connect your phone

The steps are in [`SETUP.md`](../SETUP.md), step 7. The link works once and expires after ten minutes. Each browser needs its own link.
You will also get a note in the General thread: "New device connected", with the
device's name and the time. If one comes that you didn't expect, remove that device in Settings under Account & devices.

`talos-app devices` lists the devices your Mac trusts, and `talos-app devices revoke <id>` removes one.

If the Mac has not answered after about 50 seconds, the phone says "Your Mac has not answered" and lists what to check; it
keeps listening, so a late answer still finishes setup.

If that terminal was closed before you answered, run `talos-app enroll --confirm` to answer later. If `enroll` ends with "Your server
turned away this Mac's key", run `talos-app doctor --key-details`, paste the `BRIDGE_PUBKEY=` line it prints into Railway and deploy.

## Next: turn on the rest

Your first message works. Everything below is optional and off until you switch it on. The app's **Settings → Help & updates → Connection details** page
shows what is on and what is not; each row there has a how-to in the table at the end of this section.

### Reindex: when search misses something

```bash
talos-app search reindex     # rebuild the search index over your message history
talos-app memory reindex     # rebuild the index over your memory folders
```

Run it when search finds nothing you know is there, or after you restored a backup of `~/.config/talos/app`.

### Ask rules: approvals on your phone

[`SETUP.md`](../SETUP.md), step 9.5, has the commands.

`talos-app init` writes `"permission_relay": true` into a new `config.json`. An existing file that says `false`, or has no such key, stays off: turn on Settings → Privacy & sharing → Approvals → "Show questions as cards" (or set it in `~/.config/talos/app/config.json`) and restart the agent. Each approval prompt becomes
a card on your phone. Scheduled `claude -p` jobs cannot answer a prompt, so run the dry run first and read what it lists.
More in [`bridge.md`](bridge.md), "Permission prompts on the phone".

### Schedules: jobs that run on their own

[`SETUP.md`](../SETUP.md), step 9.1. `TALOS_APP_SCHEDULER=off` in `bridge.env` switches the whole feature off. More in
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

### The Talos mod: live session details in the app

The mod shows the model, context use and cost, lets the app stop or compact a run, and fills the agents panel. Without it
Talos still works. Load it by adding a flag to your launch command:

```bash
talos-app start --agent-dir /path/to/your/agent-folder -- --plugin-dir /path/to/talos-app/plugins/talos-app-mod
```

(`/path/to/talos-app` is this repository.) The row "Link to your agent" says **OK** once it connects, which can take a minute
after a restart. Details: [`plugins/talos-app-mod/README.md`](../plugins/talos-app-mod/README.md). For the agents panel to
show subagent rows, also run `talos-app install-subagent-tee --agent-dir /path/to/your/agent-folder --dry-run` and read it
first.

### Every "off" row, and what to do

| Settings → Help & updates → Connection details says                                                          | It means                                                                                                                                                                        | What to do                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Talos server: **Storage is nearly full**                                                                     | The relay's volume has little free space left (under 15% or 200 MB, whichever is larger, but never more than 2 GB or half the volume), or passed a `VOLUME_SOFT_CAP_MB` you set | Make the volume bigger on Railway; for a relay on your own Mac, free up space on that Mac. If you set `VOLUME_SOFT_CAP_MB` yourself, raise or remove it, then deploy. With under 64 MB free the relay refuses new files, so that messages still get through; files older than `BUFFER_DAYS` are removed every hour, and old copies of its database go before you are told (the newest and the one from before the last update stay). Messages are safe on your Mac. |
| Talos on your Mac: **offline**                                                                               | The Mac is asleep, Claude is not running, or the key was refused                                                                                                                | `talos-app status` on the Mac. Asleep: see "A sleeping Mac". Not running: `talos-app start`. Key refused: `talos-app doctor --key-details` prints the `BRIDGE_PUBKEY=` line to paste into Railway.                                                                                                                                                                                                                                                                  |
| Link to your agent: **Not in use**                                                                           | The mod is not loaded in this session, or this setup does not use it                                                                                                            | Start with `--plugin-dir` as above, then give it a minute.                                                                                                                                                                                                                                                                                                                                                                                                          |
| Link to your agent: **Unknown while your Mac is offline**                                                    | The relay cannot ask the Mac                                                                                                                                                    | Fix "Talos on your Mac: offline" first.                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Link to your agent: **no answer lately**                                                                     | It connected before but stopped reporting                                                                                                                                       | Check that Claude is running with the mod loaded; restart the agent.                                                                                                                                                                                                                                                                                                                                                                                                |
| Mac disk: **nearly full**                                                                                    | Less than 2 GB free on the Mac                                                                                                                                                  | Free space on the Mac. The row shows only while the bridge is connected.                                                                                                                                                                                                                                                                                                                                                                                            |
| Scheduler: **did not finish installing**, **turned off**, **Paused**                                         | No scheduler found, switched off, or paused                                                                                                                                     | Install Chronos and restart the agent; remove `TALOS_APP_SCHEDULER=off` from `bridge.env`; or resume it in the Schedules tab.                                                                                                                                                                                                                                                                                                                                       |
| Scheduler: **Something needs a look**, **Your jobs may not run**, **out of date**, **didn't answer in time** | Chronos reported a warning; a background run is stuck or the scheduler's files cannot be read; this Chronos is too old for Talos; or the scheduler did not answer in time       | Open the Schedules tab: it lists each problem with its fix. Run the Chronos doctor, `apps/chronos/bin/chronos doctor` in this clone (`~/.local/share/chronos/bin/chronos doctor` on Linux); the fix text shows the exact path. Too old: update this clone, then run `./install.sh` again. No answer: move the scheduler's files out of a cloud-synced or protected folder.                                                                                          |
| Phone alerts: **No device gets alerts yet**                                                                  | No device has push on and ntfy is off                                                                                                                                           | Turn on notifications in Settings on a phone, or set up ntfy ([`HEALTH.md`](HEALTH.md)).                                                                                                                                                                                                                                                                                                                                                                            |
| Note: **Voice replies aren't set up on your Mac**                                                            | Your computer has no voice of its own (a Mac always has one)                                                                                                                    | Set `TALOS_APP_TTS_CMD` in `bridge.env` (see "Voice" below) and restart the agent.                                                                                                                                                                                                                                                                                                                                                                                  |
| Note: **Search and the memory browser don't work on this Mac**                                               | This Mac's SQLite lacks the search extension                                                                                                                                    | Nothing to switch on: it depends on the SQLite that macOS provides. `talos-app doctor` confirms it; the rest of Talos is unaffected.                                                                                                                                                                                                                                                                                                                                |

If something stays stuck, `talos-app logs` shows the bridge log, and `talos-app report --out report.txt` makes one file for
a bug report: doctor, status and the last log lines, with keys, tokens, setup codes and your home folder removed. Read it
before you share it.

## Webhooks: incoming events from other services

**Settings, Privacy & sharing, Integrations, Add an integration** lists the incoming events you can set up: GitHub, Slack, Zapier and more, plus a generic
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
a better voice that costs nothing and needs no account: Settings, Notifications & voice, Voice, **Voice on your Mac (free, private)**, Download. That
fetches Kokoro-82M into `~/.config/talos/app/voice/` (about 600 MB on disk once done, 1 GB free needed while it runs): a pinned
`uv` (Apple Silicon or Intel build), its own Python 3.12 and a hashed set of wheels (no system Python, nothing installed system-wide), plus the model files, each
checked against a pinned sha256. It shows Ready only after the voice has really spoken. Pick one of six voices and press Play
sample. Remove deletes the whole folder. Speech is made on the Mac; the finished audio still travels to your phone through
your Talos server like any reply. If you also set `TALOS_APP_TTS_CMD` (below, for example an OpenAI voice), your command is used
first (Automatic); choose "Your Mac only" in the same pane to use the local voice instead. `bridge.env` is never changed by it.

**Which replies are spoken.** Settings, Notifications & voice, Voice, **Spoken replies**. Always: every reply comes with audio, and you tap
Play. Never: replies come as text, and the Speak button on a message still reads it to you; a reply your agent also gives a spoken version
comes with audio all the same. Driving mode plays replies by itself. The app has no voice input ([`archived/voice.md`](archived/voice.md)).

**A voice command of your own**, which Linux needs, goes in `~/.config/talos/app/bridge.env`. Then restart the agent:

```
TALOS_APP_TTS_CMD=["/path/to/speak","{out}","{text}"]
TALOS_APP_TTS_EXT=mp3
TALOS_APP_FFMPEG=/path/to/ffmpeg
```

`{out}` is replaced by the file to write and `{text}` by the words to speak. Commands run directly, never through a shell, so write
whole paths. `TALOS_APP_FFMPEG` is optional: it makes the audio smaller before it is sent.

## Optional settings on Railway

| Variable                                                       | Default | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BUFFER_DAYS`                                                  | `7`     | How long the relay keeps messages for an offline Mac. Inbox items you have not opened stay at least 30 days, except work-tool ones.                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `BUG_WEBHOOK_SECRET`                                           | none    | Signs the optional bug-report webhook (`whsec_` plus base64). The webhook also needs an address, `bug_webhook_url`: set it in the app (Settings → Advanced → Report destination, on any device you signed in; no passkey is asked) or in config.json at the Mac. `https` only, a public address (no localhost, `.internal`, private ranges), and no `user:pass@` in the URL (put a token in the path or ask the receiver to check the signature). The address stays on the relay: phones and the web app are only told its host. Either one missing keeps it off. |
| `BUG_TEAM_INBOX_URL`                                           | none    | Only on a relay you deploy for someone else: the Talos team's bug inbox (`https://<team relay>/api/bug-inbox`). Used when that person set no webhook address of their own, and only with `BUG_WEBHOOK_SECRET`, which signs each call; their bug reporter then says reports go to the Talos team. Unset, nothing changes. Set-up: `docs/ERRORS.md`, "Reports from another install".                                                                                                                                                                                |
| `BUG_INBOX_SECRETS`                                            | none    | Only on the Talos team's relay: turns on the bug inbox (`POST /api/bug-inbox`), which files other installs' bug reports on your Mac. One `name=whsec_...` pair per install, comma separated; each install's relay has the same secret as its `BUG_WEBHOOK_SECRET`. The name shows in `talos-app errors list` (`install:<name>`). Unset, the route answers 404.                                                                                                                                                                                                    |
| `BUG_INBOX_NO_SCREENSHOT`                                      | `0`     | The bug inbox leaves the screenshot out of what reaches your Mac.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `BUG_INBOX_NO_LOGS`                                            | `0`     | The bug inbox leaves the sender's cleaned log lines out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `BUG_INBOX_NO_MESSAGES`                                        | `0`     | The bug inbox leaves the last messages out, even when the sender chose to attach them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `BUG_INBOX_NO_THREAD`                                          | `0`     | The bug inbox leaves the sender's thread id and screen name out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `BUG_REPORTS_MAX_MB`                                           | `500`   | Most disk all kept bug reports may use together. Past it a new report is refused (507) until older ones expire (90 days).                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `MEDIA_MAX_MB`                                                 | `50`    | Largest upload (1 to 50).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `MEDIA_UPLOADS_PER_HOUR`                                       | `300`   | Uploads the owner may make in an hour.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `MEDIA_DAILY_MAX_MB`                                           | `200`   | Megabytes of owner uploads in any 24 hours. Share uploads have their own budget but also stop at this limit.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `SESSION_TTL_DAYS`                                             | `90`    | How long a sign-in lasts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SESSION_IDLE_DAYS`                                            | `90`    | A sign-in unused this long ends. Must not exceed `SESSION_TTL_DAYS`, or the relay will not start.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `VOLUME_SOFT_CAP_MB`                                           | unset   | Optional. Set it to also get the "storage is nearly full" notification when the relay's own files pass this many megabytes. Without it only the volume's free space counts (or 800 MB of files, if the relay can't read the free space). Stored webhook deliveries are limited to a share of it, counted from 800 when unset.                                                                                                                                                                                                                                     |
| `WORK_INTEGRATIONS`                                            | `allow` | `off` blocks every work integration, whatever the app says.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `RELAY_KIND`                                                   | `self`  | `hosted` or `self`, shown in the public descriptor at `/.well-known/talos-relay` so the app knows whose relay it reached.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `MIN_APP_VERSION`                                              | `0.0.0` | Oldest app version (`x.y.z`) the server asks for. An older iPhone app says to update when it adds this server, and connects all the same.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `DEVICE_PROOF_REQUIRED`                                        | `0`     | `1` makes every sign-in that names a device prove it with the device key. Leave at `0` until Settings > Account & devices shows no "Key not verified" (each device proves its key on its next page load). The default is `0` in this release; a later release may change it. After deploying, open or revoke every device that shows "Key not verified", then set `1`.                                                                                                                                                                                            |
| `LOG_LEVEL`                                                    | `info`  | The relay never logs message text, tokens or codes at any level.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_KEY_P8`, `APNS_BUNDLE_ID` | none    | Native iPhone push. All four or it stays off. `APNS_TEAM_ID` + `APNS_BUNDLE_ID` alone also serve a file for passkeys that nothing uses yet; the iPhone app signs in with a setup code.                                                                                                                                                                                                                                                                                                                                                                            |

## Looking after it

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
- **Letting a new Mac take over without the old one's key.** On the new Mac: `talos-app join --ask --host <your server>`. It prints a page to
  open in that Mac's browser and four words. Sign in there with your passkey; every connected phone and browser then asks, and one yes, with the
  passkey again, moves the agent: the old Mac's key stops at once. It needs a passkey, so a browser or Home Screen app that is paired, and
  `BRIDGE_PUBKEY_FORCE` must be off. Afterward change `BRIDGE_PUBKEY` on Railway to the new Mac's key (`talos-app init` prints it), or a relay
  volume that is emptied one day trusts the old Mac again. With no connected device left, use "Setting up a new Mac" above.
- **Moving a Mac to a new key by invite (#1420).** On a relay that already has a Mac, make an invite and run `talos-app join --link <invite> --replace`
  on the Mac that is connected now. It proves it holds the key the relay trusts, and the relay swaps to the new key in one step; the old key stops at
  once. A plain invite on such a relay is still refused. If the Mac or its key is lost, set `JOIN_CODE_REPLACES` next to `JOIN_CODE` to the
  first 8 characters of the invite's sha256 (`printf %s "$JOIN_CODE" | sha256sum | cut -c1-8`) and press **Deploy**: whoever uses that one invite
  becomes the Mac. It names that one invite, so a value left behind does nothing for the next invite (the relay warns at boot). Remove it when the join is done.
- **If a bridge says "superseded".** Two bridges used the same key. The relay logs a warning and the app says Talos on another computer took your Mac's place, until the older one rejoins by itself (within a minute or two). If you did not start a second bridge, stop it or run `talos-app rotate`.
- **Moving to a new address.** Change `PUBLIC_ORIGIN` and `RP_ID` on Railway, press **Deploy**, then run `talos-app enroll` for
  each device and `talos-app devices revoke <id>` for the old ones. Passkeys cannot be moved; they must be recreated.
- **Uninstalling.** On a Mac: Settings > This Mac > Setup > **Remove Talos from this Mac**. The agent, its threads and its schedules stop, one that is running too, and nothing of
  Talos starts at login any more. Talos then quits and shows the app in Finder: drag it to the Trash.
  The agent's folder, notes, messages and schedules stay until you delete them yourself. Opened again, Talos starts the agent and asks once
  whether to turn the schedules on again; until then they stay off, also after an update (Schedules has **Turn on**).

  To delete those too: the agent folder, `~/.config/talos/app` (your message history) and `~/.config/chronos` with `~/.chronos` (every
  schedule and its history, also jobs you made without Talos: if you have any, keep these two folders).
  If you keep the agent folder, delete the `talos-app` entry from its `.mcp.json`. **A server you rent keeps costing money** until you
  delete its project at Railway, or the service at Render, and cancel the plan there if you need it for nothing else. What Talos saved in the
  Keychain, and how to delete it: [`kit/UNINSTALL.md`](../kit/UNINSTALL.md), "The Keychain". A browser that the browser panel opened closes at the
  next restart of the Mac. Without the app, `talos-app supervise launchd off --all` takes the same things out of the login items.

## Upgrading

The steps are in [`SETUP.md`](../SETUP.md), step 10. `talos-app update` stops with a plain
message, changing nothing, when the folder has changes you have not committed, when it is on a detached HEAD (checked out
on a commit rather than a branch, which is common in a worktree), when the branch follows no remote branch, or when your
branch has commits of its own and cannot fast-forward. `talos-app status` and `talos-app doctor` show the commit the running bridge started from (it records it in
`status.json`), warn when the folder has moved on since (restart needed) and when the relay is on a different commit.

**The agent folder on the plugin layout** (every new install) updates with
`talos update --dry-run`, then `talos update`, in Terminal (the kit installer puts `talos` in `~/.local/bin`; on a machine
without that folder it prints the updater's full path, `~/.local/share/talos/kit/current/talos-kit/bin/talos-update`,
to use in its place, or create the folder, put it on your PATH and run the installer again with `--add-to-existing`): it checks the release's signature, swaps the release, runs the
migrations, checks that the agent folder loads it, rolls back by itself if not, and asks the Mac app to restart the agent.
`talos rollback` goes back one release and `talos restore <file>` puts one file back ([`kit/README.md`](../kit/README.md),
"Updating, rolling back, restoring a file"). The first time, an install that has no release signing key needs you to add one, once, in
Terminal: `talos-update trust-key <public-key-file>` shows the fingerprint and asks y/N; no reinstall. These commands are a speed bump for
an agent, not a lock (it runs as you); every session start also checks that the live release still matches its recorded hash.

### Going back

If a new version breaks the Mac, `talos-app rollback` puts this folder back on an earlier version that started cleanly. "Started cleanly" means exactly that: it connected,
not that it then ran well for a day.

- **Each run goes one step further back.** It takes the newest recorded version that is older than the one you are on, so
  running it again walks back, and it never returns to the version it just left. It moves HEAD to that commit without
  touching any branch or commit, then runs `pnpm install --frozen-lockfile --config.package-import-method=copy`. If the install fails, fix the install; do not
  run rollback again for that, it would go back one more version. `--dry-run` shows where it would go.
- **It refuses to overwrite your own files.** If a file or folder of yours (listed in .gitignore or never added to git) sits
  where the older version has a tracked file, git stops the switch before changing anything and the command names the
  paths. Move them aside and run it again.
- **It asks first.** `y/N` at the terminal. `--yes` skips the question; use it only where the command itself is the
  approval, such as a card on your phone.
- **It stops, changing nothing,** when tracked files have changes you have not committed, when git is in the middle of a
  rebase, merge, cherry-pick, revert or bisect, or when nothing older is recorded.
- **It checks your settings first.** After switching, it asks the older code's own loader about `config.json`. If that code
  would fail to read the file, or would drop a field it does not know (it saves what it kept on its first write, so the field
  is gone for good, and going forward again does not bring it back), the checkout is put back and nothing is installed.
  `--skip-data-check` goes anyway.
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

You can carry on with a new Mac, but not from the phone alone. Nothing in
Talos copies your files off the Mac by itself. The weekly snapshot is a git commit on the same Mac, so it is lost with
it. Without your own copy, your notes, your older messages, your schedules and your settings are gone.

Steps marked **(not tested)** come from reading the code and the other guides.

### Before it happens

1. **Copy your Talos folders to an encrypted drive that you keep apart from the Mac.** Before a move, wait for your agent to
   finish working. Open **Settings, This Mac, Accounts**, check which project folders will come along and press **Make a copy…**.
   That page warns you after a month. Copies do not expire. Or open Terminal and run this, with
   your drive's name:

   ```bash
   cd "$(cat "$HOME/Library/Application Support/app.talos.desktop/checkout")" && python3 scripts/pack-folders.py "/Volumes/Backup"
   ```

   The first part goes to the copy of the code that the Mac app uses. If it says `No such file or directory` for `checkout`,
   go to your own copy of the code and run only the part from `python3`. If it can't open `scripts/pack-folders.py`, update Talos
   first.

   The script finds your folders, also the ones you moved, prints them and packs them into one file with today's date.
   **This file has no password. Anyone who opens it can read your messages and everything in your agent's folder, so keep it
   only on a drive that asks for a password.** From Talos's and the scheduler's own folders only what a restore needs goes in:
   their keys, saved keys, sign-ins and `.env` files are left out, and so is a relay that runs on this Mac, which is set up
   fresh. Your agent's folder goes in whole, `.env` files too. Folders outside it (a thread's own folder, a project) go in only if you
   add them; the last lines name the ones that are not. After a restore, sign in, enter saved keys again and give webhooks new secrets.
   If `bridge.env` sets `TALOS_APP_HISTORY_DAYS`, set it again before you start an agent restored the long way.
   Check:
   the last lines say `Done:` and name the file, and your agent's folder is in the list. If it also says `NOT packed`, read that
   list. To add a folder, run the command again with the folder's path in quotes after the drive. A second copy on the same day
   gets its own file, ending in `-2`; older copies are never replaced. Beside the copy is a text file with the way back.

   If a file can't be read, the script deletes the unfinished copy and names the file. If macOS blocked it, allow Terminal under
   System Settings, Privacy & Security, Files and Folders. If the Mac or the drive goes off during the copy, a file ending in
   `.partial` can stay behind. It holds private data: delete it, or run the script again, which removes it.

   Eject the drive before you unplug it.

   Your agent's conversations with Claude are in the copy: those of its folder and of your threads' folders, no other project's.
   The rest of `~/.claude` is what you made for Claude yourself, and is not packed unless you name it. Name only what you have:

   ```bash
   python3 scripts/pack-folders.py "/Volumes/Backup" ~/.claude/skills ~/.claude/commands ~/.claude/CLAUDE.md
   ```

   To take the folders along that your threads work in, add `--projects`. One on another drive, or not downloaded from iCloud, is only
   named. For one in Documents, on the Desktop or in Downloads, macOS may ask you first.

   The agent's own browser is left out, because it locks its files while it runs. On a new Mac, sign in to its sites again.
2. **If you use Railway**, sign in from your phone's browser with the Mac switched off. Check that you can open the relay's Variables page.
3. **Keep these in a password manager on your phone:** `DATA_KEY`, and your Railway, GitHub and Claude logins. Check: none
   of them needs the Mac for a second step.
4. **Pair a second device** ([Connect your phone](#connect-your-phone)). Check: `talos-app devices` lists both.
5. **Turn on FileVault and Find My.** Check: `fdesetup status` says `FileVault is On.`

### If the Mac was stolen, do this now, from your phone

You don't need a new Mac for this. If the iPhone app is closed, open your relay address in the phone's browser and sign in.

1. **Remove the old Mac's app and browsers** in Talos, under **Settings, Account & devices**. Remove every device you don't have with
   you.
2. **Shut the old Mac out.** On Railway, set `BRIDGE_PUBKEY` to 43 random letters and digits (a password manager can make
   them), add `BRIDGE_PUBKEY_FORCE=1`, and press **Deploy**. The relay then refuses the old Mac. **(not tested on Railway)**
3. **Look at Settings, Account & devices again,** and remove anything new.
4. **Sign the old Mac out** of Railway, your email, Claude, GitHub and every other service the agent used, from each
   service's own website. Replace every API key and token that was on it.
5. **Mark the Mac as lost** in Find My.

### Set up the new Mac

Until this is done, the web app shows about the last 7 days of messages. The iPhone app closes 24 hours after it last
reached your Mac. The agent, schedules and approvals don't work.

Work done after the copy stays on the old Mac. Install the latest Mac app and open it. On the first screen
press **I have a copy of my agent**, choose the file and follow the screens to sign in to Claude. The new Mac's account may have
another name. The copy must be made by version 0.1.61 or newer. **(not tested on a second Mac)**

- **With Railway**, use your passkey and check the four words on a connected phone or browser. Your devices stay connected.
- **With the server inside the app**, Talos starts a new server. To reconnect a phone, choose **Use Talos on your phone** in the
  Talos menu. Your published pages and which messages you read stay on the old Mac.

Open **Schedules** and check the times before turning each schedule back on. A schedule may also run right away to catch up. If you still have
the old Mac, shut it down once your agent is back.

The long way below is for an older copy or a server on Railway with no connected device.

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

   A copy made by this script doesn't hold your Mac's key, saved keys or sign-ins. A copy from an older version does: **if the Mac was stolen,**
   delete that key, so the new Mac makes its own:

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
5. **Start the agent** ([Start your agent](#start-your-agent)) and run `talos-app doctor`. Check: it prints
   no `FAIL` line. If Talos asks **Allow Talos to update itself?**, check that it names your copy of the code and press **Allow
   updates**. If it asks you to confirm how it starts your agent, do that too. If Talos says the conversation can't be resumed, start a new one.
6. **Check your devices** with `talos-app devices`. An old copy can list devices you had already removed: remove those with
   `talos-app devices revoke <id>`. The Talos window on the new Mac has to be connected again too: in the Talos menu bar item,
   choose **Settings…**, Accounts (under This Mac), **Connect this Mac…**. If your phone is not listed, pair it ([Connect your phone](#connect-your-phone)). If the iPhone
   app says "This is not your Mac", remove the server there and pair again, even if the phone is listed. **(not tested)**
7. **Take `BRIDGE_PUBKEY_FORCE` away** on Railway and press **Deploy** again. **(not tested on Railway)**
8. **Look at your last messages.** Messages marked as waiting arrive by themselves once the phone you sent them from is
   paired, if you pair it within 7 days. Send again only those marked as not delivered: sending twice can make your agent do
   it twice.
9. **Enter again what was in the old Mac's Keychain:** API keys, tool sign-ins and linked agents, and your saved keys. Add again any tools you
   had added to Claude itself, and sign in again to the sites the agent's browser uses. If you had the guards on, install them again. **(not tested)**
10. **Check your schedules.** `launchctl print gui/$(id -u)/io.github.chronos.tick` should print details, not an error. Then
    open Schedules and check that your jobs are there. **(not tested)**

## A sleeping Mac

The most likely reason the app says **Your Mac is offline** is that the Mac is asleep. The bridge runs inside your Claude
session on the Mac, so when the Mac sleeps (a closed lid, or the screen-saver timer on a laptop running on battery) the
connection drops and nothing you send is picked up. The server keeps what you send for 7 days (`BUFFER_DAYS`), and your agent reads
it when the Mac is back. Under a message that waited longer, the app says that it did not reach your agent: send it again.

What the app tells you, and what to do:

| The banner says                                                     | What happened                                            | What to do                                                                                                                                                                                             |
| ------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Its connection to the server just dropped                           | Under 5 minutes offline: a network blip or a quick sleep | Wait a few minutes. It usually comes back by itself.                                                                                                                                                   |
| It is probably asleep or has no internet, or your agent has stopped | Offline for more than 5 minutes                          | Wake the Mac, check its internet and open Talos on it: if your agent has stopped, choose **Start Talos** in its menu; if a popup is waiting, answer it.                                                |
| Your Mac can't connect: your Talos server doesn't recognize it      | The relay refused the bridge's key                       | Run `talos-app doctor --key-details` on the Mac. Copy its `BRIDGE_PUBKEY=` line into Railway and deploy. After a `talos-app rotate`, also set `BRIDGE_PUBKEY_FORCE=1` for that deploy, then remove it. |
| Your agent may have stopped                                         | The Mac is on but the Talos mod stopped sending          | Check that Claude is running with the mod loaded.                                                                                                                                                      |

Say yes when your agent asks after your first reminder, or choose **Always while plugged in** under
**Keep my Mac awake** in Settings, This Mac, General. **Only while your agent works** keeps your Mac awake while your agent or one
of its scripts works and for one more hour. On battery, this applies only above 20%. Each background task counts for up to
12 hours from its start. Waiting messages count for 15 minutes. **Never** lets your Mac sleep as usual. These choices apply while Talos
is open, so turning one on also sets Talos to open when you log in. Closing the lid can still put your Mac to sleep. A missed schedule runs after your Mac wakes if there’s still time to catch up.
Without the Mac app, keep the Mac plugged in and stop it sleeping in System Settings (Battery, or Lock
Screen). A message you send while the Mac sleeps waits; the relay pushes
"Mac session stopped" after 5 minutes outside your quiet window. If the session died while a message was being handled, the
next session posts a line saying it may not have been answered; send it again if it still matters.

## When something does not work

| You see                                                                        | Try                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The relay does not start on Railway                                            | Open the deploy logs. It names the variable that is missing or malformed.                                                                                                                                                                                                                                                                                                              |
| "DATA_KEY does not match" in the deploy logs                                   | The server started once without your `DATA_KEY` and made its own. Take `DATA_KEY` out of the variables and press Deploy: it goes on with its own key, which is on the volume and in its backups. To have the key apart, and only while nothing is on the server yet, delete the volume, set `DATA_KEY`, deploy, and add a new volume.                                                  |
| `/healthz` is fine but the Mac shows offline in the app                        | Is the agent running with `TALOS_APP_BRIDGE=1`? Is the confirmation screen accepted? `talos-app doctor`. Is the Mac asleep (see above)?                                                                                                                                                                                                                                                |
| Nothing arrives in the agent session                                           | Is `BRIDGE_PUBKEY` on Railway exactly the line `talos-app init` printed?                                                                                                                                                                                                                                                                                                               |
| "A message failed its security check"                                          | That device is not pinned or was revoked. `talos-app devices`; enroll it again if needed.                                                                                                                                                                                                                                                                                              |
| "Waiting for your Mac to confirm this device" (or "Your Mac has not answered") | Answer the four words in the small Talos window on the Mac. No such window: choose **Start Talos** in the Talos menu, then press **Connect a phone…** in Settings, This Mac, Accounts. Without the Mac app: answer the `y/N` question where `talos-app enroll` is running, or run `talos-app enroll --confirm`; no question at all means the agent is not running (`talos-app start`). |
| `enroll` says your server turned away this Mac's key                           | Run `talos-app doctor --key-details`, paste the `BRIDGE_PUBKEY=` line it prints into Railway and press Deploy.                                                                                                                                                                                                                                                                         |
| `talos-app: command not found`                                                 | Run `apps/bridge/scripts/install.sh` again and follow the PATH line it prints, or run `bun run apps/bridge/src/cli.ts <command>`.                                                                                                                                                                                                                                                      |
| The enroll link says it expired                                                | Links work once for ten minutes. Press **Connect a phone…** in Settings, This Mac, Accounts, for a new one. Without the Mac app: run `talos-app enroll` again.                                                                                                                                                                                                                         |
| No notifications on iPhone                                                     | The app must be opened from the Home Screen icon, and notifications switched on in Settings, Notifications & voice, Notifications.                                                                                                                                                                                                                                                     |

More detail on the bridge is in [`docs/bridge.md`](bridge.md). What each protection does is in
[`docs/SECURITY.md`](SECURITY.md).
