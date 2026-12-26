# Health alarms

Talos tells you when your agent has gone quiet, so you find out from a push and not from a missing reply.
Settings → Help & updates → Connection details shows the same facts at any time. It works with your Mac offline, because it is a relay feature.

## What raises an alarm

| Alarm                               | When                                                                                                                                                                                                                                   | Sent                                                                                                                                                                                                                                          |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{agent}'s Mac session stopped`     | The bridge has been gone 5 minutes                                                                                                                                                                                                     | Once per outage. Inside `MAC_ALERT_MIN_GAP_MIN` (default 120) of the previous one it waits: a short outage ends silently, a long one is alerted when the gap runs out. The bridge coming up for less than two minutes does not end the outage |
| `{agent}'s Mac is back`             | The bridge has been back for two minutes after an outage that raised the alarm above                                                                                                                                                   | Once; inside the quiet window it is held until the window ends (dropped if the Mac went down again)                                                                                                                                           |
| `{agent}'s mod stopped reporting`   | The bridge is up, the Talos mod has synced in the last 7 days, and it has been silent for `MOD_QUIET_MIN` (default 10) minutes, counted from the later of its last sync and the bridge's reconnect (a Mac that slept does not trip it) | Once per quiet spell                                                                                                                                                                                                                          |
| `Relay storage is nearly full`      | The relay's volume has under 15% or 200 MB free, whichever is larger (never more than 2 GB or half of the volume), or its files passed `VOLUME_SOFT_CAP_MB` when you set one                                                           | At most once a day                                                                                                                                                                                                                            |
| `{agent}'s Mac disk is nearly full` | The bridge reports less than 2 GB free on the Mac's disk                                                                                                                                                                               | Once per episode; it ends when free space is back above 4 GB. Held by the quiet window like the other Mac-side alarms                                                                                                                         |

Rules that apply to all of them:

- **The watchdog is the relay.** The Mac's bridge only reports (a `health.beat` every 60 seconds, and within 2 seconds
  of a change). A Mac that sleeps cannot be the thing that notices it slept.
- **The quiet window holds Mac-side alarms.** One that falls inside it is re-checked when the window ends, and sent only
  if the problem is still there.
- **A visible app does not swallow the push.** A desktop tab nobody is watching must not hide an alarm from your
  phone. A visible app also shows a banner. The same goes for approvals: a
  `Needs you` push (a card waiting on you) goes to the phone even while a window is open on the Mac. It still obeys the
  quiet window and the master switch.
- **A relay redeploy never pushes.** The bridge gets five minutes from the relay's start to reconnect before it counts as gone.
- **A refused alarm is sent again.** When no phone took it (and ntfy did not), it is tried after 1, 2, 4 and 8 minutes, then
  every hour, until a phone has it or the problem is over. A browser that took it is not rung again. "Stopped" and "back" wait 12 hours for a phone without signal, and
  the newer one replaces the older.
- **Alarms carry fixed text.** Never a thread name, a message, a path or a time.

## Optional: a second path with ntfy

Web Push can fail on its own (an expired subscription, a browser that was cleared). ntfy is a separate path to the same
phone.

1. Pick a topic name nobody can guess (it is the only secret): `openssl rand -hex 16`.
2. Install the ntfy app and subscribe to that topic.
3. Set `ALERT_NTFY_URL=https://ntfy.sh/<topic>` on the relay. For a protected topic also set `ALERT_NTFY_TOKEN`.

ntfy gets the same fixed text as the push, with `Title: {agent}` and `Tags: warning`, for the health alarms only. It has
a 5 second timeout and one retry. A failure is logged without the URL. If both ntfy and Web Push are set you get two notifications per alarm, by design. If ntfy is the only way you are alerted, Talos
counts that as healthy.

## When the Mac cannot reach the relay (ntfy from the Mac)

Every alarm above travels through the relay, so none of them can tell you the relay itself is out of reach of your Mac:
the Mac's health beat goes over the same connection. For that case the bridge watches its own connection. After **10
minutes without a relay connection while the Mac is awake**, it posts once to an ntfy topic, and once more when the
connection comes back. It is off until you set the topic.

1. Pick a topic nobody can guess (`openssl rand -hex 16`) and subscribe to it in the ntfy app. This can be the same topic
   the relay uses.
2. Put `TALOS_APP_ALERT_NTFY_URL=https://ntfy.sh/<topic>` in `bridge.env` (in the bridge's folder, `~/.config/talos/app`
   by default) and restart the agent. The value must be `https://`; anything else is ignored with a log line (the log never
   shows the topic).

Rules: one alert per outage, however long it lasts, and one "connected again" only if an alert went out. **Sleep does not
count.**
The post has a 5 second timeout and one retry; a failure is logged without the URL and is not repeated. A bridge that
another bridge has replaced stops watching. `TALOS_APP_ALERT_NTFY_URL` has no token setting: use an unguessable topic.

## Settings → Help & updates → Connection details

| Row                | Reads                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Talos server       | Up since. Red if storage is nearly full                                                                                                                                                                                                                                                                                                                                                                                                |
| Talos on your Mac  | Connected, or `offline since 22:41` (amber, red after 12 hours)                                                                                                                                                                                                                                                                                                                                                                        |
| Link to your agent | OK, no answer lately, `Not in use` (normal on a new install), or unknown while the Mac is offline                                                                                                                                                                                                                                                                                                                                      |
| Scheduler          | The cached scheduler state (when Schedules is on)                                                                                                                                                                                                                                                                                                                                                                                      |
| Mac disk           | Free space (only while the bridge is connected and reports it); amber under 4 GB, red under 2 GB                                                                                                                                                                                                                                                                                                                                       |
| Phone alerts       | Push on this device, backup alerts (ntfy) on, or red `No device gets alerts yet`                                                                                                                                                                                                                                                                                                                                                       |
| A thread's name    | Only while Talos cannot send that thread messages (its screen shows something Talos doesn't recognise): amber, with the minutes and the refused tries this hour. Restarting that thread usually fixes this and keeps the conversation (the thread's settings, under "Its own agent"). If it stays that way, its messages wait for it, and you can have Main take them from the card. `talos-app doctor` has the same as a warning row. |

Under the rows, two notes appear when they apply: a missing TTS command and a SQLite without FTS5.
**Send test alert** sends one fixed test message down every configured path, whatever the quiet window says, and reports what actually happened (or `Nobody to alert: no subscribed device and ntfy off.` when there is no browser push subscription, no iPhone with native push (APNs) and no ntfy topic).
## Settings that matter

| Variable                   | Default | Meaning                                                                              |
| -------------------------- | ------- | ------------------------------------------------------------------------------------ |
| `ALERT_NTFY_URL`           | unset   | The optional ntfy topic (`https://` only)                                            |
| `ALERT_NTFY_TOKEN`         | unset   | Bearer token for a protected topic                                                   |
| `MOD_QUIET_MIN`            | 10      | Minutes of mod silence before `mod_quiet`                                            |
| `MAC_ALERT_MIN_GAP_MIN`    | 120     | Minimum minutes between two bridge-down pushes                                       |
| `TALOS_APP_ALERT_NTFY_URL` | unset   | In the Mac's `bridge.env`, not Railway: the ntfy topic for "no relay for 10 minutes" |

## When the server itself is down

The relay cannot report that. For that, point any uptime monitor at its public `GET /healthz`.
