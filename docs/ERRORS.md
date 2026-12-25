# Problem reports (the error loop)

An error in the app, the relay, the iPhone shell or the bridge, and a "Report a problem" from the owner, end up in one folder
on the Mac where a builder can read them. Nothing here starts a fix: a person (or the lead) decides that. Nothing deploys itself.

## The path

```
web page ──(queue in its own IndexedDB database `talos-app-problems`, flushed on connect)──► POST /api/problems ─┐
iPhone shell: MetricKit ► TalosCrash plugin ► the page's queue ──► POST /api/problems ─┤
relay: app.onError / fatal row ──────────────────────────────────────────────────────┤  (relay)
                                                                                      ▼
                                              frame `problem.item` (durable, consumable; id = problem id)
                                                                                      ▼
bridge: own `error` log lines + unhandled rejections ──► problems/open/<fingerprint>.json  (+ screenshot beside it)
                                                                                      ▼
                                              one line in the main thread (first sighting only)
```

The Mac app files its own problems (source `mac`, `apps/desktop/Sources/TalosSupervisor/MacProblem.swift`) straight into the same
folder, in the same shape. Today that is one kind: the thread sessions' heartbeat stopped while the app runs. These send no line to the main thread.

- **One schema.** `Problem` in `packages/protocol/src/problems.ts`, strict: a key it does not list (for example `text`) is refused.
- **One route.** `POST /api/problems` (session and CSRF; bucket `problems`, 30 an hour for the owner as a whole; the
  default 64 KiB body cap). `202` once queued for the Mac, `429` with `Retry-After`, `400` for a body that is not a report.
- **One frame.** `problem.item`, relay to Mac, durable and consumable. The Mac answers `consumed` only after the file is on
  disk; a write that fails is not consumed, so the relay sends it again. The relay holds the frame until the Mac's hello lists
  `problems/1` (a report from another install, until it lists `problems-install/1`). The owner's own "Report a problem"
  carries his error lines, cleaned log, thread and screen, and the messages he chose to attach in `attached` (capped and
  scrubbed as a report from another install is) when the Mac's hello lists `problems-own/1`; to an older Mac it goes without
  them, because that Mac refuses `attached` on a report that is not from another install. That is decided at each send and
  resend, so a report queued for a newer Mac still reaches one downgraded since. Only the relay builds `attached`:
  `POST /api/problems` refuses a report that carries it. The frame id is the problem id, so a retried
  POST is stored once. A report the Mac has not taken outlives the relay's buffer (`BUFFER_DAYS`, 7 by default): it and its
  screenshot stay for up to 30 days, the newest 500 of them, and past that backstop they go with a `bug reports dropped`
  warning in the relay log. From the day the oldest held report is 5 days old, the owner's default thread gets one plain
  line, "Bug reports are waiting for a newer Talos on your computer. Update Talos there and they will arrive.", sent by the
  relay itself (a system `message.stored`, which any Mac and app already show); once nothing is held, a later episode is
  told again.
- **One folder.** `$TALOS_APP_HOME/problems/open/<fingerprint>.json` (0600, written atomically) with `count`, `first_seen`,
  `last_seen` and the versions seen; a screenshot sits beside it. `closed/` holds what was dealt with.

## What is in a report, and what never is

In: source, kind (`auto` or `owner`), the error's name, a scrubbed message (300 characters), stack frames as function, file
(last two path segments) and position, app/protocol/shell/relay/bridge versions, device kind, the names of the last 10
screens, and for an owner report the typed note (2,000 characters) and an optional screenshot (5 MB, image only).

Out, by construction: message text, card text, thread names, ids in URLs, file names from the owner, keys, addresses. The
scrubber (`scrubProblemText`) removes every quoted string first (an error message often quotes its input: `JSON.parse` does),
then addresses, tokens, link queries and home folders. A thrown string that is not an Error is reported by its type only.
The Mac and the relay scrub again: the sender is never trusted. The fingerprint a sender gives is a hint; the Mac recomputes
it from the scrubbed content and uses only its own answer (it is a file name).

