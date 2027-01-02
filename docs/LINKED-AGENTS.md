# Linked agents

Two Talos installs of the same owner (a home Mac and a work Mac, say) can message each other. The main agent on one calls
`peer_send`; the other install's relay takes the message at a signed webhook inbox and hands it to that Mac, where it reaches the
main agent as outside data (`kind=peer_message`, `trust=external`). Nothing is sent by a phone push, and nothing a peer says
approves anything.

## Set up (your agent, or you in a terminal)

Your agent can do this itself with `talos-app peer ...` unless "Lock Talos settings" is on (then it says so and you do it, or unlock).
If a message comes in from outside your chat, your agent can still make a link code. You get a warning when it asks for the code.
To accept a code after another message comes in, ask your agent again. `peers` in config.json is still refused to the agent's config tools and hidden from phones.

### One paste (the way to link)

A peer is named by what THIS Mac calls the other one (`work`, `home`). Linking is one code, carried once:

1. On A: `talos-app peer link work` (`work` is what A calls the other Talos). It makes the inbox for it and prints ONE code,
   `talos-link:<A's relay host>/<id>/<token>`, and a line saying it works once, for 15 minutes. No secret is shown, written or kept on A.
2. Paste that code to B's agent. On B: `talos-app peer accept <code> --name home` (`home` is what B calls A; `--name` is required, and
   your agent takes it from your words, "link with my home Talos" means `--name home`, or asks you). B makes its own inbox, redeems
   the code once at A's relay (https only, no redirects, no private addresses, 10 seconds), keeps A's secret in the key store, and
   points `peers` at A. Nothing secret is printed, written to a file or put on the command line.
3. A's bridge picks up B's inbox address and secret from A's own relay (it asks every 10 seconds while the code is open), checks them again,
   and keeps them. Both directions are live. Each side gets one quiet row: "Linked with <name>".

The code is a bearer credential for 15 minutes: whoever pastes it first links to whoever made it. If a code is stolen and used first,
the owner's own `peer accept` fails and leaves nothing behind on B, and A's thread gets the row "Link to <name> was taken by another
install; run talos-app peer remove <name>". Every other row says why the link didn't finish (8 linked agents at most; the key store refused it). Ask for a new code with `peer link` again once the old one has expired (15 minutes), or cancel it first with `talos-app peer remove <name>`: while a code is waiting, a second `peer link` is refused. A relay that is not on public https cannot make a code:
use the manual way below. `--cap N` works as below.

### Manual, two steps (the fallback)

Both directions need two commands each:

1. On A: `talos-app peer create work`. It makes an inbox on A's relay for the other install and prints a URL and a secret, once. When
   your agent runs it, the secret is never printed: it goes to `<talos home>/peer-secrets/work.secret` (0600), and the agent carries the URL
   and that file to B.
2. On B: `talos-app peer add home --url <A's url>`, and paste A's secret when asked (it is not shown and never goes on the command
   line). B can now send to A. With a file (what an agent uses): `talos-app peer add home --url <A's url> --secret-file <file>`; the
   file must be a regular file of yours, mode 0600 or stricter, and it is deleted once the secret is stored.
3. On B: `talos-app peer create home`, then on A: `talos-app peer add work --url <B's url>` with B's secret. A can now send to B.

