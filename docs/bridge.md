# The bridge (`apps/bridge`)

The bridge is a small MCP server that runs next to your Claude Code agent on your Mac. It connects Claude Code to the
relay: messages from the app arrive in the session as channel notifications, and the agent answers with tools.

With Main on the SDK (a new install) the Mac app's background helper starts it. For an agent on the Claude Code CLI it is one process
per session, started by Claude Code itself from the agent folder's `.mcp.json`.

## Install

```bash
apps/bridge/scripts/install.sh --agent-dir <agent folder> [--relay-url https://<your relay host>] [--config default|five-threads]
```

- Creates `$TALOS_APP_HOME` (default `~/.config/talos/app`, mode 0700): the Ed25519 bridge key (0600), `config.json` from
  an example (with your system time zone, and `sdk_default: true` when there is no `supervisor.json` yet, so a new install starts Main and threads on the SDK), `bridge.env`.
- `main_flags` in `supervisor.json` (`model`, `effort`) is what `/model x` and `/effort x` on the phone save. While it is set it wins over any `--model` or `--effort` in `args`, including `default` and `auto`, which leave the flag out; the supervisor logs a warning once when it does. Remove `main_flags` to use your own flags.
- Merges a `talos-app` server into `<agent folder>/.mcp.json` and leaves every other server alone. **Never** user scope
  (`~/.claude`): that would start a bridge in every Claude Code session you ever open.
- Prints `BRIDGE_PUBKEY=...`. Put that line into the relay's environment and redeploy.
- Puts a real `talos-app` command on your PATH: a two-line wrapper script (not a shell alias, so it works in every new
  terminal and for the Mac app). It goes into a folder inside your home folder: next to `bun` if that one is on PATH and writable, else `~/.bun/bin`, else
  `~/.local/bin`; `--bin-dir <dir>` picks the folder. If the folder is not on PATH the installer prints the exact line to
  add to your shell profile. It never replaces a `talos-app` file it did not write. The `.mcp.json` entry is
  `<bun> --no-env-file --config=<bridge folder>/bunfig.toml <bridge folder>/src/server.ts` (so no `.env` or `bunfig.toml` of the agent folder is loaded) . An older entry still works with the extra lock off, and `talos-app doctor --fix-mcp` rewrites it.
- Safe to run again; `--dry-run` shows what it would do (including which folder the command would go in).

Needs Bun 1.4.4 or newer.

## Launch

For an agent on the Claude Code CLI. The short way: `talos-app start --agent-dir <agent folder> -- <your existing claude flags>`. It runs `claude` in that
folder with the two variables below and the development-channel flag added after your flags, and exits with Claude's exit
code. `--dry-run` prints the command and starts nothing. The long way, which is exactly what it runs:

The bridge only opens its socket when `TALOS_APP_BRIDGE=1`. You ADD the Talos flags to the launch command you already
use and keep all of its existing flags. The pattern:

```bash
TALOS_APP_BRIDGE=1 MCP_PROTOCOL_NEGOTIATION=legacy claude <your existing flags> \
  --dangerously-load-development-channels server:talos-app
```

- Keep any flags you already launch with (for example a `--channels plugin:<name>` entry for a chat channel, or a
  permissions flag) on the same line. Leaving one out changes how your agent behaves.
- The development-channel flag shows a confirmation dialog on every launch and is ignored by `claude -p`.
- `MCP_PROTOCOL_NEGOTIATION=legacy` is needed for the channel notifications **and it also turns off MCP tasks for every
  other MCP server in that session**.
- If the session crashes, a new one waits at the confirmation dialog until you press a key at the Mac.
- If the relay turns the bridge's key away (a wrong or removed `BRIDGE_PUBKEY`), the socket closes with 4401 and the app
  says so while the Mac is offline: "the server turned away its key". After updating the bridge, restart it: the
  running process keeps the old code.
- If the session dies while a message is being handled, the next session tells you.

### Live and headless