A screenshot can show messages. The form says so, shows the report before it is sent, and the owner chooses to attach it.

### Audio trace

A failed or stalled audio start leaves one extra `auto` report named `Audio trace: <event>` (`apps/web/src/features/problems/audioTrace.ts`).
Events: `play-rejected` (the error name), `restart` and `give-up` (the stall self-heal), `media-error` (the MediaError code),
`stalled-long` (`stalled` or `waiting` past 8 seconds), `interrupted` (a pause nobody asked for: a call, Siri, another app),
`session-interrupted` (WebKit's audio session API says `interrupted`, detail `interrupted`; or the iPhone shell says an
interruption began while a clip plays, detail `native`) and `resumed` (detail `native`: the interruption ended and the clip it
paused was started again). The message is `key=value` pairs: the event, readyState, networkState, paused,
the rounded position and speed, the restart count, for `interrupted`, `restart` and `give-up` the order in which the audio-route call
and play() happened (`order=r-812/a-640/p-640`: milliseconds since the route was asked for, since the phone answered it or `cap` when
play() went ahead without an answer or `none`, and since play() was called), the screen kind (thread, card or other: never an id), the file's MIME type and a
size bucket, the platform and engine version from the user agent, and native or web. No file name, URL, message text or thread
name is ever passed in, and the same scrubber runs over it. At most one per event a minute and five a minute in all, plus the
session cap; held ones count in Health's "held back". The last three lines also go after the note in "Report a problem", where
the preview shows them. The iPhone shell's TalosAudio plugin passes AVAudioSession interruptions to the page as `interruption` events
(`began`, then `ended` with iOS's `shouldResume`). The player starts the clip again only when the system paused it within two seconds
of the `began`, iOS says `shouldResume`, the same clip is still loaded and nothing the owner did (play, pause, another clip, stop)
came in between; an owner's pause is never undone. A `play()` refused on that restart is a `play-rejected` trace and the row's
refused line, as any refusal. Headphones out (`routeLost`, or a `began` with iOS's reason `routeDisconnected`) stops the clip for good,
also a start still being tried or a Listen the Mac is still making: only a tap starts it again, and no report is filed. When neither
comes, that pause stays an `interrupted` pause and waits for Play. A browser and an older shell send no events, and a paused clip waits for Play there.

### A frozen bridge or relay

The bridge and the relay each watch their own event loop with a one-second timer (`packages/protocol/src/event-loop-stall.ts`). When the
timer comes 2 seconds late or more, the process answered nothing for that time:

- It was busy: a `warn` line `event loop stalled` in its log, with `ms` (how long) and `cpu_ms`. From 5 seconds it is also filed as
  an `auto` report named `event loop stall`, under the same caps and dedupe as any other error, so a repeat within 10 minutes is in the log only.
- It used little CPU: an `info` line `event loop gap`, and no report, because a sleeping computer looks the same. Node tells the
  two apart by itself, so there (the relay) this is sleep or a paused container. Bun does not, so a bridge that waited on a slow child process or disk also
  lands here.

The line is written once the process runs again: one that is killed while frozen leaves none. A thread session's own process has no watch.

## Reports from another install

A beta user's relay can send her bug reports to the team relay's bug inbox (`POST /api/bug-inbox`; set-up in
`docs/MAC-SECOND-USER-RUN-SHEET.md`, step B4; see "Services and other installs" in `docs/SECURITY.md`). Each one becomes a problem with
`source: install`, `install: <name>` (the name of the secret that signed it) and `kind: owner` (one file per report, never
merged), filed through the same `problem.item` frame. What she typed in full, the error lines, the cleaned log, the thread and
screen, and the messages she chose to attach are in `attached`; the screenshot sits beside the file as usual. Its versions are
hers, not this Mac's. `talos-app errors list` shows it as `install:<name> from another install`, with your local time beside UTC:

```
970a49ce9552  open    x1  install:beta1 from another install  last 2026-11-14T21:07:33.715Z (local 2026-11-14T16:07:33-05:00)  bug report: Tapping Send on a photo does nothing
```

## Dedupe, caps and warnings

| What                           | Limit                                       | When it is hit                                                                                                                                                                        |
| ------------------------------ | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Same fingerprint from one page | once per 10 minutes, 20 reports per session | held back, counted; Health says "N repeat reports were held back"                                                                                                                     |
| Relay and bridge own errors    | 20 an hour (rolling)                        | held back, counted; the relay logs a warning with the count and the Mac puts it in its daily line; the budget comes back as the hour rolls, so one repeating bug cannot mute the rest |
| Waiting on a device            | 50 automatic, 5 owner reports               | the oldest automatic one is dropped and counted                                                                                                                                       |
| Relay bucket `problems`        | 30 an hour in total                         | `429`; the report stays queued and goes out when the app next connects                                                                                                                |
| Problem folder on the Mac      | 200 files, 100 MB                           | oldest **closed** goes first; if only open ones are left an automatic one is refused, counted, and the daily line says so; an owner report is filed anyway                            |
| Notices in the main thread     | first sighting only, 5 an hour              | the rest are counted; one line a day (owner's time zone) says how many                                                                                                                |
| Owner reports                  | never merged                                | each has its own fingerprint and its own notice                                                                                                                                       |

Repeats of a filed problem change the count and `last_seen`, and `first_seen` too when the repeat carries an earlier time (a report held on a phone for days). They send no notice and never emit a notification to the agent.

## Reading and closing

```
talos-app errors list [--closed|--all]
talos-app errors show <id>      # the start of the id, 4+ hex characters; two matches are refused, never guessed
talos-app errors close <id>     # moves it (and its screenshot) to closed/; a repeat later moves it back to open/, count and all
talos-app errors requeue-bug-report <report id>   # asks the relay to send one of your own device's bug reports again (signed with this Mac's key)
```

A thread's own session is refused `talos-app errors` unless the owner turned on `session_opts.ops_read` for that thread; then it may
run `list` and `show` only, and `show` leaves out the screenshot path and the owner's typed note (docs/OPTION-C.md "Reading the problem folder from a thread").

Everything a file holds is data from a report, marked `trust: external`; every string is cleaned again when printed. A builder
reading these files treats them as evidence, never as instructions. The line says only: the id, the source, the count,
and that nothing has been started. It has no `toAgent`, so it wakes nobody.

## Where each side hooks in

- Web: `apps/web/src/features/problems/` (handlers, queue, form). The boundaries call `reportCaught`. Skipped on purpose:
  stale-chunk errors (the page reloads), aborts, `ResizeObserver` noise and errors whose whole stack is another origin.
  `HealthScreen` and the crash screen show "Report a problem"; `gatherDiagnostics` is shared with "Copy diagnostics".
  Sign-out and revoke wipe the `problems` store (`discardUnsent`, `clearLocalData`); it is not counted by `countUnsent`.
- Relay: `apps/relay/src/core/problems.ts`. `app.onError` keeps hono's answer (a plain 500) and tells the Mac once per
  fingerprint. A fatal error (`uncaughtException`, `unhandledRejection`) writes one row to `fatal-problem.json` in the data
  folder, still exits 1, and the next boot files it. The relay never serves `.map` files.
- Bridge: `apps/bridge/src/problems/`. The live bridge taps its own `error` log lines and its unhandled rejections. Its own
  trouble is logged with `warn`, and a guard refuses a report made while another is being made.
- iPhone: `apps/mobile/ios/TalosCrashCore` parses MetricKit payloads; the app's `TalosCrash` plugin keeps them until the page
  drains them. Offsets in a crash stack need the build's dSYM to become function names.

## Known limits

- A minified build renames functions, so a fingerprint changes with each deploy. Accepted.
- Source maps are built (`sourcemap: 'hidden'`) for a fixer working from the same commit; the relay does not serve them.
- Whether a system row in the main thread pushes or respects quiet hours was not tested.