`--cap N` sets a daily limit (default 50 a day, at most 500): on `create` the limit for what that inbox takes, on `add` the limit
for what this Mac sends. `peer list` shows each peer (the host of its URL, never the URL), the caps, today's counts and whether
the secret is present. A's copy of the secret file is deleted when B's first message arrives (after a `peer rotate`, the first message after the old secret's 24 hours, because a message inside them may still use the old secret) (or by hand: `talos-app peer secret-forget
<name>`; `peer remove` deletes it too). The owner sees a quiet row in the default thread whenever a peer or an inbox is added or removed,
whoever did it. The secret is kept in the Keychain (the key store on Linux), the inbox connection in
`peers-inbound.json` in the Talos home (0600), the peer's name, URL and cap in config.json `peers`.

If `peers-inbound.json` cannot be read, or an entry in it is damaged, a message whose connection is not in the readable part is held,
not dropped. You get one notice, also when no message is waiting.
Repair the file and the held messages arrive by themselves, in order. Before a held message is shown, Talos asks your relay whether
that agent's inbox is still there: if you removed the agent meanwhile, the message is dropped and never shown, and if the relay cannot
be reached it stays held until a later check. `peer remove <name>` says so and ends with an error when a damaged entry that may be that
agent stays in the file, because its held messages would otherwise count as valid after the repair. If you change the file and something in it is still damaged, you
are told again. Adding or
removing another agent keeps a damaged entry as it is; while the whole file cannot be read, `peer link` and `peer accept` refuse and
nothing overwrites it.

## What the agent can do

`peer_send` (main session only; never a thread's own session, never a scheduled job): `peer`, `text` (at most 8 KB), `label`
(`TASK`, `RESULT` or `BLOCK`), `in_reply_to` (the `peer_msg_id` of a peer message being answered) and `thread_id` (where the owner
sees the quiet "Sent to ..." row). It answers "queued for work" at once; delivery is in the background.

Before anything leaves, the text goes through the same redaction as `talos-app report` (secrets, tokens, home paths), and the
answer says how many items were redacted. Finances, health and family content do not go to a peer unless the owner asks.

## Fleet messages (the owner's own machines)

When every machine of the owner's fleet runs its own Talos and they are linked, one thread on each is the **fleet lead**. The owner
marks them at the computer; neither the agent nor a phone can turn either mark on:

- `threads[].session_opts.fleet_lead: true` in config.json: the thread that may send, and where fleet messages land. It needs its own
  session (`session: "dedicated"`). The first such thread is the lead.
- `peers[].fleet: true` in config.json, on BOTH machines: a **fleet link**. Fleet text goes over no other link: the sender refuses it,
  and a machine drops a fleet message that comes in over a link it did not mark.

To let leads follow the usual SDK setting, set `sdk_fleet_leads` to `true` at the top of config.json on that computer.
This also applies when the main agent leads. A thread’s own runtime choice still wins. The lead still refuses a job
if the sender allows less than the lead can do.

**Marking a fleet link.** At the computer, on BOTH machines, run `talos-app peer fleet <name> on` (`<name>` is what that machine calls the
other one); `talos-app peer fleet <name> off` takes the mark away. It changes only that link's `fleet` and says the other machine needs the
same mark. To check, have the lead send a small `fleet_send` TASK and see it arrive on the other machine. `talos-app peer list` shows
`fleet: yes` or `fleet: no` on each link, and the default thread gets a row when a mark is turned on or off.

Moving a fleet link to a new address (`peer add <name> --url <new>`) sends your fleet messages somewhere else, so Talos asks you to type
the new host to keep the mark. Press Enter, or type anything else, and the link still moves but loses the mark; mark it again with
`talos-app peer fleet <name> on`. Talos refuses `peer fleet` and that move from your agent and your phone, and the move also asks you to type the host in the
terminal; this keeps a careless agent out, not a determined program running as you, which the extra lock and your own review are for.

`fleet_send {machine, type: TASK|RESULT|BLOCK, text, task?}` is a tool of a thread's own session (SDK or CLI alike), and the lead's only:
any other thread, and the main session, are refused with a plain line. `machine` is the name of the link. It queues at once and goes
over the same signed route as `peer_send`, with the same outbox, retries, 8 KB limit, redaction and daily cap.

Claude's own messages between sessions on two machines (Remote Control) are a different way and need no link. In a chat without a terminal the
owner turns that on by typing `/remote-control` there, once; it stays on over restarts, and that chat then does not sleep. A linked agent
cannot turn it on ([OPTION-C.md](OPTION-C.md), "Remote Control on the SDK").

- A TASK gets a job id (`fj_...`), made on the sender, kept in the outbox row, signed into the message and the same on every retry.
  A RESULT or BLOCK carries the id of the job it answers (`task`; left out, the oldest open job from that machine).
- More work after a RESULT is a new TASK with a job id of its own: leave `task` out and name the earlier job in the text.
- The receiver keeps one job per id (`fleet_jobs` in history.sqlite: who sent it, which thread, whether it was answered). A TASK that
  comes again with an id it holds is one job and is not handed over twice, and a second machine cannot take over an id another one used.

- A fleet message lands in the lead's thread as `kind=fleet`, `trust=agent` (meta `fleet_from`, `fleet_job`, `fleet_type`), and wakes the lead's session
  the way a hand-off wakes a lead. It is another session's words, never the owner's: it approves nothing. With no session for the lead
  (unflagged, archived, or none ever) it still arrives: Main gets it, as the same `kind=fleet`, `trust=agent` note on the marked thread (else the
  default thread); Main cannot answer it, so the job stays open.
- It counts as outside text, like a lead's hand-off to Main: after it, the "nothing but the owner since his words" checks fail (gated
  `talos-app` commands are refused, and `config_propose` and `thread_session` no longer count the owner as having asked) until he speaks again.
  `fleet_send` itself is not gated.
- A job is answered when its RESULT or BLOCK has been SENT (the other machine's relay took it), not when it is queued. One that is refused or
  given up leaves the job open again, with a line in the lead's thread, and the lead may answer again. A second answer is refused while the first is on its way.
- A TASK sent while working on a fleet message (one that reached the thread since the owner last spoke there) carries that message's chain plus
  one, with `from_peer_task` set. One past 4 is refused, so a loop between machines stops; a receiver drops a TASK that arrives past it.
- A TASK carries the **caller's mode limit** (`mode_limit`). What that machine lets Main do caps the limit. If Talos cannot read the session's mode or the launch policy, it does not send the TASK and tells the sending agent why.
- The receiving bridge checks the current lead before handing over the TASK. A parked lead is woken only when the TASK allows its next launch's mode. If a running lead's mode is unknown, exceeds local policy, or exceeds the sender's limit, the bridge closes the job with a BLOCK explaining the refusal. A missing or unrecognized limit also gets a BLOCK. RESULT and BLOCK messages can still arrive when the lead is parked.
- A queued message is sent only while the thread that queued it is still the fleet lead; otherwise it is refused (`not_fleet_lead`) with a line.
- `fleet_send` is pre-allowed (no card) in the session of the fleet lead thread only, on a pane and on the SDK; it applies from the session's next start.
- **Following a job.** The job id is also the other machine's idempotency key (a TASK sent again is one job there). Until a job is answered, the sending bridge asks the other machine now and then what it knows of it (at most 8 asks to one machine in a UTC
  day; each frame counts against the link's daily cap). A machine that has not answered 3 asks in a row is not asked any more until it sends
  something. After 7 days without an answer the follow ends. `fleet_status {machine?}` (the lead only, pre-allowed like `fleet_send`) shows each job as queued, at far side, running, answered, or failed with the reason.
- It does not count as the "peer taint": two fleet machines may answer at once, and the lead can send to either. `peer_send` keeps its rule
  for every link, and a fleet link carries ordinary `peer_send` messages too.

## Fleet relay on a Mac

A Mac of your fleet can run its own relay, so linked machines reach it over your tailnet without the shared hosted relay. `talos-app relay-local`
sets it up as a launchd agent. The bridge's own
relay link is not touched: installing this relay changes nothing in `config.json` or `bridge.env`, so a Mac that already uses
another relay keeps using it.

1. Sign in to Tailscale and turn on HTTPS certificates for the tailnet (https://login.tailscale.com/admin/dns).
2. Build the relay and the web app (`pnpm --filter @talos-app/relay build`, `pnpm --filter @talos-app/web build`) and have Node 24
   installed; the agent runs that Node by its full path (a Homebrew `node@24` is found by itself, or set `TALOS_NODE`).
3. `talos-app relay-local install` (`--port N` for another port). It writes `~/Library/LaunchAgents/com.talos.relay-local.plist` (no keys in it), the keys in
   `relay-local/relay.env` (mode 600; back this file up, as without its `DATA_KEY` the stored data cannot be read) and the data in `relay-local/data`, both under this install's Talos home; logs go to
   `~/Library/Logs/Talos/`. It starts the agent on 127.0.0.1, waits up to 15 seconds for `/healthz`, then runs `tailscale serve`.
4. Run it again whenever Tailscale was not ready: a rerun with nothing changed only publishes (keys are kept, the agent is left
   alone). The Mac app's own update builds both again and restarts the agent, and goes back to the build before
   if the new one fails or does not answer (`apps/relay/scripts/refresh-local.sh`; run it by hand after a `git pull`).
5. `talos-app relay-local status` shows whether the agent is loaded (and its pid), `/healthz`, and whether it is published.
   `talos-app relay-local off` stops publishing, stops the agent and removes the plist; it keeps the data and `relay.env`.

Then link the machines as above (`peer link` / `peer accept`, with the fleet mark on both sides). Sending between the fleet
leads is the lead thread's `fleet_send` tool; there is no terminal command for it.

## Limits and loop guards

All of them are enforced by the Mac from its OWN records of what it received and sent, never from what a peer claims.

- `in_reply_to` must be a message this Mac received from that same peer. A reply to a `RESULT` is refused: a RESULT ends the
  exchange. The one message that may name a RESULT is a new `TASK` from the job's lead, the Talos whose own `peer_send` TASK that RESULT closes. It is refused past step 5, so that there is a step left for its own answer. A reply to a
  message from one peer cannot be sent on to another peer.
- Each reply is one step further along the chain than the message it answers; more than 6 steps is refused ("ask the owner"). Once the
  owner has typed to main, a message without `in_reply_to` starts a new exchange at 0.
- At most the `peers[].daily_cap` messages a UTC day to a peer; the other relay also caps what it takes (429 `daily_cap`).
- Text is at most 8192 bytes; control and bidi characters are refused.
- A message that arrives gets the chain this Mac computes (never lower than the sender's claim), and "from a peer" is set here.

Delivery is signed with Standard Webhooks and retried with the same message id for up to 24 hours (a duplicate lands once). The relay's own 404 `not_found` means the other side removed the link: nothing more is sent, the thread says so, and `peer_send`
refuses that peer until `peer add` links it again. A 404 or 410 with any other body is a platform page and is retried, as is a 408. The outbox survives a restart. Messages
go through a fetch that follows no redirects and refuses private addresses.

## The peer taint (what the bridge can and cannot see)

A message from a linked agent can ask main to pass something on to a third install. To stop that, once a peer message has
reached main the bridge remembers which peers have spoken (kept across restarts) and `peer_send` then goes only to that one peer:
- A send to any other peer is refused, and with messages from two peers waiting, a send to either is refused with "Two linked agents
  have written since you last typed here, so I can't tell whose message this answers. Type something here first (anything), then send again." This is kept on purpose: a send to either could carry the other's words to it. Main answers, or asks the owner.
- A send to the speaking peer without `in_reply_to` counts as the reply to its latest message: one step further along the chain,
  the RESULT rule (only a new TASK from the job's lead) and the cap of 6 apply. An explicit `in_reply_to` keeps the plain rules.
- The taint ends when the owner types to main: a message, a file. A card decision, a Run tap (an
  approval) and a share with no typed words do not end it; a share with the owner's own comment does.

The limit: the bridge cannot see where a turn of the agent ends, so it cannot tell "still working on that message" from "moved on".
ANY owner message to main clears the taint, even one about something else, and a peer message that arrives after it taints again.

## Revoke

`talos-app peer remove <name>` deletes the inbox on your relay (the other install gets 404 from then on; messages queued for this
Mac and not yet taken are dropped, and any that were already taken are ignored), the secret, the config entry and the local record.
`talos-app peer rotate <name>` makes a new inbox secret (shown once in a terminal; written to the secret file when your agent runs it); the old one works for 24 hours. If a secret leaked, rotate is
not enough: `peer remove`, then `peer create` and give the other install the new URL and secret.