| Mode     | When                                                                                                                       | What it does                                                                                                                                                                                                                                                                                                                                                                                       |
| -------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Live     | `TALOS_APP_BRIDGE=1`                                                                                                       | Opens `wss://<host>/bridge`, delivers notifications, runs the timers, owns the PID file                                                                                                                                                                                                                                                                                                            |
| Headless | anything else (e.g. scheduled `claude -p`)                                                                                 | No socket, no notifications. `reply`, `attach`, `card` use the signed `POST /bridge/post`; `list_threads` and `read_thread` read local files                                                                                                                                                                                                                                                       |
| Worker   | `TALOS_APP_WORKER_THREAD=<id>` (set only by the desktop supervisor for a thread's own session, [OPTION-C.md](OPTION-C.md)) | No relay socket, no `bridge.pid`. Lists only its thread's tools plus `read_inbound`, `handoff` (a RESULT, BLOCK or TASK to the main session, for its own thread only) and `restart_main` (below), and posts only to its own thread. Sends through the live bridge's `hub.sock`; with no hub, replies and cards go over `POST /bridge/post`. Exits with an error if `TALOS_APP_BRIDGE=1` is set too |

A live bridge that is **superseded** (the relay closes it with 4409 because a newer bridge connected with the same key)
tells the agent once and stays a whole process: it receives no app messages, but replies and cards still go over signed
HTTP, like a bridge whose socket dropped. It asks the relay back in as a standby and takes over again once the other bridge is gone. If this happens without you starting a
second bridge, run `talos-app rotate`.

Only one live bridge per `$TALOS_APP_HOME`: on start it stops the previous one through `bridge.pid`, but only when `ps`
shows the same start time and a command containing `apps/bridge/src/server.ts`. It never kills by name.

## Environment

`$TALOS_APP_HOME/bridge.env` is read first, then the process environment wins.

| Variable                        | Default                     | Meaning                                                                                                                                                                                                                                                                                                                |
| ------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TALOS_APP_HOME`                | `~/.config/talos/app`       | config, key, devices, history, media, approved, enroll-pending                                                                                                                                                                                                                                                         |
| `TALOS_INBOX_ROOT`              | `~/.talos-inbox`            | where files for threads with their own session are copied, one folder per thread (0700); outside the Talos home on purpose (docs/OPTION-C.md)                                                                                                                                                                          |
| `TALOS_APP_RELAY_URL`           | (required)                  | `https://<host>`                                                                                                                                                                                                                                                                                                       |
| `TALOS_APP_BRIDGE`              | unset                       | `1` = live mode                                                                                                                                                                                                                                                                                                        |
| `TALOS_APP_TTS_CMD`             | unset                       | JSON argv, `{out}` = output file, `{text}` = text (a leading `-` is prefixed with a space, so it never reads as a flag)                                                                                                                                                                                                |
| `TALOS_APP_TTS_EXT`             | `mp3`                       | extension and mime of the TTS output                                                                                                                                                                                                                                                                                   |
| `TALOS_APP_TTS_TIMEOUT_S`       | 120                         |                                                                                                                                                                                                                                                                                                                        |
| `TALOS_APP_TTS_SERVE`           | unset                       | `1` = the TTS command can stay running: read aloud starts it once as its argv without `{out}`/`{text}` plus `--serve` (see Read aloud below)                                                                                                                                                                           |
| `TALOS_APP_TTS_FREE`            | unset                       | `1` = using the TTS command costs nothing (a voice on this Mac): read aloud makes a new agent message with it as soon as it is final, for threads a device asked about in the last 30 minutes, so Listen finds it ready. Needs `TALOS_APP_TTS_SERVE=1`. Without it, or with a paid voice, nothing is made before a tap |
| `TALOS_APP_FFMPEG`              | unset                       | if set, TTS output is transcoded to AAC `.m4a` (`-c:a aac -b:a 48k -ac 1`)                                                                                                                                                                                                                                             |
| `TALOS_APP_LOG`                 | `info`                      | `debug`, `info`, `warn`, `error`; JSON lines in `$TALOS_APP_HOME/bridge.log`                                                                                                                                                                                                                                           |
| `TALOS_APP_SCHEDULER`           | `auto`                      | `auto`, `chronos` or `off` (no Schedules tab, no schedule tools). See "Schedules" below                                                                                                                                                                                                                                |
| `TALOS_APP_CHRONOS_BIN`         | unset                       | absolute path to the `chronos` CLI; otherwise looked up, see "Discovery" below                                                                                                                                                                                                                                         |
| `TALOS_APP_CHRONOS_CONFIG`      | unset                       | passed to Chronos as `CHRONOS_CONFIG`                                                                                                                                                                                                                                                                                  |
| `TALOS_EXPLAINER`               | on when `claude` is on PATH | `off`, `0`, `false` or `no` turns off the plain explanation on permission cards (docs/CLAUDE-CODE.md C3.10); restart the bridge                                                                                                                                                                                        |
| `TALOS_APP_SCHEDULER_TIMEOUT_S` | 15                          | every call to the scheduler is killed after this long                                                                                                                                                                                                                                                                  |
| `TALOS_APP_CHRONOS_NOW`         | unset                       | test builds only (`NODE_ENV=test`), passed to Chronos as `CHRONOS_NOW`; any other environment refuses to start                                                                                                                                                                                                         |
| `TALOS_APP_APPS`                | unset                       | `1` = MCP apps on (the three app tools, the app instructions, `app.request` handling). Re-read every 2 s, so `0` takes effect without a restart                                                                                                                                                                        |
| `TALOS_APP_BROWSER_CHROME`      | the newest installed        | the Chrome the browser panel runs, or `off`. Unset, only a bridge in the default folder on a Mac runs one (see "The browser panel" below)                                                                                                                                                                              |
| `TALOS_APP_MAIN_FEWER_REQUESTS` | on                          | your message goes in right away, and main's turn ends with its last reply. `first`: only the former; `off`: neither; `all`: threads end so too                                                                                                                                                                         |
| `TALOS_APP_ALERT_NTFY_URL`      | unset                       | an ntfy topic that gets one line after 10 minutes without the relay while the Mac is awake                                                                                                                                                                                                                             |

Under `TALOS_INBOX_ROOT` Talos prunes and removes only the thread folders it made (each holds a `.talos-inbox-folder`
marker file) and never anything else, so the root may be a folder you share with other things.

Commands run from an argv array, never through a shell. Example: `TALOS_APP_TTS_CMD='["/path/tts.sh","file","{out}","{text}"]'`.

Nothing is ever written to stdout except MCP messages (stdout is the MCP pipe). The log holds ids, frame types and error
codes, never message text, tokens, codes or cookies.

## Files in `$TALOS_APP_HOME`

| File                                     | Mode | What                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config.json`                            | 0600 | The agent config. The Mac file is authoritative; every write bumps `rev`                                                                                                                                                                                                                                                                                                                                                                  |
| `bridge.key`                             | 0600 | Ed25519 key (`.prev` and `.next` exist around a rotation)                                                                                                                                                                                                                                                                                                                                                                                 |
| `devices.json`                           | 0600 | Pinned devices (id, name, public key, fingerprint). A revoked id keeps a tombstone                                                                                                                                                                                                                                                                                                                                                        |
| `history.sqlite`                         |      | WAL. Messages, seen ids, the card ledger, the unsent outbox, a few counters                                                                                                                                                                                                                                                                                                                                                               |
| `media/`, `approved/`                    | 0700 | Downloaded attachments and audio; approved card bindings                                                                                                                                                                                                                                                                                                                                                                                  |
| `enroll-pending/`                        | 0700 | Enrollment codes and the y/N prompt files                                                                                                                                                                                                                                                                                                                                                                                                 |
| `bridge.pid`, `bridge.log`, `bridge.env` |      |                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `good-starts.json`                       | 0600 | Versions the live bridge started cleanly from; `talos-app rollback` reads it                                                                                                                                                                                                                                                                                                                                                              |
| `status.json`                            | 0600 | The live bridge's health, for the Mac menu bar, `talos-app status`, `doctor` and `enroll` (below)                                                                                                                                                                                                                                                                                                                                         |
| `relay-features.json`                    | 0600 | The relay's last `ready.features` and its URL (empty after a 4401: the next start sends the safe 20 first). None, or a bad or foreign one: the whole list (src/relay-features-memo.ts)                                                                                                                                                                                                                                                    |
| `relay-connect.json`, `relay-auto.json`  | 0600 | `talos-app relay connect` (or the Mac app) writes `relay-connect.json` (ids, names, `via`, the auto-update switch, `credential_ref`: the key store account `relay:<ref>` of its token, with the fixed account `relay` as a copy for older versions; never a token). `relay-auto.json` is the one redeploy attempt the bridge is following. Via the Mac app also `relay-redeploy-request.json` and `-result.json` (docs/deploy-railway.md) |
| `run/hub.sock`                           | 0600 | Option C: the live bridge's socket for thread sessions (only while live; `run/` is 0700, apart from home)                                                                                                                                                                                                                                                                                                                                 |
| `workers.json`, `workers/<thread>/`      | 0600 | Option C: written by the desktop supervisor (`workers.json`, `nonce`) and the hub (`wake`, `ready`)                                                                                                                                                                                                                                                                                                                                       |
| `agent-request.json`                     | 0600 | Phone recovery: `{"v":1,"control_id","action":"restart","ts":<unix ms>,"proof"?}`, written atomically for the Mac app, which reads it and acts (the phone's Restart agent, or `restart_main`)                                                                                                                                                                                                                                             |
| `permission-mode-request.json`           | 0600 | `permission_mode`: `{"v":1,"action":"set_permission_mode","mode","control_id","ts"}`, written atomically for the Mac app, which saves the mode and restarts Main when it is quiet                                                                                                                                                                                                                                                         |
| `main-restart-check.json`                | 0600 | Written by the Mac app, read by `restart_main`: would Main come back after a restart (contract below)                                                                                                                                                                                                                                                                                                                                     |
| `apps/`                                  | 0700 | MCP apps: `catalog.json`, `resources/`, `captures/`, `pending/`, `claimed/`, `scan.log`, `revokes.log`, `live-cc-version`                                                                                                                                                                                                                                                                                                                 |

**How `history.sqlite` and the memory index reach the disk.** Both run WAL with `synchronous = FULL`, `fullfsync = ON` and
`checkpoint_fullfsync = ON`, set by name at every open that can write (`src/sqlite-sync.ts`), on every platform.

The live bridge checks `history.sqlite` before it opens it. A damaged search index is dropped and rebuilt; history stays. Anything else (a problem outside search, a drop that fails, a bad free list,
SQLite saying the file is not a database) moves the file aside with its `-wal` and `-shm` as
`history.sqlite.corrupt-<time>` (never deleted), starts a new empty one, and posts one note in the default thread to the
owner and the agent. A message the relay sends again can then reach the agent a second time; owner controls signed before the reset are refused with `control_stale`. A file that is only busy or cannot be read is left alone, and the bridge stops.

### `agent-request.json`

The phone's Restart agent button sends a signed `agent.recover`. The bridge writes this file for the Mac app and the agent is
never asked. Restoring the last good setup is done at the Mac only, from the Talos menu or Terminal. For 15 seconds after "sent to your Mac, which decides" the bridge looks in `main-restart-check.json` for the Mac's refusal and sends it to the phone (`src/restart-refusal.ts`). The contract between writer and reader:

- Content: `{"v":1,"control_id":"<id>","action":"restart","ts":<unix ms>,"proof"?,"by_thread"?,"why"?}`.
  Mode 0600, written atomically (a temporary file, then a rename), so a reader never sees half a file. The phone's request
  carries `proof` (`AgentRequestProof`): the exact bytes the owner's device signed. `restart_main` writes none; it adds `why` (at most 80 characters) and, from a thread's lead, `by_thread`.
- Only the proof decides who asked. The Mac app checks it itself (`RestartProofCheck`): a device paired and not revoked in
  `devices.json` (`DeviceKeys.pinnedKey`, the dialog answers' own check), the P-256 `talos-owner/v1` signature over the
  signed bytes, that those bytes are exactly one `agent.recover` in its JCS form (the Mac's own canonicalizer, tested against
  canonical.ts on shared vectors), signed no more than 5 minutes ago, after the app started, and never used before. Such a request restarts as the owner asked, whatever the restart check says. It is not a wall: devices.json is writable by anything running as you.
- Every other request is an agent's. The app runs the restart check again when it reads one: on a no nothing restarts, the file is deleted and `last` records why. A request whose proof does not verify is refused, and the owner gets one fixed line.
- The gap is per asker. The owner's (proved) request is held only to the last OWNER request acted on, so the owner can always restart
  again at once after a session did; a session's request is held to both (the last owner and the last session request).
- The Mac app tells the owner itself, through its own route (`talos-app post`, which needs no bridge of Main's; Main's bridge
  dies with the restart): when it acts on a session's request, refuses one, or a restart stalls. Each kind at most once per 120 s. The bridge posts nothing for `restart_main`.
- The writer writes the file first and only then records and sends the result. A success result means "handed to the Mac app", not "done".
- The reader ignores a request whose `ts` is older than 5 minutes, in the future by more than 60 seconds, or earlier than
  the app's own launch (written while the app was not running).
- The reader acts at most once per `control_id` and deletes the file after acting or ignoring it. A newer request overwrites an unread one.
- The agent runs as the same user and can write this file. The guards (`talos-app install-guards`) deny a session's direct
  routes to it: its Write and Edit tools, and a shell command that names this file, `last-good/`, `config-history/` or
  `main-restart-check.json`. They do not stop a determined process (`docs/SECURITY.md`, "Bypasses that remain"): only the owner's proof says who asked.

#### While the agent is disconnected

Main's bridge is a child of the agent, so it is gone when a restart is most wanted. The supervisor (the Mac app's background helper)
then asks the relay for the owner's tap itself: `POST /bridge/restart`, signed with the bridge key, every 5 seconds, and only while
the bridge is not connected and somebody at the Mac acts on the request file (for a CLI agent, the Mac app must be running).
`src/supervisor/phone-restart.ts`; the shapes are in `packages/protocol/src/helper-restart.ts`.

- The relay says `presence.restart_helper: true` while a helper asked in the last 20 seconds. Without it the phone shows no Restart button. A restart sent anyway gets `mac_offline`.
- The relay holds one tap, in memory, for 12 seconds. A second one is refused (`rate_limited`) until the first is answered, and for
  two minutes after a restart. It is dropped if the agent reconnects or the device is revoked first. Stop and Start are never held.
- The helper trusts none of that: the tap must be a restart signed by a device pinned in `devices.json`, five minutes old at most. It
  then writes `agent-request.json` with the owner's proof, and whoever runs the agent checks the proof again and keeps its own rules
  (the owner's Stop, two minutes between restarts, each proof once). A request nobody takes in 7 seconds is withdrawn.
- A tap signed before the agent's last restart is not acted on (`src/restart-since.ts`).
- When the supervisor itself runs the agent (SDK), its bridge is a child of the supervisor, and it may be frozen or alive without a
  relay connection. The owner's restart then also replaces a bridge that is not live and connected. An agent's own restart (no proof) never touches the bridge.
- On a Mac, an SDK agent that cannot start goes back to Terminal when the Talos app is there to run it (a fresh heartbeat with
  `fallback: 1` and a running app). With no such app the helper keeps the bridge and its retries, and Restart from the phone.

### `auto-update/phone-request.json` and `auto-update/phone-status.json`

"Update Mac" on the phone's About page, and its Cancel (#1672). The phone sends a signed `agent.recover` with the action `update_mac` or
`cancel_mac_update` and `update_version`, the one version it showed. The bridge writes `phone-request.json`
(`{"v":1,"control_id","action","ts","proof"}`, `src/mac-update.ts`) into the updater's folder, which sessions cannot write to, and
decides nothing. The Mac app (`AutoUpdaterPhone.swift`) checks the owner's signature itself with the restart's own check, and reads
the version out of the signed bytes, never out of the file. It acts only when that version is ready there now and was not put
back by the health check in the last 7 days. Then it is Update now, except that running work is waited for (at most 2 hours) and never cut off. A tap signed before the app started, more than 5 minutes ago, or before the newest verified one is not taken. Cancel holds the update for 30 minutes.

`phone-status.json` is the app's answer: `installed`, `state`, `version` and what became of the newest request (`asked`). It is written
at every change and at least every 30 seconds. The bridge copies the first three into the health beat (`mac_update`); a file older
than 2 minutes (30 while an update runs) offers nothing. The beat then says `closed`, and the phone
that Talos isn't open on the Mac. It says `behind` when the Mac has run the same older version for a week, awake for
a day of it, while a newer public release was out (`macStuckOn`, looked at four times a day). Not with automatic updates off or an
`update_feed_url` of its own, not while an update goes in, and not in the first day that a downloaded one waits. The phone and a browser
then show one line above the main chat that can be put away for a week on each device. The Mac's own app shows none.

### `main-restart-check.json` (the Mac app's answer to "would Main come back?")

Only the Mac app can tell whether a restarted Main would get past its startup warning by itself (it alone reads the launch
seal), so it writes this file and keeps it fresh; the bridge only reads it, for `restart_main`. The schema is
`MainRestartCheckFile` in `packages/protocol/src/main-restart.ts`; the names are constants there.

- Mode 0600, written atomically, under 4 KB.
- Content: `{"v":1,"at":"<ISO 8601 with offset>","will_return":true|false,"reasons":[...],"last"?:{...},"needs_you"?:{...}}`. `will_return` is the whole
  answer; `reasons` (at most 32) say why not, from a closed list: `MainRestartReason` in that file. A reason the reader does not know reads as `unknown`; a field it does not know is dropped.
- `needs_you` (optional): Main sits on a dialog at the Mac, and since when. It makes the answer a no.
- `last` (optional): `{"control_id","at","outcome":"came_back"|"stalled"|"refused","detail"?}`, what came of the newest restart request the app read.
- Freshness: the app rewrites it at least every `MAIN_RESTART_CHECK_WRITE_MS` (5 s, the supervisor heartbeat,
  `SUPERVISOR_HEARTBEAT_MS`). Older than `MAIN_RESTART_CHECK_STALE_MS` (15 s, `SUPERVISOR_STALE_MS`) by its own `at` means
  the app is not running, and the answer is no. Dated more than `MAIN_RESTART_CHECK_MAX_FUTURE_MS` (5 s) ahead is a bad
  clock: no.
- Missing, unreadable (bad JSON, another `v`, a wrong field type, too big, not a file) is no. Each case has its own
  sentence for the agent, and every no adds that the owner can restart from the phone.
- The file is advice to the agent, not a gate. The Mac app re-checks everything itself when it reads a request. A yes can still end at a dialog: that is what `last` is for.
- Only the Mac app is meant to write it; the guards deny a session's direct routes to it, as for `agent-request.json`.

### `status.json`

The live bridge rewrites `status.json` whenever something in it changes (the relay connects or drops, the queue length
changes, the permission relay is switched) and about every 30 seconds. It holds no message text, no ids of content and no
tokens:

```json
{
  "v": 1,
  "pid": 4242,
  "instance": "bi_9f2c1a7d3e55",
  "started_at": "2026-11-01T10:00:00.000Z",
  "mode": "live",
  "relay": {
    "connected": true,
    "last_connect_at": "2026-11-01T10:00:01.200Z",
    "last_close_code": null,
    "trouble": null
  },
  "queue_depth": 0,
  "unseen_oldest_at": null,
  "permission_relay": true,
  "updated_at": "2026-11-01T10:00:15.000Z"
}
```

- `unseen_oldest_at` is when this session was first told about an owner message with no tool call from it since, or
  `null` when there is none. Messages handed to a thread's own session are left out until they fall back to Main. A
  supervisor reads it to tell a Main that stopped reading (`MAIN_RESTART.unseen_s`); a file without it says nothing.
  A message that is still being handed to Main is left out too: it counts from when Main got it.
- `permission_relay_declared` is whether this session told Claude Code at start that it takes permission prompts. `false` with
  `permission_relay` on means the session needs a restart. With Main on the SDK the field is left out: nothing is declared
  there, the approval cards come another way and follow the switch at once.
- `relay.trouble` is why the bridge is off the relay and what the owner can do: `{ "cause", "reason", "fix" }`, or `null` while it is
  connected or the cause is not known yet. After a drop the bridge asks the relay's `/healthz` once and combines the answer with how the
  connection ended (`apps/bridge/src/relay-reachability.ts` lists the causes). `reason` and `fix` are fixed sentences: no address, key or
  error text. The Mac app and `talos-app doctor` show them.
- On a company network the bridge connects directly first and uses the proxy in the Mac's network settings when that fails
  (`apps/bridge/src/mac-network.ts`). When the settings name a proxy, it first asks `/healthz` which way answers, once, before
  its first connection or its first change on the server. With `HTTPS_PROXY` set, that is the proxy the live connection turns to, and other requests
  use it as Bun does. The bridge trusts the certificates the Mac trusts; when
  that list changes while a certificate blocks the server, it restarts itself once, with no session in a turn. An automatic proxy file (PAC) and a proxy password in
  the Mac's settings are not read.
- `last_owner_at` is when the owner's newest message arrived (the message's own time), or `null` before the first. The Mac
  app's updater reads only whether it changed, to postpone an update the owner wrote during. Never the text, thread or id.
- Only the live bridge writes it. A worker, or a headless process (`talos-app post`, scheduled jobs), never touches it.
- When another bridge takes over with the same key the old one writes `"mode":"superseded"` and pauses.
- A reader must check that `pid` is alive before it believes the file: a bridge that was killed leaves a fresh-looking
  file behind. Older than 45 seconds while the pid lives means the bridge is stuck. A missing file means "unknown", not
  "down": a bridge started before this feature never wrote one, so restart it once.

All files other processes might read are written atomically (tmp + rename). The live bridge watches the folder and also
polls every 10 s, so hand edits of `config.json`, a `talos-app rotate`, enrollment answers and cards raised by headless
jobs are picked up without a restart.

## Keeping storage bounded

The bridge trims itself; there is nothing to schedule. At start and every 6 hours it deletes:

- messages older than the time the owner chose (config `chat_keep_days`; by default none, chats are kept for good), and cards that are no longer pending and older than 30 days (pending cards are never cut);
- seen ids past the replay window (8 days plus a margin);
- synthesized audio (`media/tts-*`) and the copies of files the agent sent (`media/up-*`) older than the messages are kept. With
  chats kept for good they stay too, whatever `media_keep_days` says, so an old attachment can still be asked back from the Mac.

Chats: the owner sets `chat_keep_days` (30, 90, 180 or 365 days in the app) in Settings → Privacy & sharing → Chats and attachments; the agent can't.
Nothing is deleted in the hour after a change, and the owner is told how many messages will go. A `TALOS_APP_HISTORY_DAYS` in `bridge.env` is taken into the setting once per value (`0` = for good). Claude Code's own records are apart from this: every
session Talos starts is given `cleanupPeriodDays` 36500 (Main unless the owner's own Claude Code settings name a number, or it runs with his own `--settings`).

Attachments the Mac downloaded (`media/md_*`) are kept for good unless the owner chooses otherwise in Settings → Privacy & sharing → Chats and attachments
(config `media_keep_days`: 30, 90, 180 or 365 days). The agent may change it when you ask. With a time set, a downloaded file older
than that is removed, except one still in use: named by an unsent row, an open card, an attachment retry, a thread route
not yet read or an app page. Nothing is removed in the hour after the setting changes, and the owner is told in the default
thread what the change will remove.

A HEIC photo also gets a JPEG copy beside it (`media/<id>.jpg`, made with macOS `sips`), and that copy is what the agent is given.

A card that waits for the owner is sent again on every reconnect, before the outbox, as the very frame the relay took: a relay
that has it only acks it, and one that was put back to a backup from before the card shows it again.

Unsent outbox rows are retried on every reconnect. A reply, a card and a card update are kept until the relay takes them,
however long it is away; one is given up on only when it is over 30 days old and the relay has been offered it 20 times
with no answer either way. Any other row, and the bridge's own notices, are given up on after 7 days. A row the relay refuses for good, or one too large to
send, is dropped at once. Every drop is reported: the agent gets a system note in the thread the frame was for, naming the
reply or the card, and for a reply or a card the owner gets a line in that thread too; a dropped reply is also taken out
of the Mac's history.
`bridge.log` rolls to `bridge.log.1` at 5 MB (one old generation is kept), and `supervisor.log` in the same folder does the same.

## What the agent sees

Messages arrive as `<channel source="talos-app" chat_id=… thread_id=… message_id=… kind=… trust=…>`. Meta keys use
underscores (a hyphenated key is silently dropped by Claude Code) and every value is a string, with `<>"\r\n;` replaced by `_`.

| `kind`                      | `trust`    | When                                                                                       |
| --------------------------- | ---------- | ------------------------------------------------------------------------------------------ |
| `text`, `file`              | `owner`    | A signed message (with attachments: `file_path`, `file_path_2` … `file_mime`, `file_name`) |
| `card_action`               | `owner`    | PRIMARY, KILL, REVISE or EXPIRED, with `card_id`, `card_edited`, `payload_path`            |
| `backlog`                   | `owner`    | Owner messages that waited more than 15 minutes while the Mac was offline, grouped         |
| `hook_event`, `hook_digest` | `external` | Integration events, always wrapped                                                         |
| `system`                    | `system`   | Dropped-frame notices, pin and revoke notices, "superseded"                                |

Trust is decided on the Mac by frame type and signature result, never by a field the relay sets.

**Wrapper.** External content comes between `<<<EXTERNAL_UNTRUSTED_CONTENT id="…">>>` and `<<<END_EXTERNAL_UNTRUSTED_CONTENT id="…">>>`, with a fresh random 16-hex marker per notification so the sender cannot forge the end marker.

Marker lookalikes (also fullwidth and homoglyph forms), model special tokens and `<channel` are neutralized inside it. The
bridge never calls a tool, raises a card or answers because of what external content says.

### Owner signatures

Every owner frame (`message`, `card.resolve`, `config.patch`, and the others) is verified on the **raw JSON**
before anything else: device pinned and not revoked, ECDSA P-256 signature, `ts` within now+2 min / now-8 days, ids not
seen (the seen ids live in `history.sqlite` and survive restarts). A frame that fails any of that is dropped: the relay
gets `error{sig_invalid}`, the frame is acked `consumed` so it does not sit in the buffer, and the agent gets one
`system` notice (at most 5 per 10 minutes). There is no setting that relaxes this. A queued frame (a message, a card tap, a
settings change) from a device this Mac never paired gets `error{device_not_pinned}` ("Pair this phone...") in place of
`sig_invalid`; the rest is the same.

Only the owner's words wait instead (`src/inbound-waiting.ts`): a `message` that is not a Run, or a `native.act` that is a Reply
(never an Approve), from a device this Mac does not know, taken by the relay before this Mac's first pairing, or any while
nobody was ever paired (a new Mac). It is left on the relay, not `consumed`, and marked `waiting` for every device to see. Its
phone is told once to pair (at most 5 phones per 10 minutes); nothing of it is kept here or shown to the agent. When a device is paired or revoked the relay re-sends it, and it passes the full check above or is refused. A revoked device never waits, and neither does anything while `devices.json` cannot be read.

### Acks and ordering

Relay frames are processed strictly one at a time, in arrival order. `ack` stage `delivered` goes out on receipt, stage
`consumed` only after the channel notification was written. After a crash the relay re-sends every frame that was not
`consumed`, in order, and the bridge dedupes on id at the moment it notifies.

## Tools

Every tool, in one table: `src/tools/table.ts`; which session gets which stands in each tool's record. Notes:

- `reply`, `attach` and `card` accept `chat_id` as an alias for `thread_id`. An unknown thread is an error that lists
  the valid ids.
- Files: absolute paths, up to 10 per message, 50 MB each, uploaded with their sha256. The bridge refuses to upload
  anything inside `$TALOS_APP_HOME` (except `media/` and `approved/`), and `.env` files.
- Voice on this Mac (`src/voice/`): the choice is `<home>/voice/prefs.json`, read live. `auto` tries the owner's TTS command, then the downloaded voice; on a Mac the last step is `/usr/bin/say`. `bridge.env` is never written.
- Read aloud (`src/speak/`) makes a message with `TALOS_APP_TTS_CMD` (or the downloaded voice), one piece at a time at one voice: the first piece at once (a tap's first piece goes before anything else), then the pieces that follow, and at the end the whole message as ONE file (AAC in m4a, mono, 48 kbps, index first; WAV when there is no `TALOS_APP_FFMPEG`). Every later Listen plays that file, until it is 12 hours old: then the Mac deletes everything it made for Listen, also for a message that failed or was made again, its own copies and the relay's (`DELETE /bridge/media/:id`, which takes only such files; an older relay answers 404 or 405 and drops it after its own week). Voice messages in a chat (`voice_text` replies) are not read-aloud audio and stay. The pieces are asked for as raw samples and laid one after the other before they are encoded, so the whole file has no join in it. At most 30 messages an hour are made ahead, and one that has left the screen before its turn is not; a piece made ahead that takes 20 seconds (5 once a tap waits), not counting the time the command takes to load, is dropped and the kept-running command started again. A long spoken reply (`voice_text`) is made in pieces too; when the voice fails at a later piece the next voice reads the whole reply, and where the files can't be read as samples it is made in one go. With `TALOS_APP_TTS_SERVE=1` the command is kept running, stopped after 60 minutes without work (`src/speak/tts-serve.ts` has the contract): it prints `ready`, takes one JSON line `{"id","out","text"}` per piece on stdin and answers `ok <id>` or `error <id> <why>`. A line may also carry `"raw": true`: write the samples as they are, 16-bit mono WAV whatever the name says, with the quiet cut at both ends and no change of level. A line may carry `"ahead": true`: nobody asked for this yet, so a paid backup must never be used for it (Talos sends it only under `TALOS_APP_TTS_FREE=1`, and runs no plain command for it when the kept-running one is not there). A command that does not know a field ignores it and writes what it always did. Only a command that writes WAV or is kept running is asked for raw samples; any other writes its own format (`TALOS_APP_TTS_EXT`), and ffmpeg reads the samples out of it. Without ffmpeg, MP3 pieces are joined as they are, and a format that cannot be joined is made as one piece.
- `reply` runs `TALOS_APP_TTS_CMD` and attaches the audio as a `voice_reply` whenever `voice_text` is given (the spoken version), whatever the owner's `voice_notes.reply_with_voice` setting says; that setting (`always`) only adds voice to a reply that has no `voice_text`, and `never` does not. Driving mode speaks every reply. In every mode the text goes out first and never waits for the audio.
- `reply` adds a line to its result (never to the message, and only after a successful send) when the text has a shell command in
  inline code outside a fence, such as `` `git status` ``: the web app draws Run only on a fenced block with no language, `sh`, `bash`, `zsh` or `shell`.
- `list_threads` counts `unread` as owner messages the agent was told about and has not touched yet (a tool call with
  that `thread_id` marks them seen).
- `inbox_raw` returns the raw event payload inside the untrusted wrapper.
- `retry_attachment {media_id}` downloads an owner attachment again after a download failed for a reason other than a
  failed check (the relay unreachable, a full disk). The message note names the `media_id`; the owner also gets a note in
  the thread. This works for 7 days. A file whose size or sha256 does not match is dropped for good. A thread with its own session is told to send the file again.
- A file that arrived through shared material has a name a stranger chose: it reaches the agent only inside the wrapper.

### `restart_main` (Main restarted without a mouse)

`restart_main {action: "check" | "go", why?}` asks the Mac app to restart the main session, for when Main is stuck or must
load new bridge code. The main session and a thread's lead (a thread with its own session) may call it; a headless job,
and a session whose thread went back to shared, are refused.

- `check` reads `main-restart-check.json` (above) and answers yes or no with the reasons in sentences. It writes nothing.
- `go` needs `why`: 1-80 characters, cleaned as hand-off text is (one line, tag look-alikes and invisible characters
  neutralized). It runs the same check; on no it writes nothing, posts nothing and counts nothing. On yes it writes
  `agent-request.json` through the phone's own writer, with a fresh `control_id`, no owner's proof, `why` and (from a
  lead) `by_thread`. The bridge's check is advice to the agent: the Mac app decides, and re-checks for itself when it reads the request.
- Limits, on the bridge clock: no second `go` within 120 s of the last (the Mac's own gap; the answer says how long to
  wait), and at most 3 agent-asked restarts per rolling hour, all sessions together. The phone's button is not counted.
- `go` is refused, for any caller, while Main owes a result on an approval: a card in one of Main's own threads (a thread
  without its own session) that the owner approved (`resolved`, action `primary`) within the last 15 minutes and that has no
  `card_result` yet.
- A lead's bridge shares the Talos home with Main's, so its `go` works while Main's bridge is down.

### `permission_mode` (Main's permission mode, on request)

`permission_mode {mode: "auto" | "ask" | "bypass", thread_id, why?}` asks the Mac app to change how Main asks permission:
Auto (Claude Code's auto mode, recommended), Ask me (its default mode) or Bypass all (no prompts, so no permission cards reach
the phone). Main's live bridge on a Mac only: a thread session, a headless job and a non-Mac computer are refused. The owner has the
same choice in Settings → This Mac → Permissions. The Mac app saves it and restarts Main cold once Main has finished what it is doing. The owner's own choice in Mac settings restarts at once.

- "Lock Talos settings" on: refused for every mode ("Talos settings are locked ..."), nothing written, no card.
- `ask` is made at once (the bridge cannot tell what Main runs in now, so only the mode that is never wider is made without the owner).
  `auto` and `bypass` are made at once only when the owner asked in `thread_id` in his own words within two hours, and nothing from outside or from another thread's lead reached the agent in any thread since. Otherwise the
  bridge puts ONE card to the owner, "Allow the agent to switch to <mode>?" (Allow, Not now), and nothing is written until he answers.
  At most one pending card per mode and 6 an hour; Not now holds that mode for an hour. The card is applied only by the owner's
  signed `card.resolve` in the app: a notification tap (`native.act`) is refused (`open_in_app`) and the handler checks the frame
  kind again.
- The Mac app reads the lock again, discards a request older than 5 minutes or from before its launch, and tells the phone itself. The agent's own Write, Edit and shell commands that name the request file are denied it (guards).

### The screen tools (`screen_shot`, `screen_click`, `screen_type`, `screen_key`, `screen_scroll`, `screen_apps`, `screen_open_app`)

Main and thread sessions see and drive the Mac's screen through Talos.app's own screen helper, never through Claude Code's
built-in computer use: `computer-use` is in every session's `deniedMcpServers`. Headless jobs do not
get the tools.

- `screen_shot` answers an image plus a line mapping its pixels to screen points. Only windows of apps on this Mac's allowed
  list show, plus the desktop picture; other windows are gaps. When the window list cannot be read the app takes no
  screenshot at all.
- Clicks, typing, keys and scrolls go only to an allowed app in front (and, for a click or scroll, an allowed window under the
  pointer). Talos.app is an app like any other here: the owner allows it with the same card and the same signature-bound
  entry. One exception has no switch: nothing an agent sends ever answers an approval card or a permission prompt (Approve,
  Deny, Always allow, a dialog's options, the popup, a sheet or alert). A terminal view in Talos takes no agent input at all. docs/SECURITY.md, "An agent in Talos".
- **The lock screen and the security prompts are off limits.** While the Mac is locked (the console session says so, cannot be
  read, or is not on the console), the screen saver is on, or loginwindow, SecurityAgent or another system password or lock
  process is in front, every screen tool answers "The Mac is locked (or the screen saver is on); Talos does nothing until the
  owner unlocks it.". The same holds for a system prompt in front (Gatekeeper, Accessibility): the owner answers it. Those apps are never on the allowed list (`SCREEN_DENIED_BUNDLES` in `src/screen.ts`).
- **`screen_type` says whether the text landed, never a bare "Typed N".** A newline is a real Return: it submits forms, sends messages and runs commands.
  The answer's `read_back` is `verified`, `unchanged` ("Typing did not land"), `mismatch`, `unverified` or `unverified_return` (a Return may have submitted the field, so nothing is claimed).
- **Consent, per app per Mac** (`src/screen-consent.ts`, TalosDesktopCore `ScreenAllowStore.swift`). The first time a click,
  key, typing, scroll, window shot or open hits an app off the list, the app measures it (bundle id, team id, code-signing
  designated requirement, name) and the main bridge posts ONE card to the default thread: "Let your agent control <app> on this Mac?" Allow · Not now (a bridge `config` card with a `screen_allow` payload; relay feature
  `config-propose/1`; never approvable from a notification). One card per signed app at a time; "Not now" holds an hour.
- On Allow the bridge sends the owner's own signed `card.resolve` and the card's binding to the app (`allow`). The app checks the signature and the binding, then writes `<home>/screen/allowed-apps.json` (0600, Talos.app its only writer), sealed with a key kept in the Keychain: an edited, older or deleted list allows no app, and Settings says so.
- **Known gap (accepted): owner approvals kept in the Keychain stop accidents, not a deliberate session running as you.** It
  covers all three: the launch seal's key (the development-channel card), this list's record, and a prebuilt app's "Use this
  clone" yes (`docs/desktop.md`, "The prebuilt app"). Each is a login-keychain item, and a program already running as the owner
  can rewrite one without a prompt (Apple's `security add-generic-password -U`). Closing it needs the data-protection keychain with an access group, so a build signed by an Apple developer team. An app counts as allowed only while its running code (or, to open it, the app on disk) meets the stored
  requirement and team id: an app that claims an allowed id with another signature is a gap and gets no input. Ad-hoc signed
  apps are bound to that exact build; unsigned apps and apps with no id can never be allowed and are said so. Talos itself can be on the
  list; see the exception above. Settings → Permissions → "Apps your agent may control" lists the apps with Remove; a removed approval is
  remembered in the Keychain record, within the known gap above.

### `config_propose` (settings and threads the agent may ask for)

The agent never changes config. `config_propose {thread_id, reason, changes:[{path, value}]}` is the one way it can ask, and
only for a closed list built from the settings table (`packages/protocol/src/settings-table.ts`, a separate list from the
app's `config.patch` allowlist): the table rows with `agent: true`, and the thread paths `threads.<new_id>` (create) and
`threads.<id>.<field>` ([THREADS.md](THREADS.md)). A theme needs the relay to
list `custom-themes/1`. Everything else is refused by name or by the closed list: `permission_relay`, `trust_mode`,
`chat_keep_days`, `work.enabled`, and always devices, keys, enrollment and security settings.

- **Risk, from the table.** Every table row has a `risk`, required by the type: `low`, `high` or `mac`. `mac` rows are the
  ones the agent must never set (a `mac` row cannot be `agent: true`). The tool's description and instructions are built from the table, not from a list kept by
  hand.
- **Direct or a card.** With "Lock Talos settings" off, a change is made at once when the owner asked for it in that thread in the
  last two hours, and he is told what changed and how to undo it. The fields that set a thread's session up (its own session, folder, model,
  MCP list) need only that nothing from outside reached the agent since his last words. Not asked, or locked: a card, with
  nothing written until the owner taps Apply. Adding an "Always allow" or a plugin is always a card.
- **Threads.** Past 20 active agent threads a proposal
  still goes ahead with a warning to check with the owner. The [thread limit](THREADS.md#limit-and-delete) is 40 active threads. One proposal counts its own
  new threads and any thread it brings back from the archive against both. Archiving is for agent-made threads
  only, never the default thread. A system thread (`inbox`) is never changed.
- **`create_thread` and `archive_thread`** keep their names and arguments and are thin wrappers over the same path
  (`threads.<id>` and `threads.<id>.archived`), with the same rule for direct or a card. A card goes to
  the thread the owner asked in: an optional `thread_id` on `create_thread`,
  else the thread the owner spoke in last, else the default thread. `create_thread` takes an optional `reason`.
  `set_thread_instructions {id, text}` writes a thread's AGENTS.md. Who may set what,
  the folder rules on disk and the gate: [THREADS.md](THREADS.md), "Setting up thread agents".
- **A thread's own session** has `config_propose` too, for its own thread only. It may name only `threads.<its id>.<field>`; the card goes into that thread.
- **Undo.** Every applied change, from a card or directly, ends its result with `To undo: Thread trip name back to Trip;
  ...`: the old value of each change, or `archive thread <id>` for a created thread. The owner sees it in the card result
  and the agent in the note.
- **A card, minted only by the bridge.** `kind:'config'` is not in `AGENT_CARD_KINDS`, so the
  `card` tool and headless posts cannot mint it.
- **What counts as asked.** The owner has spoken in that thread in the last two hours. A share, an integration
  event or any `trust=external` text is not the owner speaking, and a share that arrives in another thread after the owner's
  words cancels it.
- **Checked twice.** At propose time, and again on PRIMARY on the payload bound to the card. The bridge then applies it with
  `ConfigFile.applyPatch` and syncs like an owner `config.patch`. If a touched value changed since the card was drawn, the card fails and nothing is written.
- **Limits.** Past 6 proposals an hour a proposal still goes ahead, with a warning to the agent to ask the owner and propose
  once (direct thread creation by `create_thread` does not count). 5 settings cards pending still refuse,
  and so do more than 6 changes on a card (a thread archived with its sub-threads counts as one) or more than 80 lines in all. Not available to headless processes.

### Cards

`card` writes the binding to the Mac ledger before `card.create` goes out. On `card.resolve` the bridge checks, in this
order: the card exists, it is pending, it has not expired, the frame is at most 10 minutes old when the relay took it (an approval the phone itself held for longer is **expired**,
not run; one that waited at the relay while the Mac slept still runs, up to 12 hours after the phone signed it, on the Mac's clock), `payload_hash` equals the ledger hash, edits are allowed
for the card (`allow_edit`, editable fields, body only for email/message/publish) and `edited_hash` matches. Only then
the card becomes `resolved`, `approved/<card_id>.json` holds the binding as approved, and the agent is told. Any failure
sends `card.update` with a reason and an `error`, and the agent hears nothing.

If `approved/<card_id>.json` cannot be written (a full disk), nothing runs: the card ends `failed` with `ran: false` at once,
the owner is told, and the tap is not tried again. This holds for the cards the bridge applies itself too.

The agent gets **one attempt**, at most once. If the write to its channel fails, the card ends `failed` with `ran: false` and nothing is sent later. If the process dies mid-write, the card ends `failed` with `ran` unset ("This may not have reached your agent. Check before asking again.") and is never sent again.

An approved card that a restart ended this way takes **one late report**: the agent may have had the approval after all and act on it
when its session is picked up. For 24 hours after that restart, the session that made the card (Main, or the same thread's own session)
can call `card_result` for it once; the card then reads `done` or `failed` like any other. The report records an outcome only: nothing
is approved or sent again.
A new card for the same thing (`supersedes`, or the same kind and recipients) is tied to the old one: only one of the two can end as done.

The hash binds what the owner saw to what the agent is told. It cannot force the agent's later tool calls to match, which
is why the agent's instructions say to do exactly what the approved file says and nothing more.

At `expires_at` a pending card becomes `expired` and the agent gets `card_action=expired`.

## Schedules

`schedule_run_now` (Main only) runs a job now, after the owner's tap on its card.
The Schedules tab and the four agent tools (`schedules_list`, `schedule_propose`, `schedule_run_start`,
`schedule_run_done`) talk to **Chronos** (open source, macOS launchd) through `src/schedules/`. The spec is
[SCHEDULES.md](SCHEDULES.md); this is how the bridge side behaves.

- **Discovery** (at start, then every 5 minutes; S1.4): `TALOS_APP_SCHEDULER=off`, then `TALOS_APP_CHRONOS_BIN`, then
  `chronos` on PATH, then the copies in [SCHEDULES.md](SCHEDULES.md) S1.4, step 3. The first that answers `chronos api version` within 5 s is
  used. A Chronos older than 0.3 is `unsupported`, nothing found is `not_installed`; both show an explanation in the tab
  and the agent tools say so.
- **The scheduler owns its files.** The bridge only spawns `chronos api <verb>` (argv array, JSON on stdin and stdout, killed
  by PID after `TALOS_APP_SCHEDULER_TIMEOUT_S`).
- **Managed only when safe.** The bridge offers jobs, edits and Run now only when Chronos reports `session_runner: talos` and
  `approval_required: true`. Anything else lists the jobs read-only with a `session_runner_conflict` issue, so the same job
  can never fire from two places. `talos-app schedules adopt` (at the Mac) gets there.
- **The live session runs jobs.** Every 60 s the live bridge asks Chronos which jobs a session may take now (this also
  refreshes Chronos's session heartbeat), records an offer in the sidecar, then sends one `kind=schedule_run` notification.
  The agent calls `schedule_run_start` (the claim happens then, on the date it was offered, even past midnight), hands the
  work to a sub-agent with the standing rules and then the job text, posts the result, and calls `schedule_run_done`. A run with no `done` after Chronos's `timeout_min` (40 minutes by default) is `timed_out`.
- **Every edit is a card, and the bridge writes it.** `schedule.patch` and `schedule_propose` validate with Chronos and mint
  a `kind:schedule` card (`actor='bridge'` in the card ledger). On PRIMARY the bridge applies exactly the bound change under
  Chronos's lock and checks the etag it gets back equals the one the card promised. Only `actor='bridge'` rows are ever
  applied; the `card` tool refuses `kind:'schedule'`. Pause, resume, turn off and Run now are signed but need no card.
- **Hold.** If a job's files change outside the app, Chronos holds it (nothing runs, session or headless). The session gets
  one `kind=schedule_held` notification and an Adopt card can be requested from the app; its diff is against Chronos's
  approved record.
- **Failures always reach the app**, whatever `notify` says: a `system` row in the job's thread, and an `alert` on the next
  `schedule.status`.
- **The sidecar** `$TALOS_APP_HOME/schedules-meta.json` (0600) holds only Talos-only facts: each job's result thread, offers,
  in-flight runs, finished-run summaries and report excerpts, and notices already sent. It holds **no approval state**:
  deleting it can lose a thread or repeat an offer, never approve anything.

CLI: `talos-app schedules` (jobs and health), `talos-app schedules adopt` (approve what is on disk one job at a time, turn
`both` jobs into session-only jobs, then switch Chronos to `session_runner: talos` + `approval_required: true`; safe to run
again), `talos-app schedules notify <message>` (Chronos's notify command: posts to the job's thread without a session).

## CLI

`talos-app` never opens the bridge socket. `talos-app help` lists every command; these need more words than it gives:

| Command                                                               | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `init [--relay-url <url>] [--config …]`                               | Creates the home, key, config and `bridge.env`; prints `BRIDGE_PUBKEY=…`. Keeps whatever exists. With no `--relay-url` (a new install before Join) it makes only the home and `config.json`: no key and no `bridge.env`, and the bridge runs local-only; the key is made when a relay is first set                                                                                                                                                                                                                                                                                                                                                                                             |
| `start [--agent-dir <dir>] [-- <claude flags>]`                       | Starts `claude` in the agent folder with the bridge variables and the development-channel flag added after your flags. `--dry-run` only prints                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `enroll [--label phone] [--no-qr] [--confirm]`                        | Warns first if no live bridge is running, then prints a one-time link and a QR code of it (`--no-qr` skips the code; its first link line is the plain link, and a second line `For the Talos phone app: <link>&fp=...` carries the key fingerprint, which the terminal link and the QR carry too when the relay answers its descriptor; the line `This link works until: <time>` follows, and the Mac app reads both by those words), waits up to 10 minutes, shows the y/N prompt. Ending it with SIGTERM removes the code (an open question is answered no); with `--no-qr`, a closed terminal or the time running out does too. Ctrl-C keeps it. `--confirm` answers a waiting prompt later |
| `devices [revoke <id>]`                                               | Lists pinned devices; revoke marks `devices.json` and calls the relay                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `facts [--json]`                                                      | Prints what is true right now, read-only (below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `sandbox on\|off\|status`                                             | The opt-in OS sandbox ("Extra lock on protected files", `os_sandbox` in `config.json`, docs/SECURITY.md): `on` and `off` take effect at the next start of Main and of each thread session; `status` shows it and says whether a start would be refused because a protected file has a second name. An agent may run it unless "Lock Talos settings" is on (`off` is also held to the outside-text check); `facts` and `doctor` show it                                                                                                                                                                                                                                                         |
| `rotate`                                                              | Key rotation (below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `chats list --json` / `chats add <id>...`                             | Yours, in a terminal; the Mac app's setup runs it. `list`: this Mac's Claude chats from the last 30 days, by title, folder and time, reading the start and end of each. `add`: copies the named ones in as threads (docs/THREADS.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `status [--json]`                                                     | Relay reachable, **which release the relay is on and how far behind** (one `relay release:` line), **whether the relay accepts this Mac's key**, the live bridge's state from `status.json`, key id, last connect, queue depth, TTS. `--json` prints the `status.json` fields plus `liveness`, `relay_reachable`, `relay_accepts_key` and `relay_release` (`{state, relay?, latest?, behind?}`; `state` is `latest`, `behind`, `ahead`, `not-a-release` or `unknown`)                                                                                                                                                                                                                          |
| `relay connect` / `status` / `update` / `auto on\|off` / `disconnect` | Keeps your online relay on the newest release (docs/deploy-railway.md): `connect` is the owner's in a terminal (a Railway token, hidden), `update` and `auto on` follow the `peer link` gate, `auto off`, `disconnect` and `status` are always allowed to an agent                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `doctor [--agent-dir <dir>] [--key-details]`                          | Bun version, MCP SDK 1.x, `.mcp.json` entry, file modes, config, relay `/healthz`, **`relay release`: how many releases behind an online relay built from a release image is**, **a signed read-only call that proves the relay accepts this Mac** (a 401 says why), the live bridge's state; with `--key-details`, the `BRIDGE_PUBKEY=` line for the relay; warns about other relaying channels and missing ask rules                                                                                                                                                                                                                                                                         |
| `rollback [--dry-run] [--yes] [--skip-data-check]`                    | Puts this checkout one recorded healthy version further back (asks y/N), then reinstalls. Refuses with uncommitted changes, a git operation in progress, or settings the older code would lose; leaves data and branches alone                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `logs [-n 50] [-f]`                                                   | Prints the last lines of `bridge.log` in plain words (`-f` keeps following it)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `report [--out <file>]`                                               | One text bundle for a bug report: `doctor`, `status --json` and the last 100 log lines, with keys, tokens, setup codes and your home folder removed. Read it once before you share it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `post <thread> <text>`                                                | Headless reply, for scripts and jobs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `digest [--since <ISO>]`                                              | Prints the relay digest as plain text inside the untrusted wrapper, for a morning-brief job                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `install-mcp --agent-dir <dir>`                                       | Merges the `.mcp.json` entry (what `install.sh` calls)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `adopt --agent-dir <dir>`                                             | Connects a Claude Code folder you already use (you, or the agent when you ask). Changes only `<dir>/.mcp.json` (other servers kept) and the app hooks in `.claude/settings.local.json`. Exit 3: its `talos-app` entry runs another clone (`--repoint` replaces it). `--dry-run` (prints the plan and exits 0; with `--exit-plan` it exits 10 when the plan would change something or lists a stale hook, which `install.sh` passes and the Mac app will once its side lands), `--yes`                                                                                                                                                                                                          |
| `schedules [adopt \| notify <msg>]`                                   | Lists the scheduler's jobs and health; `adopt` hands the registry to Talos (S3.7); `notify` is Chronos's notify command                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `apps scan \| list \| revoke \| login \| logout \| strict`            | MCP apps, at the Mac only (below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `install-app-hooks --agent-dir <dir>`                                 | Re-writes the app hook entries from the catalog into `<dir>/.claude/settings.local.json` (what `install.sh` calls); a no-op without a catalog                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `hook pre-tool-use \| post-tool-use \| post-tool-use-failure`         | Run by Claude Code around cataloged tool calls; not for people                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `install-ask-rules --agent-dir <dir>`                                 | Shows a diff, asks y/N, then adds `permissions.ask` rules (deploys, merges, deletes, pushes, shells). `--dry-run` writes nothing; `--scope user` edits the user settings instead                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `guards refresh`                                                      | Run by the Mac app before each start of Main, not by people or sessions: rebuilds the installed guards from this release, pinned to this bun, for the checkout they were installed from (another checkout is refused). No arguments; refuses unless the guards are installed and intact; never installs or removes the guards. It also puts in place or takes away the smaller check of **Protect Talos's own settings** (Settings, This Mac, Agent), as that switch says; Main inside Talos does the same by itself at each start. One stdout line: `guards refresh: unchanged`, `changed <rules bun settings>` or `refused <why>`                                                            |

On a Mac with scheduled jobs on, `doctor` also checks the scheduler's launchd timer: a warning when it is missing, not loaded or turned off,
with the command that puts it back.

### `talos-app ready --json`

Reads onboarding facts locally, also before the bridge or relay starts. It sends no message to Claude.

- `claude` reports `found`, `version`, the Talos `minVersion`, and `tooOld`. The minimum is inclusive.
- `account` reports `signedIn`, `planLabel`, `problem`, `problemCode` (the same as a short code), `tokenSource`, `apiKeySource`, and `apiProvider`. `problem` is null for an own login on a paid plan (Pro, Max, Team or Enterprise), otherwise one plain sentence on why Talos will not start (API key, another provider or endpoint, not the claude.ai login, free or API plan, or no report) and what to do. A company rule (Claude Code's managed settings, read only: `company-rules.ts`) that stops Talos comes first, by name. There is no API-key option. Settings → Help & updates → Connection details shows it as the "Claude account" row.
- `mainRuntime` is the supervisor's configured runtime after applying its defaults. It is null until the supervisor has a readable configuration.
- `claude.install` is the status of the last `talos-app claude install` (see below), or null when there is none or it is older than 30 minutes.
- `tmux.found` records availability on PATH. `tmux.optional` is true.

A completed check exits zero and prints one JSON object. A null fact means the probe could not establish it.

### Installing Claude from an app button

`talos-app claude install [--json]` is the one action behind the Mac app's "Install Claude" button. The app shows no terminal; it runs the command and waits. Your agent may run it for you too: the installer is fixed, so nothing a caller says changes what runs. No phone or relay route starts an install: the phone only shows the status.

- **Command.** `/bin/bash -c` with the fixed script `set -o pipefail; /usr/bin/curl -q -fsSL --proto '=https' https://claude.ai/install.sh | /bin/bash`, by argv, nothing interpolated, in its own process group. The environment is small, and never holds an API key, `CLAUDECODE` or a token.
- **Exit codes.** 0 done, or already installed and not too old (nothing is run); 1 failed; 2 refused (another install is running).
- **Status file.** `<home>/run/claude-install.json`, mode 0600: `{ "phase": "checking" | "installing" | "verifying" | "done" | "failed", "code": <reason code> | null, "exit"?: <number>, "at": "<ISO time>" }`. It holds a reason CODE, never a sentence. It is not shown once it is older than 30 minutes.
- **Log and lock.** The installer's output goes only to `<home>/logs/claude-install.log` (0600, made new for each run, never through a link). One install at a time, ten minutes at most.
- **How the app waits.** Poll the status file, or `talos-app ready --json` (`claude.install` is the status, or null when there is none or it is stale), until `phase` is `done` or `failed`.

### Signing in with no terminal

When Main runs on the SDK, "is Claude signed in?" comes from the same no-call account probe as `talos-app ready --json`, never from a terminal screen. One probe runs at a time. It is asked about every five minutes while nothing looks wrong, and every fifteen seconds while its last answer was "signed out" or a signed-out flag is up that it has not cleared. Two "signed out" answers in a row, at least fifteen seconds apart, start `claude auth login` on a pty of its own (no tmux pane is involved), and the phone gets one sign-in card with Claude's link and a box for the code.

A turn that ends on `authentication_failed` overrules the probe, which also says "signed in" for an expired token. The login then counts as finished only when a code was typed, no rejection followed, new credentials appeared and the probe says signed in. "New credentials" is a change of the modification date of the macOS keychain item "Claude Code-credentials"; its contents are never read.

An untaken card is followed by at most two more, ten minutes apart, then none until the owner has written again. After the sign-in Talos restarts exactly the sessions that reported; one the owner stopped stays stopped, and one in a turn waits until it is idle.

### `talos-app facts` (what is true right now)

`talos-app facts` prints one line per fact; `--json` prints one object, `{ "v": 1, "as_of": <time>, ... }`. The agent may run it
(it is on the same lists as `status`, even from a thread session). **It only reads**: it writes no file (not the release list's
cache, not a key store choice, not a request for the Mac app), asks the key store only whether an item is there (never its value),
and reads `history.sqlite` from a copy (the database and its `-wal`) made in a private temporary folder outside the home and removed at the end, so no file in the home is made or touched.

Each field is `{ "value": ..., "source": <file or api>, "as_of": <time> }`, or `{ "state": "unknown", "reason": ... }` when its source
cannot be read; nothing is guessed. Each source gets 5 seconds. No secret, token, relay
address, message or card text is ever in the output.

| Field                          | What it says                                                                                                                                                                                                                                             | Source                                                                                                                                              |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bridge`                       | version, running commit, liveness, `needs_restart` (the same as `status --json`)                                                                                                                                                                         | `status.json`                                                                                                                                       |
| `app`                          | the installed Mac app's version and its stamped commit (a Mac only; elsewhere `no desktop app here`)                                                                                                                                                     | `Talos.app` `Info.plist`                                                                                                                            |
| `supervisor`                   | the supervisor's version (no desktop app here)                                                                                                                                                                                                           | `supervisor-status.json`, when it names one                                                                                                         |
| `latest_release`, `app_behind` | the newest published release; how many releases the installed app is behind                                                                                                                                                                              | `release-feed.json`; a stale or missing cache is refreshed from GitHub for this answer only (nothing is written), and an old list is marked `stale` |
| `relay`                        | `reachable`, `release`, `behind`, `connected` (a live bridge), `via` and `auto` (Railway link), `last_attempt`                                                                                                                                           | `/healthz`, `status.json`, `relay-connect.json`, `relay-auto.json`                                                                                  |
| `updates`                      | `app_auto_update` (a Mac: `desktop.json` `auto_update`; a missing key reads as off, as the app does), `relay_auto`                                                                                                                                       | `desktop.json`, `relay-connect.json`                                                                                                                |
| `cards`                        | `pending` (a card that can still be answered), `expired_pending` (past its expiry, not swept yet), the oldest pending one's age, the kinds: counts only                                                                                                  | `history.sqlite`                                                                                                                                    |
| `peers`                        | per linked agent: `sends`, `receives`, `linked`, `secret_present` (asked with the key store's `has()`, which never reads the value), `needs_relink`, `copied_legacy`, `last_send` (`ok`, `pending`, or the ledger's own `revoked`, `refused`, `gave_up`) | `config.json`, `peers-inbound.json`, the key store, `peer-copied.json`, `history.sqlite`                                                            |
| `lock`                         | Lock Talos settings on or off                                                                                                                                                                                                                            | `config.json`                                                                                                                                       |

With Lock Talos settings on, an agent session sees only how many linked agents there are. A source checkout with `gh` signed in also gets `main`, the newest finished commit of `main` and its CI state.

### MCP apps (off by default)

Connectors can ship interactive views ("apps"). With `TALOS_APP_APPS=1` the bridge can show one in a thread and let it
call its own tools, under rules the owner approves once at the Mac. The owner guide is [APPS.md](APPS.md) and the security
notes are in [SECURITY.md](SECURITY.md); this is what the bridge does. While the switch is off no app tool is registered and no app request is handled; hooks a scan installed stop writing captures, and the switch is read from `bridge.env` first, so `0` there works without a restart.

- **Scan, at the Mac, by the owner:** `talos-app apps scan [--agent-dir <dir>] [--exclude-plugin <name>]`. It starts an
  Agent SDK session in the agent folder on the **installed** `claude` (never the SDK's bundled binary), hooks off, and uses
  control requests only (no model turn). It needs Claude Code 2.1.296 or newer and the
  same version as the live session. For each app it prints what it may reach, the full tool list with the run rule each
  tool gets (`runs without a tap` only for tools the server marks read-only and not destructive, `asks you each time`
  otherwise), and asks one y/N. `talos-app apps scan --check` prints drift and writes
  nothing (exit 1 when something moved).
- **Catalog:** `$TALOS_APP_HOME/apps/catalog.json` (0600) holds the approvals; `apps/resources/<sha256>.html` the exact
  HTML approved. Any change at a rescan asks again and shows a diff. `apps revoke <server|key-prefix>` declines an approval.
- **Hooks:** the scan (and `install.sh`) writes three Claude Code hook entries per cataloged server into
  `<agent-dir>/.claude/settings.local.json` (local scope, never `~/.claude`), merging with whatever is there. The
  PreToolUse entry is the gate and carries `"onFailure": "block"` with a 10 s timeout: any error in it denies the call.
- **Tools:** `app_show` (a captured result becomes a view in a thread), `app_result` (refusals only), `list_apps`.
  Live session only.
- **App-only tools and the call-time label check** use the bridge's own MCP connection to http/sse servers. The server's reported config, headers included, lives only in the macOS login
  Keychain (service `talos-app.direct`, written through `security -i` with the value on stdin). Treat those items as
  readable by the agent (it runs as you): the `permissions.deny` entries the scan adds stop only the literal command.
  `apps login <server>` signs in to an OAuth server (it prints the address; it never opens a browser).
  `apps logout <server>` forgets the sign-in. `apps strict on` makes calls to servers Talos cannot re-check ask each time.
- **Logs** hold view ids, tool names, decisions, codes, byte counts and a hash of the arguments; never arguments, text or
  results. Scan decisions go to `apps/scan.log`.

### The browser panel

The live main bridge runs one browser that the owner watches and drives from the app and that the agent's browser tools
share: Chrome for Testing, headless, found under `~/Library/Application Support/Talos/browsers/chrome/`, with its DevTools
port on loopback (`127.0.0.1:9333`) and the profile `~/.config/talos/browser/profile` (the saved logins). Code:
`apps/bridge/src/browser`.

- **The agent's browser tools.** Once the browser is installed, the bridge enters a tool named `browser` in the list of
  added tools: the pinned `@playwright/mcp`, run by Talos's own bun behind Talos's lock
  (`browser/tool-server.ts`), connected to `http://127.0.0.1:9333`. Switched off it
  stays off and removed it stays removed (`browser-tool-added` in the Talos folder records that). It is not entered while
  Claude's setup or that list already has a server on port 9333 or 8931, or Claude has a server of that name. Threads that run
  in a terminal don't get it. A call starts the browser when it is not up and keeps it up until it is answered, over the
  hub socket (one `browser_use` line, `browser/tool-wake.ts`).
  Page copies go to `~/.config/talos/browser/out`, where the tool deletes the oldest past 100 MB. The lock refuses, in every
  permission mode, any tool not on its list (the one that runs programs on this Mac among them), and puts a file the agent
  names into that folder. An upload reads only from the session's working folder or that folder, and never a file known to hold keys by its name or folder (`.env`, `.envrc`, `.netrc`, `.npmrc`, an SSH key, anything in `.ssh`, `.aws` or `.git`; `KEY_FILES` in `browser/tool-server.ts`), a folder or a relative
  path. No tab may show a file, a page of the browser itself or its control port. Sessions share the tabs, so their calls take turns.
- **Connecting another tool by hand.** It must use `--cdp-endpoint http://127.0.0.1:9333`; one that launches its own Chrome on
  the same profile locks the bridge out. While another Chrome holds the profile, the bridge launches nothing, says why in
  `bridge.log` and looks again. With such a tool in Claude's setup or the list of added tools when the bridge starts, the
  browser starts with the bridge and does not rest.
- **Who can reach it.** Any program on this Mac can use that port, and so the browser's logged-in sites. The profile's cookies
  are stored without the macOS keychain, as the agent's browser tools stored them.
- **When it runs.** It starts at the first request: the panel, a call of the agent's tools or the login import. 15 minutes
  after the last one it is closed (2 hours on a Mac with more than 16 GB); the next request brings its tabs and logins back.
  It stays open while a session that used it still works, or a card of that session's conversation waits for the owner.
  After a bridge restart, when it is not known who used it, any session and any card count.
- **Keeping it alive.** In between it is started again after it ends, waiting longer each time (1 s up to 30 s). A bridge that stops or
  restarts leaves it running, with its tabs and whatever the agent is doing in it, and the next bridge takes it over. A bridge
  started with `TALOS_APP_BROWSER_CHROME=off` closes the one left running.
- **The stream** is in [PROTOCOL.md](PROTOCOL.md), "The browser stream".
- **Importing the owner's Chrome logins.** The agent's `browser_import_logins` tool puts a card in the thread whose buttons are
  the profiles of the owner's own Chrome (from its `Local State`) and "Not now"; his signed tap on a profile is the approval.
  The bridge then reads that profile's cookies (macOS asks him once to allow it) and sets them on the panel's browser. The password, the key and the values are never logged or
  put on a card. Code: `browser/chrome-import.ts`, `browser/import-cards.ts`.
- **Another folder** (a sandbox or a test, with `TALOS_APP_BROWSER_CHROME` naming a binary): the profile is in that folder and
  Chrome picks a free port, written in the profile's `DevToolsActivePort` file.

### Permission prompts on the phone

`talos-app init` writes `permission_relay: true` into a new install's `config.json`. An existing `config.json` keeps its setting: `false` stays off, and a file with no key is off too. Switch it in Settings → Privacy & sharing → Approvals ("Show questions as cards") or in `config.json`, then restart the bridge. When on, the bridge declares `claude/channel/permission`, and each
tool approval prompt Claude Code opens becomes a `permission` card. The card shows the raw call first, then Claude's
summary. A part of the call that is not shown (a hidden middle, a `[REDACTED]` mask, a Claude Code older than 2.1.234) is a note on the card, and
**Allow** stays; only a repeated request id leaves **Deny** only. Only an owner-signed `card.resolve` from a pinned device can answer. Any error, restart or timeout sends no verdict and leaves the prompt open at the Mac.

Newlines and tabs in the call show as `⏎` and `⇥`, so a multi-line command shows every line. Turning `permission_relay` off closes all open cards.

Agents that run in bypass mode never prompt, so there is nothing to relay. `install-ask-rules` adds explicit `ask` rules,
which still prompt in bypass mode, for the risky calls only. It changes a settings file only when you run it and answer y; it keeps the file's mode, edits through a symlink, and refuses if the file changed while it waited.

**Headless jobs.** A `claude -p` run has no dialog, so a call an ask rule catches is denied there, bypass included; `--allowedTools` and `--permission-mode` cannot override an ask rule. A scheduled job that runs `git push` in the folder would start failing. The dry run lists the affected rules. Start those jobs with `claude -p --setting-sources user …` (project settings, and the rules in them, are not read; it also skips the project's other settings and `.mcp.json`), or answer the calls with a `PermissionRequest` hook or `--permission-prompt-tool`.

> A permission prompt goes to every channel that declares the relay, and the first answer wins. Your phone approval is
> only as strong as the weakest of them. If you rely on Talos for approvals, launch without other relaying channels (for
> example drop `--channels plugin:imessage@…`); `talos-app doctor` warns when another relaying channel is loaded, and each card then says "<channel> can also approve this." (a note; Allow stays). Talos's
> own cards can only be answered from a pinned, signed device.

### Adding a device

1. `talos-app enroll --label phone` prints `https://<host>/enroll#<code>` and a QR code of the same link (point the phone
   camera at the terminal). The code is created on the Mac and stays in the link fragment; the relay only gets a hash. The
   terminal keeps waiting.
2. Open the link on the phone and follow the app. When the relay forwards the phone's key, the bridge checks the binding
   (an HMAC only a holder of the code can produce) and the terminal asks
   `Pin "<name>" [<four words>]? [y/N]`. The phone shows the same four words. Only `y` pins the device.
3. The bridge then sends `device.pinned`, posts `New device connected: "<name>", …` to the app.
   `N`, a timeout (10 minutes) or a bad binding does not pin. A revoked device id is never re-pinned.

A device this Mac already pinned that signs in again with a new code is not asked about, so nobody has to be at the Mac: the
bridge checks the binding and the device key's own signature over this code (`proof` in `device.enrolled`) against the key in
`devices.json`, answers `device.pinned{ok:true, again:true}`, and posts "A paired device signed in again …". `enroll` prints
"Already paired: this device signed in again." and ends. With no signature, a wrong one, another key, an unsaved revoke or an
unreadable `devices.json`, the owner is asked as for a new device.

If the terminal closed before the phone finished, run `talos-app enroll --confirm` later. Pending codes are kept 24 hours
and survive a bridge restart, except one that was canceled with SIGTERM (the Mac app's Cancel) or that the Mac app made
(`--no-qr`) and that ran out or lost its terminal: that code is removed at once, and a device that was just using it is refused.

### Enroll from a program

`talos-app enroll --json [--label <name>]` is the same flow for a program that puts it in front of a person. It is still
terminal-only, so the program runs it in a pty as the Mac app does. In a pty the lines
end in CR LF and what is written to stdin is echoed: read only lines that start with `{`. `--json` implies `--no-qr`
and does not go with `--confirm`. stdout carries one JSON object per line, written at once; each has an `event`:

| Event        | Fields                                                                    | What to do                                                                                                                                                                                                                                                                                                                                                    |
| ------------ | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `warning`    | `code: "bridge_not_live"`, `"no_fp"` or `"old_relay"`, `text`             | `bridge_not_live`: show the text and go on: nobody can pin until a bridge runs. `no_fp`: the relay's descriptor did not answer, so the link has no key fingerprint (see `fp`). `old_relay`: the relay has no descriptor (an older relay). For both: show the text and go on; browsers can still use the link. A program that does not know a code ignores it. |
| `link`       | `link`, `expires_at`, `fp` (optional)                                     | Show it and draw it as a QR. It works once, for 10 minutes. `link` is always the plain `<relay>/enroll#<code>`. With `fp` (43 base64url characters, the bridge key's fingerprint, public) show and draw `link + "&fp=" + fp` instead: the phone app pins the bridge key by it. Without `fp`, use `link` as it is.                                             |
| `confirm`    | `device_name`, `words` (four plain words)                                 | Stop showing the link. Show the words with Yes and No, then write one line: `y` or `n`. `device_name` is the device's own, untrusted text: show it as plain text.                                                                                                                                                                                             |
| `answered`   | `yes`                                                                     | The answer was recorded.                                                                                                                                                                                                                                                                                                                                      |
| `pinned`     | `device_id`, `again` (optional)                                           | The live bridge pinned it. With `again: true` it was paired already and signed in again: no `confirm` came before, unless its question was closed by another code.                                                                                                                                                                                            |
| `not_pinned` | `code: "timeout"`                                                         | Answered yes, but no live bridge pinned it within 60 seconds.                                                                                                                                                                                                                                                                                                 |
| `used`       |                                                                           | The code was used or removed elsewhere, before or during the question.                                                                                                                                                                                                                                                                                        |
| `expired`    |                                                                           | Ten minutes passed with no device.                                                                                                                                                                                                                                                                                                                            |
| `error`      | `code` (`usage`, `key_refused`, `relay`, `bad_words`, `internal`), `text` | Show the text. An open question was answered no.                                                                                                                                                                                                                                                                                                              |

Only the line `y` (a trailing CR allowed) is yes, and only when it comes at least 500 ms after `confirm`: a line already
waiting in stdin was typed before anyone saw the words. Any other line, `yes` and an empty line included, or stdin
closing, is no, and there is no second question. Exit code 0 after
`pinned`, or after `answered` with `yes: false`; 1 otherwise. Killed by a signal, the process may end with no last
event. SIGTERM cancels, in text mode too (the Mac app's Cancel): the code is removed from `enroll-pending/`, an open question
is closed as canceled (a device paired before stays paired and is told nothing; any other gets `code_unknown`), an answer already
given stands, and the exit code is 143.

### Rotating the bridge key

`talos-app rotate` writes `bridge.key.next`, calls `POST /bridge/rotate` signed with the current key (the new key signs
the rotation too), and on success renames the old key to `bridge.key.prev` and `.next` to `bridge.key`. The relay keeps
the old key valid for 5 minutes. The live bridge notices the new file, closes its socket and reconnects with the new key
(so the relay never sees two bridges). If the relay rejects the current key (4401) the bridge retries once with `.prev`
(and `.next`) and logs `rotation_incomplete`. There is no scheduled rotation.

## Troubleshooting

- **Anything else**: `talos-app logs` shows the log; `talos-app report --out report.txt` makes a redacted bundle to attach.
- **Nothing arrives in the session**: `talos-app doctor`; check `bridge.log`; was the dialog confirmed; is the relay
  `BRIDGE_PUBKEY` the line `init` printed.
- **`superseded` in the log**: another bridge used the same key. Stop it, or `talos-app rotate`.
- **A message "failed its signature check"**: the sending device is not pinned (run `talos-app devices`) or was revoked.
- **"Pair this phone with your new Mac"**: this Mac never paired that phone. Run `talos-app enroll`; what it sent before is waiting.

## Tests

`pnpm test:bun` (`bun test`, one process per file, the schedules files first and by themselves; one file: `bun test test/<name>.test.ts` in `apps/bridge`): unit and integration tests with the testkit's FakeRelay and FakeClaude, including the real
`server.ts` over stdio. `pnpm --filter @talos-app/bridge test:contract` runs the testkit's bridge contract under Vitest
against a real bridge process. Neither needs a network.
