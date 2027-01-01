# Talos app: Schedules

> The rules behind the Schedules tab, the schedule tools and scheduled runs. Built; the code decides. Code comments quote the
> section numbers (`S1`...) and tags like `N1`, so those stay as they are. SPEC is the original build spec, which is no longer in the repo.

## S1. Goals, non-goals, integration contract

### S1.1 What we're building

A **Schedules** tab in the Talos app that shows every scheduled job on the owner's Mac: name, schedule in plain words,
next run, last run and its result, and on/off. It offers **Run now** and **Pause**, plus create, edit and delete.
What the agent proposes, and every delete, goes through an **approve card**; a Save in the owner's own form is applied at once (S2.2). The owner can also tell the agent "every weekday at 07:30, summarize yesterday's commits into
General"; the agent proposes a card, and one tap writes the job. At fire time the job is delivered into the **live
Claude Code session** through the Talos channel. The agent hands the work to a sub-agent and posts the result.

The scheduler itself stays a separate program, but it ships inside Talos: **Chronos** (macOS launchd) is
`apps/chronos` in this repository, and every Talos install sets it up from there, with the Claude jobs off. Nothing is
downloaded. The bridge talks to Chronos through a narrow adapter interface (S3.1).

### S1.3 Non-goals

- **A second scheduler inside Talos**, now or later as a silent fallback. There's no cron maths in
  TypeScript. The adapter computes due times, next runs and plain-words text, and Talos displays them. One would have
  to detect an installed Chronos and refuse to run beside it, so the same job can never fire twice.
- **Editing event triggers or command jobs** from the app. Nobody edits them there. Run now, Pause and Resume of a command
  job take the person's own press in the Mac app's window (`apps/web/src/features/schedules/JobPress.tsx`). Chronos already refuses to let its
  own web UI create or edit command jobs (`apps/chronos/README.md`, "Command jobs").
- **Waking a sleeping Mac.** Catch-up windows cover the gap after wake.
- **Two Macs on one relay.** The relay keeps one bridge socket (SPEC 4.1, 4409), and a registry or state dir in a
  synced folder makes the `mkdir` claim non-atomic across machines. The snapshot carries `host_label`, and health flags
  synced folders (S7.2).

### S1.4 Discovery (bridge, at start and every 5 min; live bridge only, S3.2)

Resolution order; the first hit wins. All paths come from env, never hard-coded beyond the documented defaults.

| Step | Source                                                                                                                                                                                                                               | Meaning                                                                                 |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| 1    | `TALOS_APP_SCHEDULER=off`                                                                                                                                                                                                            | Feature off. The tab shows "Schedules are turned off on your Mac." No tools registered. |
| 2    | `TALOS_APP_CHRONOS_BIN` (abs path to the `chronos` CLI)                                                                                                                                                                              | Use it. `TALOS_APP_CHRONOS_CONFIG`, if set, is passed as `CHRONOS_CONFIG`.              |
| 3    | `chronos` on `PATH`; `~/.local/share/chronos` (the copy `install.sh` makes); the folder the kit recorded in `~/.config/talos/chronos-dir`; `~/.local/share/talos/chronos`; this checkout's `apps/chronos`, once Chronos has a config | First that answers `chronos api version` within 5 s; 10 s for them all.                 |
| 4    | nothing found                                                                                                                                                                                                                        | Adapter `none`: health `not_installed`, empty state (S5.6).                             |

The variables, with `TALOS_APP_SCHEDULER_TIMEOUT_S`, are in [`docs/bridge.md`](bridge.md).

### S1.5 Versioning

- **Talos side.** `SCHEDULES_PROTOCOL = 1` is set in `packages/protocol/src/schedules.ts`.
  - The bridge `hello` gains `client.features: ['schedules/1']`, and the relay echoes the bridge's features in `ready`
    and `presence`.
  - If the bridge doesn't advertise the feature, the app shows the tab with "Update Talos on your Mac to use
    Schedules" and sends nothing.
  - The app reads `snapshot.protocol` before parsing with zod. If it's unknown, the app shows "Update the app".
- **Cards.** The bridge mints no schedule card until the relay's `ready.features` includes
  `schedules/1`.
- **Adapter side.** Talos manages a registry only when `chronos api version` reports both `session_runner:"talos"` and
  `approval_required:true` (S3.7, B1). Otherwise it shows the jobs read-only under `session_runner_conflict`. The same major
  `api` counts as supported; Chronos 0.2 and older have no `api` subcommand and are `version_unsupported`.

#### S1.5a `schedules/2`: several fire times a day, and `meta`

Chronos with `features: ['times','meta']` in `chronos api version` lets one job fire at several times a day
(`when: {type:'times', days, times}`) and carry an opaque `meta` object. Talos does not bump `SCHEDULES_PROTOCOL` (an app one step behind would lose the whole tab).

- **Feature.** The bridge `hello` and the relay `ready` list `schedules/2` beside `schedules/1`. The bridge sends a job
  with `times` or `meta` to an app only when the app said it reads `schedules/2` (`app_features` on `schedules.list` and
  `schedule.get`) and the relay lists it (the relay's list is for discovery; only the app knows what it parses), and mints a card that creates or changes one, only when the relay's `ready.features`
  lists it. Without it, those jobs reach the app as `unreadable` entries ("Update the relay"), `schedule.get` answers
  `scheduler_unavailable`, and the agent's `schedule_propose` says so. The agent's own `schedules_list` shows every job.
- **Run key.** A run's `ds` is a `RunKey`: `YYYY-MM-DD` or, for a job with `times`, a slot `YYYY-MM-DDTHHMM`; Run now on such
  a job gets an ad-hoc minute key. It is an opaque key. Never read its time as one of the job's slots, and compare dates
  with `dateOfRunKey`. The same job can show a slot on one day and a plain date on another (a weekend, a day with no slot),
  and a plain-time job can carry slot keys in `last_run` and `runs` after a switch from `times`.
- **Reading.** `ChronosVersion` and the snapshot head ignore keys they don't know. Rows are read one at a time, and so
  are `due` and `orphans`: one unreadable row or slot costs that one, and is reported (a `registry_unreadable` health
  issue), never an empty list. `date_key` and `meta` are optional on a row. `meta` is at most 4 KiB, and its strings are
  untrusted: controls, bidi marks, zero-width and other hidden characters show as visible `⟦U+XXXX⟧` escapes (nothing is dropped or turned into a space), and every approval card shows the meta, because it is in
  `content_hash`. A change to it is high risk. A times job is read-only in the owner form (the form holds one time);
  changes go through the agent and a card.
- **Floor.** Talos's limits on fire times are Chronos's own: 15 minutes apart and 1 to 24 a day, counted across midnight when
  the days can run two in a row (`TIMES_MIN_GAP_MIN`, `TIMES_MAX_EDITABLE`; a test reads Chronos's source and fails if either
  moves). The rule lives in the `ScheduleWhenEditable` schema, so the
  `schedule.patch` frame (the owner form can't write `times` yet) and `schedule_propose` both pass through it, and the adapter checks it again before and after
  `validate`. A job already on the Mac with closer times is shown, not refused.

### S1.6 No scheduler at all

The agent tools answer: `No scheduler is installed on this Mac. It comes with Talos, so Talos did not finish
installing it. Tell the owner to choose Report a bug in Talos so it can be fixed. Don't create cron, launchd or in-session timer jobs yourself.`

### S1.7 Heartbeat contract

A heartbeat is a Chronos job with `times` (4 weekday slots: 09:45, 12:15, 14:45, 17:15) that checks a list of sources
without waking the agent, and wakes it only when an item crosses a level. `packages/protocol/src/heartbeat.ts` holds the
shapes; **the runner that uses them is described in `docs/HEARTBEAT.md`.** This contract is frozen: the
runner builds on it as written.

- **Where it lives.** In the job's `meta` under the key `talos.heartbeat` (`heartbeatMetaOf`), so it is in `content_hash`
  and every card shows it. Other keys beside it are allowed and are not Heartbeat's. `meta` is 4 KiB for the whole job; a
  config that doesn't fit is refused in plain words ("too big to save (N of 4096 bytes)"). A heartbeat config is refused on
  a job without `times`.
- **`HeartbeatConfig`**: `{schema: 'talos.heartbeat/1', mode, sources[], mutes[], wake_cap_per_day, run_timeout_s}`.
  `mode` is `shadow` (the default: it records and reports, and never wakes the agent) or `live`. `wake_cap_per_day` is 1 to
  6, default 3. `run_timeout_s` is 30 to 150, default 120. At most 12 sources. `configHash(config)` is the canonical
  (sorted-key) `sha256:` hash of a config. There is no digest slot.
- **Sources.** `{id, kind, enabled, args, timeout_s}` and an optional `class` (`work` or `own`, for every item of that source); `timeout_s` is 5 to 60. The kinds and their `args`:
  - `github`: `{repos: ['owner/name', ...]}`, 1 to 20 repos.
  - `schedule-failures` and `inbox`: `{}`.
  - `command`: `{argv, cwd?, env?}`. `argv` is 1 to 20 strings and `argv[0]` is an absolute path. It is run directly, never
    through a shell. `cwd`, if given, is an absolute path. `env` has at most 10 names, each matching `[A-Z_][A-Z0-9_]*`.
    **`env` is shown on the approval card and stored in the job file, so never put a credential in it.** A value that
    starts with `ghp_`, `gho_`, `github_pat_`, `xoxb-`, `xoxp-`, `sk-` or `AKIA`, or is over 32 characters of letters,
    digits and `_+=.-` with at least one of each and high entropy, is refused as a likely secret. A name that changes how a
    program loads code or finds things is refused: `LD_*`, `DYLD_*`, `NODE_OPTIONS`, `NODE_PATH`, `PYTHON*`, `PERL5*`,
    `RUBYOPT`, `BASH_ENV`, `ENV`, `PATH`, `HOME`, `SHELL`, `IFS`. The program reads its own credentials from its own files.
- **Mutes** (at most 20). A mute is `{source, key?, until}`; without a `key` it mutes the whole source. **A mute key matches by exact string
  equality and is never a pattern** (no prefix, wildcard, regex, case-folding or trimming; `heartbeatMuteMatches`), and a
  mute whose `until` is not after the current time matches nothing.
- **How a source runs.** It is a process. Talos writes one JSON request to its stdin:
  `{schema: 'talos.heartbeat-source/1', now, since | null, cursor | null, dry}`. It prints one JSON answer:
  `{schema, status: 'ok' | 'error', error?, cursor | null, items}`. An `ok` answer carries items and a cursor and no
  `error`; an `error` answer carries `error`. The answer is at most 256 KiB and 50 items. **Going over either limit is a
  source error, never a cut-off list.** Inside a good answer, an item that doesn't parse costs that one item and is
  counted; keys it doesn't know are ignored. (`HeartbeatSourceRequest`, `parseHeartbeatSourceResponse`; examples in
  `packages/testkit/fixtures/heartbeat/`.)
- **`HeartbeatItem`**: `{source, key, sig, title, url?, level, class, why, deadline, first_seen, last_seen, count,
  detail?}`, deduped by `(source, key)`. `sig` is a content signature: the same key with a new `sig` is the same thing,
  changed; key plus `sig` is the identity. `class` is `work` or `own`. `why` is a short plain reason. `deadline` is an
  ISO time or `null`. Levels: `silent` (record only), `fyi` (one digest row, no notification), `act` (wake the agent and
  notify). **There is no `hold` level:** an item that carries over to the next digest is `fyi`. `title` (120 code points)
  and `detail` (500) are untrusted: capped (cut text ends with "…") and escaped like `visibleMetaText`, once, where they
  enter. `url` is https only, and must read the same after escaping (no hidden, bidi or control characters).
- **Escape once, at the source parse.** Untrusted text (an item's `title`, `detail` and `why`, and a source's `error`) is
  capped and escaped in exactly one place: `parseHeartbeatSourceResponse`. Everything after it only CHECKS.
- **Strict where Talos writes, tolerant where it reads.** Reading ignores unknown keys at every depth (sources, args,
  mutes, items) and skips a source kind from a newer Talos, counting it. Writing refuses an unknown key or kind.
- **Strict check before any card.** `heartbeatMetaProblem` runs in the bridge's one card path, so the agent's
  `schedule_propose`, the owner's `schedule.patch` frame and an adopt all pass through it. A heartbeat Talos can't read in
  full (an unknown kind, an unknown key, a bad value), or one on a job without `times`, is refused with `schedule_invalid`
  and a plain message; no card is made.
- **Risk.** Any change to the heartbeat is high, like any `meta` change, with one exception: a change that differs only in
  `mutes`, where each new mute names an exact `key` and ends within 30 days of the card's time. The comparison is on the
  raw objects, so an unknown key, a whole-source mute or a longer mute is high.

## S2. Data model, frames, routes

### S2.1 Data model

The shapes are in `packages/protocol/src/schedules.ts`. All instants are RFC 3339 with an offset (`IsoTs`). Chronos emits them that way; the adapter never
converts naive times. `LocalDateTime` is used only for `once.at`.

**Runner storage (Chronos fields; the only mapping):**

| `runner`                             | `in_session` | `headless`       | Meaning                                                                                                      | Editable from Talos                                                                                          |
| ------------------------------------ | ------------ | ---------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `session` (**default** for new jobs) | `true`       | `false`          | Offered to the live session only. The tick never spawns it.                                                  | yes                                                                                                          |
| `headless`                           | `false`      | `true` or absent | The launchd tick spawns `claude -p`. Never offered to the session.                                           | yes (explicit opt-in)                                                                                        |
| `both`                               | `true`       | `true` or absent | The Chronos 0.2 meaning of `in_session:true`: session first, headless after grace.                           | read-only. Shown as "Session, with a background backup (set outside Talos)"; any edit must choose one runner |
| invalid                              | `false`      | `false`          | Can never run. `validate` refuses it; the snapshot marks it `editable:false` with reason "Has no way to run" | no                                                                                                           |
- `headless` absent means `true`, which keeps 0.2 behavior for existing installs.
- Restricted jobs, event-only jobs and command jobs are always `headless`.
- The session-eligible set, as computed by `due --for session`, is `in_session && enabled && clock_on && !restricted
  && kind == 'claude'`. One-shots are eligible only when `session_runner == 'talos'`.

**Hashes (computed by Chronos; Talos treats them as opaque):**

| Hash           | Definition                                                                                                                                                                                                                                                  | Moves when                                                                                                                                                             |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `etag`         | `sha256(canon(record − {created, updated, rescheduled}) ‖ 0x00 ‖ prompt bytes ‖ 0x00 ‖ guard bytes)`, where `canon` = `json.dumps(obj, sort_keys=True, separators=(',',':'), ensure_ascii=False).encode('utf-8')` and a missing file contributes zero bytes | any config change. Used for `base_etag`. The one the bridge shows also covers the result thread                                                                        |
| `content_hash` | the same construction over only `{kind, command, permissions-relevant fields (restricted, allowed_tools), model, in_session, headless}`, plus `triggers` and `meta` when present, plus the prompt and guard bytes                                           | only what the agent will be told and how it may act. `disable_once`, `enabled`, `name`, time and notify edits leave it alone. Drives `changed_outside` and hold (S8.2) |
| `state_rev`    | `sha256` over (`ds`, day state, claim owner run id, last run id, paused, held, `session_beat_age_s` bucket: under 3 min or over) plus, added by the adapter, `wait_reason`                                                                                  | runs, pauses, stalls, holds, session coming or going. Drives re-fetch                                                                                                  |

**The approved record (N1; Chronos-owned, the only source of truth for "what the owner approved").** It lives at
`<state_dir>/approved/<id>.json` with mode 0600: `{content_hash, prompt, guard, permissions, allowed_tools, triggers_count, approved_at, via}`, where `via` is one
of `api_apply`, `ui`, `adopt` or `migrate`. `permissions` and `allowed_tools` are the mode and tools as approved (#1765); a record
written before they were kept has neither, which the review card reads as "approved tools unknown", never "unchanged".
`triggers_count`
is there only when the approved job had event triggers, so a review can say that the last one was removed (#2439).

- **Writer.** Only `apply_change` writes it, inside the same flock as the record and the prompt, so a write and its
  approval can't come apart. The Chronos UI calls `apply_change` too, and a UI save is an approval: it's token-gated
  at the Mac (`apps/chronos/README.md`, "Security model").
- **Scope: Chronos config `approval_required` (B1, default `false`).**
  - With `false`, Chronos behaves as 0.2 for plain Chronos users: hand-written and hand-edited jobs run. `apply_change`
    still writes records, and `snapshot` still reports `changed_outside`, but nothing is held.
  - With `true`, the enforcement below applies.
  - Only the owner's **Let Talos run my jobs** in the app (S3.7), `talos-app schedules adopt` (or `chronos api config set approval_required true` at the Mac) turns it on.
    One exception: a scheduler that Talos's own install has just made has it on from the start (S3.7).
    Turning it off again is a Mac-side config edit, after which Talos stops managing the registry (S3.7).
- **Enforcement (when `approval_required` is true).** The tick, `claim`, `start` and `due --for session` all compute
  the current `content_hash` and compare it with the record. If they differ, or if the record is missing, the job is
  `held`. Nothing runs, in the session or headless, whether the Talos bridge is up or not.
- **Fail closed.** A deleted or edited record only ever produces more holds. Deleting `approved/` holds every job.
  Editing a record by hand to match a tampered prompt requires the same file access as editing `jobs.json`, which is
  the "code on the Mac" row in S8.1.

### S2.2 Frames

The fields are in `packages/protocol/src/frames.ts` ("schedules").

None of these frames are durable or consumable. They need the Mac now, so the relay never stores or buffers them (S4).
If the Mac is offline, the relay answers `error{ref, code:'mac_offline'}` at once. If the app gets no answer within
20 s (40 s for `restart_scheduler`, which runs three tool calls), it shows "Your Mac didn't answer."

- **`schedule.status` is an invalidation signal, not data.** It carries ids and hashes only. The app re-fetches with
  `schedules.list` when any `etag` or `state_rev` differs from its cache. A relay that only watches traffic learns job
  ids and health, but not prompts or names. A health issue that names jobs (on hold, missed, background backup) goes out in its
  plain wording; the app keeps the names it has and re-fetches when such an issue is new to it.
- **Acks.** The bridge answers every 🔏 schedule frame with `ack{ref}` (no seq) or `error{ref, code, message,
  fields?}`. The relay forwards either to the sending socket.
- **Freshness.** `schedule.run_now` and `schedule.control` are refused with `stale` when
  `|bridge_now − ts| > 2 min`. Reads and `schedule.patch` use the SPEC 3.5 window. Seen-ids follow SPEC 3.5 on the
  bridge. A `schedule.patch` the owner marks `form_save` (a Save in his own form, a create or an update) is applied at once, with no card, only when
  it is no older than 10 minutes (`MAX_RESOLVE_AGE_MS`, the limit a tap on a card has); an older one keeps its card. The Mac answers it with
  `ack{applied:true}` or an error.
- **Push** texts never include the job's name.

### S2.4 Limits (bytes are UTF-8)

| Thing                                              | Limit                                                                                                                                   | Enforced by               |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| schedules per snapshot                             | 200 (more → `truncated` issue; only the first 200 are shown)                                                                            | bridge + schema           |
| prompt in a card / draft                           | 16 KiB; no C0 controls except `\n` `\t`                                                                                                 | schema refine, `validate` |
| prompt in a detail                                 | 64 KiB, then truncated with `prompt_truncated:true`                                                                                     | adapter                   |
| standing rules in a detail                         | 16 KiB, then cut with `guard_truncated:true`; the review card then says "first 16 KiB" and lists the approved rules not matched in them | Chronos                   |
| prompt over 16 KiB on disk (Chronos allows 200 KB) | job is `editable:false` with "Prompt is longer than the app can edit. Edit it at the Mac"                                               | adapter                   |
| update card body                                   | line diff (Before/After of changed fields; prompt as a unified diff), capped at 16 KiB, then "… full text below"                        | bridge                    |
| card payload                                       | ≤ 64 KiB after JCS (SPEC 3.3), guaranteed by the 16 KiB prompt cap (JCS at most doubles `"` and `\`)                                    | bridge assert             |
| report excerpt                                     | 4 KiB, plain text, control chars stripped                                                                                               | bridge                    |
| `schedules.list` / `get`                           | 12/min per socket                                                                                                                       | relay                     |
| `schedule.patch`                                   | 30/hour                                                                                                                                 | relay                     |
| `schedule.run_now`                                 | 20/hour total                                                                                                                           | relay / bridge            |
| `schedule.control`                                 | 60/hour, of which `retry_headless` and `restart_scheduler` 6/hour together                                                              | relay                     |
| `schedule_propose` (agent)                         | 10/hour, ≤ 20 pending schedule cards                                                                                                    | bridge                    |
| job memory notepad                                 | 2,048 bytes; a longer one is cut and the next prompt says so                                                                            | bridge                    |
| job memory results                                 | the last 3 per job, 280 characters each                                                                                                 | bridge                    |
| adapter call                                       | `TALOS_APP_SCHEDULER_TIMEOUT_S` (15 s), then killed                                                                                     | bridge                    |
| pending request map (relay)                        | 30 s TTL, 100 entries per socket                                                                                                        | relay                     |

### S2.5 HTTP routes

There are none. Schedules ride the existing sockets. `POST /bridge/post` refuses schedule frames and `card.create`
with `kind:'schedule'` (`forbidden`), so headless processes can neither read the registry through the relay nor mint
schedule cards.

## S3. Bridge responsibilities (`apps/bridge/src/schedules/**`)

### S3.1 Adapter boundary

The interface is `SchedulerAdapter` in `packages/protocol/src/schedules-adapter.ts`.

- **The scheduler owns its files.** The Chronos adapter never reads or writes Chronos markers, claims or `jobs.json`.
  - It spawns `chronos api <verb>` with an argv array (never a shell, SPEC 4.2).
  - Input goes in as **JSON on stdin**, the report text included, and output comes back as JSON on stdout.
  - `CHRONOS_CONFIG` is passed through. `TZ` is not, whether from `bridge.env` or the bridge's own environment: the tick runs in
    the Mac's zone, and both must name a slot the same way.
  - Locking, atomic replace and history snapshots stay Chronos's: one writer, `apply_change`.
- **There's no schedule maths in TypeScript.** The bridge never compares fire times itself. It asks `dueForSession`
  and `claim`.
- **Timeouts.** Every call has the S2.4 timeout, and a timeout is itself a health signal (`adapter_timeout`).
- **Parsing.** Output is parsed with the protocol zod schemas. A parse failure becomes a `registry_unreadable` issue
  carrying the zod path, never a crash.
- **Own queue.** Schedule frames and loops run on a separate serial queue from the inbound chat queue, so a slow Chronos never delays a message.
  - `snapshot()` is single-flight: calls made within 2 s share one spawn.

### S3.2 Liveness gate and watching

- **Gate.** Discovery, the watcher, the session runner, sidecar writes and the failure mirror run only
  while `ctx.mode === 'live'`, the relay socket is authenticated, and the bridge hasn't been superseded (SPEC 4.1,
  4409). This is checked at every loop tick, not just at start.
  - On a Mac with no relay set, the chat of that Mac stands in for the socket: the Mac app asks for the yes (`local-chat.ts` `/card`).
  - A headless bridge spawned by a `claude -p` job is outside the gate. It only answers `schedules_list` and resolves
    its default thread (S3.6).
- **Watching.** `fs.watch` covers `watchPaths()`: Chronos's `jobs.json`, `jobs/`, the state dir, `runs.jsonl`,
  `PAUSED`, `paused-jobs/`, `headless.blocked`. Every 30 s the bridge looks itself (`refresh-when.ts`), which starts no program, at
  those files without `runs.jsonl` and `approved/` (a change of those alone can take 5 minutes to show), at each job's `prompt.md` and
  `guard.md`, Chronos's config and the time zone. It reads the jobs again when one of them moved, while a job runs, when a job came due or its window closed, and every 5 minutes. Opening Schedules always reads.
  - On change: re-snapshot, compare `etag`/`state_rev`, and send `schedule.status` if anything moved.
- **On time.** One timer for the next `next_run` (`due-timer.ts`) reads the jobs just past their minute. If a background job waits, the
  bridge asks launchd for one look (`launchctl kickstart`, without `-k`), and again after 5, 15 and 45 s while it still waits; a
  session job is offered. On a Mac only: elsewhere a background job still waits for the tick. A tick that is held by its event pass takes
  the jobs that came due meanwhile when that pass is over (up to 150 s). The tick (300 s) and the runner loop (60 s) are the safety net; the claim is what prevents a second run.
- **Health** is re-checked every 5 minutes (every 30 s while the scheduler is stuck) even when no file changes (a missing tick changes nothing on disk).

### S3.3 Session runner

- **Every 60 s.** The live bridge calls `dueForSession()` when the last read shows a session job that waits or came due (or something
  unreadable), and otherwise only writes Chronos's session heartbeat, S7.4. The
  60 s loop also runs at start, which is what catches up jobs after a restart.
- **Offers.** For each due `(id, ds)` that the bridge hasn't already offered, it does two things in order. Held jobs
  never appear here: Chronos's `due` excludes them against the approved record (S2.1).
  1. It records the offer in the sidecar.
  2. It sends one `schedule_run` notification (S6.3).
- **Claim at start.** The claim happens when the agent starts (`schedule_run_start` → `claim(id, {ds, fireAt})`), not
  at notify time. A busy agent therefore never holds a claim it isn't using, and the job shows as `waiting` /
  `agent_busy` until the agent gets to it.
- **The claim checks the job's date.** Chronos checks `fire_dt(ds) ≤ now < fire_dt(ds) + catchup_min` against `ds`,
  not today. Past the window, the answer is `window_passed`.
- **In-flight runs are persisted (N11).** The claim's sibling owner file carries
  `{run_id, ds, fire_at, claimed_at, runner:'session', bridge_instance}`, written in the same Chronos call that takes
  the claim. After `GO`, the sidecar mirrors it as `inflight[run_id]` for display only; the owner file is the source of
  truth.
  - At live-bridge start, `orphanedSessionClaims(current_instance)` lists every session claim left by an earlier
    instance, including one that crashed between `GO` and the sidecar write. Each is finished as `session_ended`, except
    a run that a thread's own session still has: the new bridge takes that over (docs/OPTION-C.md "Thread schedules").
  - Only a claim whose bridge is provably gone is closed: a live one (a second agent folder, a restart overlap) keeps its
    run and is looked at again each tick. Chronos writes `failed-<id>-<ds>` for it, so nothing re-runs automatically. Run now is the
    recovery path.
  - A run with no `schedule_run_done` within Chronos's `timeout_min` (read from its config file, since the snapshot does not carry it; 40 minutes if the file cannot be read; held under `stale_claim_min`) is finished as `timed_out`, before Chronos itself would report `run_hung` at `timeout_min + 5`. A run whose session is visibly still working is not: it shows "Running long" until it finishes or the session goes idle. Time the Mac spent asleep does not count (`run-sleep.ts`).
- **Ownership.** `finish` checks the claim's sibling owner file against `run_id`.
  - A different owner → `not_owner`; nothing changes.
  - An already-closed run → `late`, and the summary is saved as `late_note` on the run without changing its status.
- **Never session-run.** Restricted jobs, event runs and command jobs are never offered.
  Neither are `held` or `paused` jobs.
- **Run now in the session (N12).** This covers a `schedule.run_now` for a `session` job, and the explicit
  `where:'session'` for a non-restricted headless job.
  - The bridge mints `run_id` and sets `ds = date_key(job, now)`, the job's own date rule, so
    a one-shot keeps its `once` date.
  - It records the offer and sends `schedule_run` with `trigger:'run_now'`.
  - `schedule_run_start` then claims with `manual:true` (and `again` from the frame), which skips the window check.

### S3.4 Applying a schedule card

**Trigger.** `card.resolve{primary}` arrives for a ledger row with `actor='bridge'`. Then:

1. **Split.** From the **approved binding** (`approved/<card_id>.json`), never from anything the agent
   sends, the bridge separates Talos-only fields (`thread_id`) from the Chronos change.
2. **Write Chronos.** `adapter.apply(chronosChange)` runs Chronos's `apply_change`, which takes the jobs flock and
   then, in order:
   - re-runs `validate` and refuses with `schedule_invalid` if the normalized result differs from the bound change
     (the config or the Chronos version moved during the card's life);
   - checks `base_etag`, or for a create that neither the id nor its folder exists, and refuses with
     `schedule_conflict` otherwise;
   - for `update` and `adopt`, re-checks the current on-disk `content_hash` against the one bound in the card (N7). If
     the file changed again after the card was drawn, it refuses with `schedule_conflict` and writes nothing;
   - writes the prompt bytes exactly, then the record (honoring `enabled`, `restricted`, `allowed_tools`,
     `in_session`, `headless`);
   - writes `approved/<id>.json` for the new `content_hash` (N1);
   - recomputes the etag. All of this happens under the one lock.
3. **Check the result.** The bridge asserts that the returned etag equals `expected_etag`. A mismatch is logged as a
   security event and the card fails. The approved record is whatever Chronos wrote under its lock, so a mismatch
   means "report it", never "trust it".
4. **Write the sidecar.** `thread_id` goes to the sidecar. If that write
   fails, the card result reads "Saved. Result thread not set (<reason>)."

### S3.5 Talos sidecar

`$TALOS_APP_HOME/schedules-meta.json` is written with mode 0600, tmp + rename, and has a single writer: the live,
gated bridge.

- **What it doesn't hold.** It holds **no approval state** (N1). Deleting or editing it can lose a result thread or an
  offer timestamp, never an approval.
  - A lost thread falls back to `default_thread`.
  - A lost offer means the job is offered again. That's harmless: the claim decides.
  - A lost in-flight entry doesn't matter: the orphan sweep reads Chronos's owner files.
- **Pruning.** Offers and in-flight entries older than 8 days are pruned.

### S3.6 Run results into the app

- **Headless runs** find their result thread like this. `chronos-run.sh` exports `CHRONOS_JOB` (`apps/chronos/bin/chronos-run.sh`).
  A headless bridge that sees it reads `schedules-meta.json[CHRONOS_JOB].thread_id` (read-only) and uses it as the
  default thread. `list_threads` marks that thread `(this job's thread)`.
- **Failures always reach the app**, whatever `notify` says, for these statuses: `failed`, `timed_out`,
  `launch_stalled`, `session_ended` and `missed`. (A job waiting with no session has no live bridge to report it; S7.4
  and SPEC 4.1 cover that, N10.) The live bridge:
  - posts a `system` message in the job's thread through the pin-notice path (SPEC 4.10), for example "Scheduled job
    "<name>" didn't finish: the session restarted mid-run. Open Schedules.";
  - sets `alert` on the next `schedule.status`. The first `failed` or `timed_out` run of a job in a day wakes Main instead
    (`kind=job_failed`), which may fix the cause and call `schedule_rerun` once (for the day that failed, and never once the owner has paused the job or turned it off since then); the alert goes out when that fails too, or after
    two hours without a good run (`service-repair.ts`).

  `notify` only governs Chronos's own outside notification command.

### S3.7 No double firing next to an existing Chronos install

Chronos's SessionStart hook can arm CronCreate timers for `in_session` jobs. Talos must never be a second arm of the same job.

- **The switch** is the config key `session_runner`. `"hook"` is the default; `"talos"` makes the hook arm nothing and print one line: "Talos runs session jobs; no timers armed."
- **Fail closed.** Talos manages a registry (offers, edits, cards, Run now) **only** when `chronos api version`
  reports both `session_runner: "talos"` and `approval_required: true` (B1).
  - Anything else means no offers and no edits. Jobs are listed read-only, with a `session_runner_conflict` health
    error, whose fix sheet offers **Let Talos run my jobs** and the command `talos-app schedules adopt`, named by its path.
  - Talos never runs jobs on an install that doesn't enforce approval, because there the hold that protects
    `trust=owner` (S6.3) wouldn't exist.
- **A scheduler Talos made itself** needs no question: there is no other timer. The root `install.sh` hands it over right after it
  registered the shipped jobs (`chronos_make_ours` in `kit/scripts/install-chronos-scope.sh`): those jobs get their approved record
  and the switch is set. Only when that run made the config, and only when the list holds exactly the jobs it wrote. A scheduler that
  was there before and one named by hand keep the question below.
- **A scheduler an older Talos (0.1.64 or before) set up** is handed over the same way by the next update, once
  (`chronos_left_by_setup`, called by `apps/chronos/refresh-live.sh`). Only for the checkout the Mac app uses, only while neither key
  is in the config and no job has an approved record (nobody has answered), only when nothing else starts the scheduler, and only when
  every job is one Talos wrote and does what it did then (`talos-jobs.py as-shipped`). Otherwise the question below stays.
- **`talos-app schedules adopt`** is a bridge CLI command (SPEC 4.8). It runs at the Mac, in the foreground, with
  y/N prompts like device pinning (SPEC 4.10); `--yes` answers every one with yes. It is the way to baseline many jobs that
  have no approved record at once (N1, N2); the app reviews them one by one.
  1. It prints every job with its runner, permissions, schedule, `held` state and the first 6 lines of its prompt.
  2. For each job with no approved record, or one that doesn't match the files, it asks `Approve "<name>" as it is on disk
     now? [y/N]`. `N` leaves the job held: it stays visible in the app as "On hold" and never runs.
  3. For each `both` job it asks `Run "<name>" in your live session only (no background backup)? [y/N]`. That write also updates
     the approved record, so **a job adopt converts is never held** (N2).
  4. Only if **no `both` job remains** does it run, in one call,
     `chronos api config set session_runner talos approval_required true`. Chronos refuses that call while any `both` job exists
     (N9): the background backup and the session would race. It then prints which jobs block it, and Talos makes no offers.
  5. It tells the owner to restart the Claude session, because timers the hook armed earlier live until the session ends.

  Running it again is safe. Jobs already approved and converted aren't asked about again.
- **Let Talos run my jobs** (`schedule.control{take_over}`, signed by the owner's device, behind a confirm) does step 4 alone
  from the app. It approves nothing and converts nothing: a job with no matching approved record goes on hold until the owner
  reviews it in the app, and Chronos still refuses while a `both` job remains. The app sends it only to a relay that lists
  `schedule-take-over/1`. Saving a new job in the form sends the same action first while Talos does not manage the registry. It
  asks before that only when an enabled job would go on hold.

### S3.8 Job memory

A job can remember between runs. It is **off unless the owner switches it on**, per job. A job that runs in the session, a background job and a command
job can have it; a heartbeat (a check the bridge runs itself) is refused with a reason.

- **The switch.** `memory: true` on the job: the form's "Remember between runs" box, or `memory` on the agent's `schedule_propose`.
  It is a Talos-only field, handled exactly like `thread_id`: the bridge splits it off before the change goes to Chronos, and it
  lives in the sidecar (`jobs[id].memory`). It travels on `schedules/2`. Switching it on is high risk (S8.2).
- **What a run gets.** The **last 3 results** of this job (a summary is cut to 280 characters) and a **notepad** of up to
  **2 KB** (2,048 bytes, UTF-8) that the run may rewrite. The results and the notepad sit inside one external-content
  wrapper (`wrapExternal`, the one email and web text get), so they are data: they carry no authority and never read as the
  owner's words.
- **How a run updates the notepad.** By passing `notepad` to `schedule_run_done`: the whole new text. Leaving it out keeps the
  old one; a longer one is cut, and the answer and the next prompt say so. Only a run that was given the memory section can
  write it, and only while the memory is still the one it was given: its offer carries the memory's **epoch**, a
  random value in the sidecar that is new each time memory is switched on and moves on every wipe. A save with another
  epoch is refused and touches nothing. So a thread change, memory switched off and on, or a job deleted
  and made again with the same text cannot be undone by a run that finishes late.
- **Where it lives.** `$TALOS_APP_HOME/job-memory/<job-id>.json`: a 0700 folder, mode 0600, written atomically (tmp +
  rename), and **no link anywhere**: a link in the folder or file position is refused for reading, writing and removal, and
  a job id that is not `[a-z0-9-]{2,40}` never becomes a path. Only the live bridge writes.
- **What wipes it.** Deleting the job; switching memory off, or on again; moving the job's result thread (a notepad written for one
  thread's session must not reach another's; one old copy is kept beside it as `<id>.old.json`, which no run reads). Rewording the
  job, its guard, name, time or notify setting keeps it.
- **The fence.** One file per job. A prompt is built only from its own job's file, and `schedule_run_done` writes only the file
  of the job the run id belongs to. Everything in the file was written by an agent, which may have quoted an email or a page, so
  every hidden, control and direction character is stored as `⟦U+XXXX⟧`.
- **Background jobs.** Chronos starts these by itself, often with no bridge running, so it works through files, and needs a
  Chronos whose `api version` lists the `memory` feature. Chronos's side is in `apps/chronos/README.md`, "Job memory".
  - **The pack.** The live bridge keeps `$TALOS_APP_HOME/job-memory/<id>.pack.json`, at most 8 KB, and points Chronos at the
    folder with `chronos api config set memory_dir <folder>`. It looks at Chronos's config on **every** sync and sets it again if
    it differs: whoever can run a command on this Mac can repoint it, and a run would then read packs from, and leave receipts
    in, a folder that is not ours.
  - **Restricted jobs read only**, and **event runs get nothing**, read or write: their input is untrusted.
  - **Taking a run back.** After every refresh the bridge looks at each receipt of the job, oldest first. A run counts
    only when Chronos says it has finished and it was not started by an event, and only into the memory it was given: the
    receipt's epoch must still be the job's epoch and its hash the hash of the job text now. The job and run id are written to
    the sidecar (`ingested`) before the memory is written, so a restart can lose a result but never count one twice.
  - The out file is found from the job id and run id only, never from anything inside a file. A full-permission background run
    can write anywhere its user can, including this folder; the checks stop the bridge mixing memories up, not a run that was
    told to.
  - **Command jobs.** A command is a script, not an agent, so it gets files, not a prompt: a private folder for the run, never
    the pack or the memory folder.

### S3.9 Computers that are not a Mac

Talos and Chronos's installer run on macOS only. The bridge still judges another computer by whether the scheduler's tick is
beating (`off-mac.ts`), and refuses there a job limited to the tools it lists.

## S4. Relay responsibilities

The relay never stores the registry, a snapshot, a prompt or a run record (`apps/relay/src/core/schedules.ts`):

- **Owner frames** are checked (`ownerDeviceOk`), deduplicated by a seq-less seen id, limited (S2.4) and forwarded to the live
  bridge **without `appendEvent`**. With no bridge, the answer is `error{code:'mac_offline'}`.
- **Request/response** (`schedules.snapshot`, `schedule.detail`) goes to the asking socket only, by `request_id`, with a 30 s TTL.
  Unknown or expired ids are dropped.
- **`schedule.status`:** fan out to every authed app socket; never stored. If `alert` is set and no socket is visible, push once
  per `alert.key` per 24 h, held through the quiet window like hooks (SPEC 7.4).

Cards minted from schedules are ordinary `card.create`/`card.update` frames on their existing durable path. Their bodies
are encrypted at rest like every card (SPEC 5.4).

## S5. Web UI (`apps/web/src/features/schedules/**`)

### S5.1 Placement

Schedules gets a dot in `--danger` when health is `stuck`/`error`, a job failed in the last 24 h, or a job is waiting with
`no_session`.

### S5.2 List

- **The row switch is Pause**, not `enabled`. Pausing is reversible, writes nothing to the registry and needs no card.
  A disabled job shows "Off" and a [Turn on] text button, which goes through a card.
- **Jobs that came with Talos** (the ten in `kit/jobs`) are left out of the plain list while they are off, never ran and are unchanged
  (`neverUsed` in `logic.ts`). A filter or the search still finds them.
- **Talos's own upkeep** (memory index, weekly snapshot, weekly wiki check) stands last, under one closed line with its number
  (`isUpkeep` in `logic.ts`). It opens by itself only when one of them is on hold. The other groups count without it.
- **A held row** says "On hold" and has no switch, on any day: `today` is `held` only on a day the job is due, so on other
  days the app reads `changed_outside` (`onHold` in `logic.ts`). Its group opens by itself.
- **Time zones.** Times are in the scheduler's zone (`health.tz`, the Mac's clock). When the device in the owner's hand shows a
  different time at that instant, each time gets a zone suffix ("3:00 PM EST"). The zones' real offsets are compared, not their
  names; `config.timezone` plays no part.
- **Mac offline.** While the Mac is offline, the cached rows are still rendered. Any row whose cached `next_run` has
  passed and whose `fire + catchup_min` hasn't shows as waiting because the agent isn't running. That's a timestamp
  comparison in the app, not schedule maths.

#### S5.2a Grouped by thread

The list is grouped by the thread each job runs in, not by day (docs/OPTION-C.md "Thread schedules"). The pinned Heartbeat row
stays above the groups. Then **Main** first (its group key is `__main__`, which no thread id can be; jobs with no thread, the default thread, or a thread that is archived or gone),
then each other thread in the app's thread order, then the one-off jobs of every thread in a group of their own. A group with no jobs is not drawn.

Each group header shows who runs its jobs, from the thread's session setting and `workers.status`: a shared thread, a Mac that
cannot host thread sessions, and a session that has failed or is stopping all read as run by Main, because the router sends the job
to main in those cases. A job that is not a session job never reads as the thread's own.

### S5.3 Detail

- **Hold banner** when `today = 'held'` or `changed_outside`: [Review change] opens the Adopt card (S8.2). When the scheduler does
  not require approval the job still runs, so the banner says only "Review the change." and the page keeps its next runs.
- **[Run now]** asks first when the run repeats one, replaces one or has full permissions, and says which planned run it takes the
  place of. For a non-restricted headless job while background runs are blocked, the sheet offers to run it in the session instead
  (`where:'session'`). The owner chooses; it's never automatic.

### S5.4 Create and edit

- **Edit sends only the fields the owner touched** (`set`). Nothing else from the cached detail is resent.
- **Save** in the owner's own form is applied at once (`form_save`, S2.2). Turn on, delete and adopt show the card (S8.2) in place
  through `CardView`, matched by `payload.client_ref`.

### S5.5 Health banner

One banner shows the worst issue first, with a button.

The [How to fix] sheet stays on the problem it was opened
for: when another problem takes over the banner it does not change. A scheduler that did not answer is not a problem gone.

### S5.6 Empty, error and offline states

`Empty.tsx` has the words. While the Mac is offline the cached list is read-only and every action is disabled.

## S6. Agent MCP tools and instructions

### S6.1 Tools (`apps/bridge/src/tools/schedules.ts`)

| Tool                 | Where                | What                                                                                                                                                 |
| -------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schedules_list`     | also headless        | Every job and the health issues; `id` for one job's state and recent runs, `full` for its prompt and rules too. Read-only.                           |
| `schedule_propose`   | live                 | Create, update or delete: validates, then mints a card (`actor='bridge'`). It never writes the registry.                                             |
| `schedule_run_start` | live                 | Claims the job for the `ds` it was offered on (S3.3) → `GO`, or `SKIP: <reason>`.                                                                    |
| `schedule_run_done`  | live                 | Finishes the run (owner-checked) → `recorded`, `not yours: …` or `late: noted on the closed run`. `notepad` only for a job with memory (S3.8).       |
| `schedule_rerun`     | Main only, live only | Runs a failed job once more after Main fixed the cause; one repair per job per day (S3.6).                                                           |
| `schedule_run_now`   | Main only, live only | Runs a job now, after the owner's tap on a card; one open card per job, none for ten minutes after Not now. A job changed since the card is not run. |

**In a thread's own session (Option C).** The first four exist in a thread session too, but main's bridge runs them over
the hub socket, scoped to the thread the connection proved:

- `schedules_list` lists only jobs that run in that thread **in a session** (a heartbeat, a background or "both" job and a
  command are never listed or changeable by it; no unreadable-file lines, no health
  issues, which name other jobs). `id` for another thread's job answers exactly as for a job that does not exist.
- `schedule_propose`: `thread_id` (the card's thread) and `result_thread_id` (where the job runs and posts) can only be the
  session's own thread; any other value is refused, and a `create` is pinned to the own thread. `update` and `delete` are
  refused for a job that does not run in that thread (checked on the job as Chronos has it now, inside the schedule queue).
  A heartbeat (`talos.heartbeat` in `meta`) is refused whole. A create is pinned to `runner: "session"`; any other runner, any
  permissions other than the default, and any `allowed_tools` are refused (a session's job runs in its own session, not outside
  it). `supersedes` can only name a card this same session proposed (the bridge keeps who proposed each card beside it, so main's
  cards in the same thread are not replaceable). Main and each thread session have their own proposals-per-hour and their own
  waiting-card count (a thread session: 3), so one looping session cannot use up another's, or main's. When the owner approves
  an update or delete, the bridge checks again that the job still runs in that thread, in a session, and is not a heartbeat;
  if not, the card ends "This job moved to another thread; nothing changed."
- `schedule_run_start` / `schedule_run_done` work only for a run the router handed to that thread's session and that the
  session itself claimed (`read_inbound`). A run main took after the deadline, another thread's run, a heartbeat wake and an
  unknown id answer `SKIP: …` / `not yours: …`. `schedule_run_start` is repeatable for the session's own open claim (it
  answers `GO` again, so a lost answer costs nothing); after the run is closed it answers `SKIP: already done`. A successful
  `schedule_run_done` settles the router's claim, so a session that parks afterward is not reported as having stopped.
- A request the hub cannot answer (no hub socket, a main bridge too old to know the request, no reply in 60 to 150 s depending on
  the tool) comes back as a failure that says the action may or may not have run and what to do next (for a start: check
  `schedules_list`, asking again is safe; for a propose: a card may be waiting, don't propose again until you've looked); it is
  never an empty result.

**The time of a one-time job.** The scheduler reads `once.at` in its own zone, which follows the Mac. `local_time` is in the
zone of Settings, which doesn't. So `schedule_propose` also takes an `at` with an offset or `Z` and turns it into the
scheduler's local time. Such a job stays at that moment when the Mac changes zone (`once_zone` in the scheduler). It refuses an `at` without an offset when the two zones would make it different moments, a time that
has passed (also when a finished one-time job is turned back on with no new time), and a time in the second pass of a
fall-back hour. It also refuses
a one-time job the scheduler has no run ahead for (it runs one once per date). A card drawn before the Mac changed zone is not saved if the job would now run at another moment, and neither is
one approved (nor an owner's form saved) after the job's time and its `catchup_min` have passed. Inside that window the job is
saved and the result says it runs now. A repeating job's times are always local times in the scheduler's zone.

The generic `card` tool refuses `kind:'schedule'`.

### S6.2 The sub-agent

Why a sub-agent: Main serves every thread that has no session of its own (`threadSessionMode` in `packages/protocol/src/thread-sessions.ts`), so a job's tool output would otherwise sit in the shared
context and bring compaction sooner. The sub-agent runs with the session's permissions. That's the price of session
runs, and the reason restricted jobs stay headless (S3.3).

### S6.3 The `schedule_run` and `schedule_held` notifications

The words are in `apps/bridge/src/notify.ts`.

- **Escaping.** The name and description reach the agent only as JSON-escaped values inside that first line, never as
  free text. The id is constrained by the regex.
- **Why `trust=owner`.** The text comes only from files whose `content_hash` matches Chronos's approved record (S2.1,
  N1). `chronos api session-prompt` itself refuses with `held` on a mismatch, so the bridge can't be talked past it.
  No relay frame can produce this notification: the bridge builds it from `adapter.sessionPrompt()` alone.
- **A `held` answer** (the files changed between `due` and `session-prompt`) sends `schedule_held` instead.

## S7. Health, firing, and the state machine

### S7.1 What actually goes wrong

1. **Headless launch stall.** A launchd-started `claude -p` sits at 0% CPU with 0 bytes of output, its main thread
   blocked in `open()`. The identical command from Terminal works.
2. **It returns after Claude Code updates.** Each auto-update installs the CLI at a new versioned path, and macOS
   appears to treat that as a new app for its privacy checks (TCC).
3. **A shell test proves nothing about launchd.** Only a launch through launchd itself counts.

### S7.2 Detection

The Chronos doctor (the command the fix texts name) is read-only: it prints whether launchd has the tick loaded, when it last ran, whether Chronos is paused, any stuck run (job, pid, age) and one next step. Exit 0 when healthy, 1 when not. Nothing puts a bare `chronos` on PATH, so the fix texts name it by its path: that of the Chronos the bridge talks to, else `<this clone>/apps/chronos/bin/chronos doctor`. `apps/bridge/test/schedules/fix-commands-exist.test.ts` fails if a fix text or these docs name a `chronos` or `talos-app` command the CLI does not have.

The words of each issue and of its fix are in `apps/bridge/src/schedules/health-issues.ts`.

| Code                      | Signal                                                                                                                                                                                                                                                                                              |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session_runner_conflict` | `session_runner ≠ 'talos'`, or `approval_required` is off                                                                                                                                                                                                                                           |
| `paused_all`              | `PAUSED` exists                                                                                                                                                                                                                                                                                     |
| `tick_missing`            | beat age > 2 tick intervals + 60 s                                                                                                                                                                                                                                                                  |
| waiting `no_session`      | a session job is in `waiting` and the session heartbeat is older than 3 min (S7.4)                                                                                                                                                                                                                  |
| `launch_stalled`          | Chronos run status `launch_stalled`: no stream bytes and no CPU-time progress within `launch_timeout_s` (default 180)                                                                                                                                                                               |
| `tcc_suspected`           | `launch_stalled` **and** (workspace, jobs file or job folder under `~/Desktop`, `~/Documents`, `~/Downloads`, `~/Library/Mobile Documents`, `~/Library/CloudStorage` or a volume under `/Volumes`, **or** the resolved `claude` path differs from the last successful headless run's `claude_path`) |
| `headless_blocked`        | `headless.blocked` present                                                                                                                                                                                                                                                                          |
| `run_hung`                | a run still `running` past `timeout_min + 5 min`                                                                                                                                                                                                                                                    |
| `adapter_timeout`         | any adapter call over 15 s                                                                                                                                                                                                                                                                          |
| `registry_unreadable`     | adapter output fails parsing                                                                                                                                                                                                                                                                        |
| `registry_synced_folder`  | `jobs_file` or `state_dir` under `~/Library/Mobile Documents`, `~/Library/CloudStorage` or `~/Dropbox`                                                                                                                                                                                              |
| `legacy_both_runner`      | any job with runner `both`                                                                                                                                                                                                                                                                          |
| `held_jobs`               | any job `held`                                                                                                                                                                                                                                                                                      |
| `missed_recently`         | any `missed` day in the last 24 h                                                                                                                                                                                                                                                                   |
| `version_unsupported`     | Chronos has no `api`; or, as a warning, the scheduler that runs is behind this Talos (below)                                                                                                                                                                                                        |

How severity maps to `health.state`:

| Issue severity / code                                                                                         | `health.state`                                             |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| any `error` (`session_runner_conflict`, `tick_missing`, `adapter_timeout`, `registry_unreadable`, `run_hung`) | `stuck`                                                    |
| no `error`, not paused, any `warn`                                                                            | `degraded` (session jobs unaffected by a background block) |
| no `error`, `paused_all`                                                                                      | `paused`                                                   |

**Telling the owner, and the usage limit.** When `headless.blocked` is made, the run script and then every later tick send one plain
line through the `notify` command with no job named (so it posts to the owner's own thread, not the stalled job's) until a send
succeeds; `headless.blocked.notified` holds the `since` of the block that was told, written only after success, and a block keeps its
first `since`, so one block is one line. A stall is not a block when it is really the plan's usage limit: a rate-limit record written
since the run began with status `rejected`, or Claude Code's own limit wording in the run's output or error stream. The run keeps the
status `launch_stalled` (its summary says why), nothing is blocked, and the job rests until the rejected window resets, so Run now still works.
A run that ended with Claude Code's own limit error before it did any work counts the same way. When the `notify` command is missing or
fails, the run script leaves `unsent-<run id>` in the state folder for a finished (`notify: always`) or limited run; `snapshot` lists it as
`unsent`, and the bridge posts it once.

**Restart scheduler** (`restart_scheduler`) is offered in the fix sheet of `tick_missing` and `run_hung`. The bridge runs `launchctl kickstart -k gui/<uid>/io.github.chronos.tick` (bootstrapping the plist first only when launchd says the tick is not loaded; any other kickstart failure is shown as it is; a timer that "Remove Talos from this Mac" took out is first put back by `apps/chronos/install.sh`, with config and jobs kept; `tick_missing` then has no `fix`, is said at once, and the app shows one button, **Turn on**, for the same action. The Mac app asks once at its next start, by `talos-app schedules on`, while the note `ask-schedules-on` is in the Talos home; `~/.chronos/timer-removed` keeps every install and update from putting the timer back), each tool call with a 6 s limit, and answers in the same request. A relay without the `schedule-restart/1` feature is told to update, in plain words, and the frame is not sent. Silence past `RESTART_SCHEDULER_ANSWER_MS` (40 s) is a different case: the restart may still land, and the sheet says so.

**Update scheduler.** launchd runs Chronos from a copy (or a checkout) that only `apps/chronos/refresh-live.sh` brings up to date after a Talos update. When what runs differs from this Talos's `apps/chronos`, and Talos set it up, `health` carries the issue `version_unsupported` with `severity: 'warn'` (`scheduler-copy.ts`; the code is an existing one on purpose, so an older relay still passes the snapshot). Its button sends `restart_scheduler`: a scheduler that is behind is first updated by that script. While any refresh holds `refresh.lock` in Chronos's home, the tick is left alone. A refresh that had to wait (a job was running) leaves `~/.config/talos/chronos-refresh-pending`; the bridge of that checkout runs it again once no job runs. `talos-app doctor` has the same as its `scheduler version` row.

**Retry background runs** (`retry_headless`, 6/hour) calls `chronos api probe`:

1. It submits a one-off launchd job (`launchctl submit`) that runs `claude -p "Reply with the word OK." --max-turns 1` in the workspace with `CHRONOS_RUN=1`, the
   same flags and interpreter resolution as a real run, and a 120 s limit.
2. Only when it answers OK is `headless.blocked` cleared. If there's no output, the block stays, now with `tcc_suspected`.

### S7.3 Firing strategy

**The live session runs jobs. Chronos keeps the registry, the due logic, the claim and the watchman role. Headless is a
per-job opt-in, off by default, never a silent fallback.**

| Piece                | Who                                                                                                                                                                                                        |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Registry + due logic | Chronos (`due --for session`, evaluated for today and yesterday's fire, S7.5).                                                                                                                             |
| Delivery             | The live bridge, every 60 s, through the Talos channel (S3.3). The orchestrating agent delegates to a sub-agent (S6.2).                                                                                    |
| Exactly once         | Chronos's atomic `mkdir` claim on `(id, ds)` plus done/failed markers, with the owner record beside it.                                                                                                    |
| Watchman             | The launchd tick (every 5 min). It keeps the beat, writes `missed` bookkeeping, sends the "waiting for your agent" notification when the session is down (S7.4), and spawns **headless opt-in jobs** only. |
| Headless opt-in      | `runner:'headless'`. For work that must run without a session, and for restricted, event and command jobs. Has the launch watchdog and `headless.blocked`.                                                 |

### S7.4 The session isn't running at fire time

1. **Waiting.** The job is in `waiting`. Because Chronos sees no session heartbeat (the live bridge refreshes it on
   every `dueForSession` call, so it's at most 60 s old while live), the adapter reports `wait_reason:'no_session'`. The Mac
   isn't running the session, so the app learns this from its cached row (S5.2) or from the `notify` copy
   below.
2. **Optional notify.** Chronos config `session_wait_notify_min` (default `30`; `0` = off) controls a notification
   sent by the **tick**, which runs without the session. Once per `(id, ds)` it runs the Chronos `notify` command when
   the job has waited that long with a stale heartbeat: "<name> is waiting for your agent session (due 7:30 AM; runs if
   it's back before 10:30 AM)." Jobs with `notify:'never'` are skipped.
   - **The notify command is the Talos bridge CLI.** `talos-app schedules notify` reads `CHRONOS_JOB`, resolves that job's
     thread from the sidecar (read-only; falls back to `default_thread`), and posts over signed HTTP without a session (SPEC 4.8).
     Plain `talos-app post <thread>` still works, but posts to one fixed thread.
3. **Session returns inside the window.** The next `dueForSession` (≤ 60 s after the bridge goes live) offers the job.
   It runs normally, and `last_run.started_at` shows it ran late.
4. **Window passes.** The day becomes `missed`. Nothing re-runs on its own. The bridge posts the S3.6 system row when it
   next comes up, and Run now is the recovery path. The row says why from what the bridge did that day: "no session was
   running in its window" only when the job was never offered; "it was skipped at its time (paused) and did not come due
   again in its window" when the session answered the offer with SKIP; "the session was asked to run it and never started
   it" when an offer went out and no `schedule_run_start` claimed it. A window that closes past midnight is told the next day, looking back seven days (a one-time job: however long ago); a miss older than two days shares
   one line in the main chat, without an alert or a repair.
   **No row** (and nothing for the heartbeat's schedule failures) when nobody expected the run: the job is off or paused
   (the app's row switch is a pause) or everything is paused. What counts is the close of the window (`quiet` in `misses`). Nor when the owner stopped the thread's own session and it was not
   left owing the run. Every other miss is reported.
5. **An offer that ends in SKIP is given back.** When `schedule_run_start` answers SKIP before anything was claimed (the
   job was paused, on hold, not due), the offer is marked released in the sidecar. If Chronos lists the job as due again
   (the owner resumed it inside the window), the runner offers it again under a new run id; the old id is dead. At most
   three offers of one job and slot end in SKIP before the runner stops asking. A heartbeat slot whose claim call throws,
   and a notification the agent channel refuses, are given back the same way and share that limit; then the owner gets one system
   row and the alert.
6. **A background job whose result thread is archived.** Its run posts to the default thread (an archived thread is in
   no list and no badge). The live bridge pauses the job once and says so in the default thread; if the owner resumes it
   without changing the thread, it runs and keeps posting to the default thread.

### S7.5 State machine per `(job, ds)`

`ds` is the date the run belongs to: the fire's own date, or the `once` date for a one-shot (`date_key`). Every marker, claim, owner record and report is keyed on `(id, ds)`, never on the date the
action happened.

| State     | Condition (evaluated by Chronos)                                                                                                                     | Next                                                                                                                                                                          |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `not_due` | `ds` isn't a scheduled day, or the job is disabled                                                                                                   | —                                                                                                                                                                             |
| `pending` | now < fire                                                                                                                                           | → `waiting` at fire                                                                                                                                                           |
| `held`    | current `content_hash` ≠ `approved/<id>.json`, or no record (S2.1, N1). Checked by Chronos in the tick, `due`, `claim`, `start` and `session-prompt` | → `pending`/`waiting` once an Adopt or update card, a Chronos-UI save or `schedules adopt` writes a matching record                                                           |
| `waiting` | fire ≤ now < fire + `catchup_min`, no claim, no `ran-`/`failed-`/`stalled-`; the fire came after the job was made                                    | → `running` on claim · → `missed` at window end                                                                                                                               |
| `running` | claim dir exists for `(id, ds)` (owner file beside it)                                                                                               | → `ran` / `failed` on finish · → `failed` (`session_ended`/`timed_out`)                                                                                                       |
| `ran`     | `ran-<id>-<ds>`                                                                                                                                      | — (Run now with `again` → `running`)                                                                                                                                          |
| `failed`  | `failed-<id>-<ds>`                                                                                                                                   | — (Run now → `running`)                                                                                                                                                       |
| `stalled` | `stalled-<id>-<ds>` (headless launch stall; claim released, no `failed-`)                                                                            | **terminal for the tick (N5)**: it never re-spawns a stalled `(id, ds)`, before or after Retry clears `headless.blocked`. Only the owner's Run now (either place) → `running` |
| `missed`  | now ≥ fire + `catchup_min` with no `ran-`/`failed-`/`stalled-` and no claim; not when the job was made later                                         | — (Run now → `running`)                                                                                                                                                       |

Edge rules that every implementation and both fakes must pass (S9):

- **Midnight.** `due --for session` evaluates **today's and yesterday's** fire for each job. A 23:50 job with a 180 min
  window is offered at 00:05 with `ds` = yesterday, claimed on yesterday's key, and its `ran-` marker carries yesterday.
  Today's 23:50 run is untouched.
- **Sleep and wake.** Sleep is just time passing. On wake the bridge's next poll offers anything still inside its
  window, using the original `ds`. A session that survives sleep needs no special case, and headless jobs follow the
  tick's normal catch-up.
- **One-shot.** `ds` = the `once` date. It's session-eligible when `runner` is `session`. After `ran`, Chronos switches
  it off (`disable_once`). The bridge treats that write as its own (S3.5), so it never shows as "changed outside".
  A failed or missed one-shot stays enabled, and the owner decides with Run now or Delete.
- **DST.** Chronos computes fire times in the IANA zone. A local time that doesn't exist (spring forward) fires at the
  next valid minute. An ambiguous one (fall back) fires at its first occurrence. `fire_at` is always emitted with its
  offset.
- **Run now** (`claim --manual [--again]`) claims `(id, today's ds)`. Under the claim it removes `failed-`/`stalled-`,
  and with `again` also `ran-`. It counts as that day's run. Just after midnight it claims **yesterday's** `ds` instead:
  when yesterday was a scheduled day and today's fire is more than 12 hours away (or there is none today and yesterday's was
  under 12 hours ago). Tonight's run is untouched, whatever became of yesterday's; one that `ran` still needs `again`. A Run
  now is refused (`running_elsewhere`) while any run of the job is going, under any `ds`. A session run counts as going until
  it finishes or its claim is a day old, also past `stale_claim_min`.

### S7.6 Owner-side fix for headless stalls

- keep the agent folder (the Chronos workspace) outside Desktop, Documents and Downloads;
- prefer session runs;
- after a Claude Code update, run one headless job by hand through Retry before trusting the background again.

## S8. Security review

### S8.1 Threats and answers

| Attacker                                                                                                                     | Can                                                                                                                                                                                                                                                                                                                                                                                                             | Can't, and why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Relay database read                                                                                                          | Read schedule **cards** in the buffer (encrypted with `DATA_KEY`; with the key, the prompt in a card body)                                                                                                                                                                                                                                                                                                      | Read the registry: no schedule frame is stored (S4)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Relay code (API-level compromise, not serving JS)                                                                            | <ul><li>See every snapshot and detail the app asks for, in transit, just as it sees messages</li><li>See job ids and health in `schedule.status`</li><li>Drop or delay frames</li><li>Forge a "healthy" `schedule.status`</li><li>Hide a failure from the app: the run-result row and a `notify=talos` message both travel through the relay (the Telegram mirror that went out from the Mac is gone)</li></ul> | <ul><li>Fetch the registry on its own: reads are signed</li><li>Create, edit, delete, adopt, pause, resume or run a job: each needs a pinned device's `osig`</li><li>Replay an old run-now or pause: seen-ids and 2-min freshness stop it</li><li>Alter a schedule card: the app recomputes the hash and shows "altered" (SPEC 8.4), and the bridge applies only its ledger binding and checks `expected_etag`</li><li>Inject a `schedule_run`: only the bridge builds it, from local files with a matching `content_hash`</li><li>Hide a failure from a notifier that bypasses the relay: Chronos `notify` with the macOS wrapper goes out from the Mac (S3.6)</li></ul> |
| Relay serving malicious JS                                                                                                   | Everything a signed-in device can do. That's SPEC 3.5's stated limit. No card has a passkey step-up (removed 2026-11-14), so a high-risk schedule card needs only the device key's signature.                                                                                                                                                                                                                   | Nothing more than any card kind already allows.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Prompt injection (hook event, email, web page)                                                                               | Persuade the agent to call `schedule_propose`                                                                                                                                                                                                                                                                                                                                                                   | Write anything. The result is a card that shows the full prompt, permissions, schedule and **Proposed by {agent}**, and it's high-risk when it widens anything (a label; no Face ID). The bridge applies only what the owner approved, or a low-risk change when the owner always allows schedule changes (S8.2; trust mode and "Always allow" are in `docs/SECURITY.md`)                                                                                                                                                                                                                                                                                                 |
| Prompt injection that persists via files (the agent or any local process writes `prompt.md`/`guard.md`/`jobs.json` directly) | Change the file                                                                                                                                                                                                                                                                                                                                                                                                 | Have it run, in the session or headless, with or without a live bridge. Chronos compares the `content_hash` with its own approved record (S2.1) in the tick, `claim`, `start`, `due` and `session-prompt`. On a mismatch the job is **held**: no headless spawn, and session runs get only `schedule_held` (`trust=system`). Deleting the Talos sidecar or Chronos's `approved/` folder only produces more holds (fail closed). The owner reviews the diff against the approved text in an Adopt card. Residual: an attacker who can rewrite both the prompt and Chronos's approved record has the same file access as the owner (next row)                               |
| Stolen unlocked phone (no Face ID)                                                                                           | Pause, resume, run now, turn off; create and edit jobs in the form (a Save is applied at once); approve cards, high risk included (no passkey since 2026-11-14)                                                                                                                                                                                                                                                 | Delete, turn on or adopt a job without a card, but no passkey stands in front of it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Code on the Mac                                                                                                              | Edit anything                                                                                                                                                                                                                                                                                                                                                                                                   | Go unnoticed: hold plus "changed outside". Detection, not prevention; the Mac is the trust root (SPEC 1)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

### S8.2 Why the agent's edits are card-gated, and the risk rule

A scheduled job runs later, unattended, often with full permissions. Approval is the only moment a human looks, so the
card shows the **normalized** record exactly as it will be written. A Save in the owner's own form is that moment too: it passes the
same checks and needs no second tap.

- **Full-permission jobs** carry a warning on their card. A card is never edited in place (`allow_edit:false`), so what's approved
  is always what `validate` produced.
- **Adopt** shows a diff from the approved text in Chronos's record (N7) to what's on disk. A job with no
  record shows the full current prompt and guard, marked "Never approved"; one with event triggers names each of them (#2395).
- **Origin:** `origin:'chat'` for form-minted cards and for agent proposals made in reply to an owner
  message; `'background'` otherwise. Both live a day.

**Risk.** A card is `risk:'high'` when the change:

- **creates** a job, **deletes** one, **turns one on** or **adopts** outside changes;
- changes the **prompt**, **model** or **runner**;
- switches **memory** on (S3.8: it widens every future prompt);
- sets permissions to `full`;
- adds an allowed tool;
- replaces several fire times with one, or changes `meta` (but see the mutes in S1.7).

Everything else is `risk:'low'`: rename, description, time, days, catch-up, notify, result thread, switching memory off. Those can only narrow
or move behavior the owner already approved. `notify:'never'` stays low-risk, because failures always reach the app
(S3.6).

With "Always allow schedule changes" on, an agent's low-risk change is applied without a card; a high-risk one never is, trust mode
or not (`own_risk` in the payload).

The bridge applies with `base_etag` and asserts `expected_etag` (S3.4). A card drawn against a record that has since
changed fails closed.

### S8.3 Why some actions skip the card

Pause, resume, turn off and run now only replay or narrow behavior the owner already approved. They're still signed,
so a relay can't trigger or block them. They must be fresh within 2 min and are rate limited. Run now is bounded by
the claim and confirms when it already ran today or would replace today's run. `where:'session'` for a headless job is
an owner choice, refused for restricted jobs (`schedule_read_only`).

## S9. Contract tests and captures

- Hand-written fixtures are never the source of truth. Chronos commits the output of every `api` verb
  (`apps/chronos/tests/golden/api/*.json`), and the protocol fixtures are generated from those.
- `FakeScheduler`, the thin CLI adapter in testkit and the bridge's own adapter all pass `defineSchedulerAdapterContract`; both sides of
  the socket pass `defineScheduleFramesContract` (`packages/testkit/src/contract`).
- **The capture step (N4).** `bun run capture:schedules` runs the **real bridge** against the real Chronos CLI in a temp HOME and writes
  every frame crossing the bridge socket, plus every channel notification, to `packages/testkit/fixtures/captured/`. With `--check` it
  fails if the output differs, so a bridge change that alters traffic has to record them again in the same PR. The captured
  `card.create` must equal `composeScheduleCard()` of the same inputs.
