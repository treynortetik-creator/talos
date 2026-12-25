# Protocol

Full definitions: the original build spec (not published), section 3. Code: `packages/protocol/src`. This page records the decisions that are
easy to get wrong.

## Envelope

Every frame is JSON text: `{ v: 1, type, id: Ulid, ts: IsoTs, ...fields }`. 64 KiB before authentication, 256 KiB after.
An unknown `type` is `error{code:'bad_frame'}`, never a crash. `parseFrame(input, { direction })` returns
`{ ok: true, frame } | { ok: false, code: 'bad_frame' | 'too_large', message }`.

The relay may add a top-level `relay: { seq, received_at }` to any frame. It is never signed.

## Owner frames and the raw-JSON rule

`message`, `card.resolve` and `config.patch` (and the other owner frames below) carry `device_id` and `osig`. The frames `voice_note` and `voice.ask` were owner frames until voice input was archived (2026-11-19); the frames `voice.state`, `voice.progress` and `voice.ended` went with them, and all five are now unknown types (`bad_frame`). See [archived/voice.md](archived/voice.md). Their schemas are
`.strict()` and contain no `.default()`. The signature covers the JCS (RFC 8785) form of the frame without `osig`, `relay`
and `stepup_token`:

```
"talos-owner/v1\n" + device_id + "\n" + sha256Hex(jcs(frame))   ->  ECDSA P-256 / SHA-256, raw 64-byte P1363, base64url
```

`signOwnerFrame` and `verifyOwnerFrame` take the object exactly as it was serialized or `JSON.parse`d. Never pass a
zod-parsed value: a `.default([])` turns `{}` into `{"a":[]}` and the hash changes. The app therefore serializes every
field it signs, empty arrays included. The bridge verifies first, then calls `parseFrame`. `packages/protocol/test` proves
this with a failing case.

## Signed history reads

`history.request` (scroll-back, "Show more", the search context view with `around_id` / `before_id` / `after_id`) carries
optional `device_id` and `osig`, signed exactly like the other owner reads (`search.query`, `memory.*`): JCS over the raw
frame without `osig` and `relay`, ECDSA P-256, checked by the Mac against the pinned key.

- The Mac answers a page only when the signature verifies against a pinned, unrevoked device and `ts` is inside the
  READ window (now + 2 min / now - 5 min; durable owner frames keep 8 days). The same window applies to `search.query` and
  `memory.*`. The frame id is the nonce: it is stored in `seen_ids`, and for `history.request`, `search.query`, `memory.*`
  and the signed schedule frames the check runs AFTER the signature, so only a valid signature learns whether an id was
  used (a forged frame gets `sig_invalid` "signature check failed" whatever the Mac has seen). This holds for a frame that
  does not even parse, too: an unparseable `history.request` or `media.fetch` gets the one fixed answer, whether or not its
  id was used. A failed signed read is answered and forgotten: its id is NOT stored in `seen_ids`, so forged frames cannot
  grow that table. Same bytes again, on any
  socket: `error{ref, code:'sig_invalid', message:'That request was already used.'}`, no data, no agent notice.
- Clock skew: a frame whose signature verifies but whose `ts` is outside the window gets `error{ref, code:'stale'}` "This
  device's clock is off..." and NO forged-signature notice to the agent or the owner (it is still refused and logged). A
  frame signed more than 2 minutes in the Mac's future says whose clock and by about how much (`clockOffMessage`,
  `apps/bridge/src/inbound-shared.ts`): "This device's clock is about 3 min fast" when its `ts` is also past the relay's
  `received_at`, "Your Mac's clock is about 5 min slow" when the device and the relay agree and only the Mac differs. The
  relay's stamp is unsigned and only picks the words. A refused `card.resolve` is put back to pending on the relay for
  every device, whatever the code, unless the Mac says the card itself is closed (`card_not_pending`, `card_expired`, `permission_closed`);
  the tapping socket gets the Mac's `error` as it is (`rollbackRejectedResolve`, `apps/relay/src/core/hub-cards.ts`). The
  app avoids it: it learns the relay's time from each `ready` frame's `ts` and signs owner frames with that corrected time
  (offsets under 30 s are ignored, and an offset is clamped to one hour). The Mac checks `ts` against its own clock, so the
  window keeps its width, but the relay picks where in it a signature falls: a relay that lies about the time can hold a
  signed read it already has and deliver it up to that hour later, once. It cannot change what the request asks for.
- A `device.revoked` frame is applied the moment it arrives, ahead of the main queue, so a read the relay delivered after
  it is never served.
- No `osig` (an old app, or a relay that invents a request): `error{ref, code:'bad_frame', message:
  HISTORY_UPDATE_APP_MESSAGE}` ("Update the Talos app to page through history."), whatever ids the Mac has seen. The code
  is deliberately not `sig_invalid`: an old build turns an unmatched `sig_invalid` into a false "failed its security
  check" row, and ignores `bad_frame`. Nothing is served. The fields are optional in the schema only so an old app's
  request parses and gets this answer.
- Forged, unpinned or revoked: `sig_invalid` "signature check failed", logged as `owner frame dropped` (type, id, reason, device id; never message
  text), and the agent gets the usual rate-limited `kind=system` notice.
- `media.fetch` (the app asks the Mac to re-upload an attachment older than the relay's buffer) is a signed read of the same
  kind: `device_id` and `osig` over the raw frame, `ts` inside the read window, the frame id as the nonce. An unsigned one
  (an old app, or a relay that names a media id it knows) gets `error{ref, code:'bad_frame', message:
  MEDIA_FETCH_UPDATE_APP_MESSAGE}` ("Update the Talos app to load older files.") and nothing is uploaded.
  When the relay has no room for the file (507), the Mac answers `relay_storage_low` and the app says what to do about it.
- The relay budgets signed reads per socket: `history.request` 60 a minute, `media.fetch` 120 a minute (`rate_limited`
  beyond that), on top of the 30 frames a second every socket gets.
- The signed request is the only signed half: a `history.page` is not signed. The app therefore keeps the thread it asked
  about for each request id, drops a page it did not ask for, and merges only rows of that thread.
- The relay still serves a page from its own 7-day buffer without asking the Mac (it already holds that content). It
  forwards everything else, checks that a signed request's `device_id` is the session's device, routes the `history.page`
  and any `error{ref}` for the request to the asking socket only, and never stores such an error (the request's frame id is
  remembered for 24 h, so an error from a slow Mac that lands after the route expired is dropped, not stored). That list
  is in memory and best-effort: after a relay restart a late error is stored like any other late Mac error, a fixed-text
  row with no history content, so nothing leaks.
- The app signs every history request (a new `id` each time) and rejects the wait at once on `error{ref}`.

## Read marks and messages the Mac never took

### Mark unread (`thread.unread`, D36)

The relay's read mark per thread (`thread.read`, `ready.read_upto`) only ever rises: the store keeps the larger of the old and
new `up_to_seq`. The relay passes a `thread.read` on to the owner's other devices with `count`, the unread count it still holds
for the thread; a device lowers its own count to that, and never raises it. A relay from before `count` omits it, and the device
then counts the rows above the mark that it saw arrive since it was opened. `thread.unread{thread_id}` (app to relay, not
signed, like `thread.read`) is the one frame that lowers the mark.

- The relay puts the mark just under the thread's newest row that counts as unread, so exactly that row reads as unread, and
  answers EVERY device, the sender included, with `thread.unread{thread_id, up_to_seq?, count}`. A device applies the count and,
  when `up_to_seq` is there, the mark. The sender shows one unread at once and corrects itself when the answer lands.
- Unread counts only rows still in the 7-day buffer. When none is left, the relay keeps a manual flag instead (no
  `up_to_seq` in the answer, `count` 1); `ready.unread` reports the thread as 1 until the next `thread.read`, which clears
  the flag. A new counting row that arrives later is counted normally.
- A device that has that thread on screen re-reads it when it becomes visible (`Timeline.tsx`), so a mark made on one device
  is undone by another device that is looking at the thread. Accepted.
- Offline or not yet pinned, the app sends nothing and changes nothing. The row menu and Mark all read send the relay's own
  newest seq from the last `ready` (`serverSeq`) when the device has not caught up (`lastSeq` 0), because the read mark only
  rises and a mark at 0 would leave the unread in place.

### Let it sleep (`thread.sleep`)

- `thread.sleep{thread_ids, asleep}` (app to relay, not signed, like `thread.read`) puts threads under the moon or takes them out.
  The relay answers every device whose hello lists `thread-sleep/1`, the sender included, with the same frame plus `seq` (its newest event number, when put to sleep)
  or `at` (when woken). A message, reply or card with a higher number wakes the thread; the relay then forgets the mark.
- `ready.thread_use{since, used, asleep}`: when each thread was last used, and the sleeping ones with their `seq`. A thread `used`
  does not name was last used before `since`. An older relay sends no `thread_use`, and the app does not offer the choice.

### Done with a "Needs you" (`thread.done`)

A `needs_you` the agent sets with `set_status` lists the thread in the bell, as waiting for you. The relay sets it to `idle` and sends
that `status` to every device when the owner answers:

- **An owner message** the relay accepts in that thread, from the app or as a reply from a notification. The order the relay
  took the two frames in decides, not the Mac's `since`: a `needs_you` that comes after the message stays, and a message sent
  again under the same id (its ack was lost) clears nothing.
- **The answer to the thread's last open card**, whatever the answer: a `card.resolve` or an Approve from a notification, as the
  relay takes it, or a press on the Mac's own popup, which the relay learns from the Mac's `card.update` with a `resolution`.
  While another card in the thread is still open, the status stays, unless it is the answered card's replacement (or the one it
  replaces): the Mac withdraws that one, and the status ends then. A `needs_you` whose `since` is later than the `resolution.at`
  of an answer the Mac reports stays. A card that ran out or was replaced was not answered and changes nothing. The Mac judges the answer later, and may refuse it (the card ran out while it slept, the tap is
  too old) or never get it. Then nothing was decided: the relay puts the same `needs_you` back, with its own `since` and label, and
  sends it to every device, whether the card is open again or ran out. It does not when the thread got any newer `status`, an
  owner message or a Mark done in the meantime. The kept status survives a relay restart and is dropped once the Mac has decided
  every card it waited on. If the card ran out before your Mac got the answer, for example while it slept, the thread goes back to waiting for you (#2415).
- **Mark done** on the bell's line: `thread.done{thread_id, since}` (app to relay, not signed, like `thread.read`). `since` is the
  one of the status on that line; when the thread's status is no longer that one, nothing changes. Offline, the app takes
  the line off its own screen and sends the frame at the next `ready`.
- **Opening the thread**, when the `needs_you` has no label: nothing says what it waits for, so it stands under New in the bell and
  the app sends the same `thread.done` once the thread is on screen.

A wait of the session itself (a sign-in, a usage limit, a start held at a prompt) is in `workers.status`, not in `status`. None
of these touches it: it ends when its cause ends.

### Warm a sleeping thread (`thread.warm`)

`thread.warm{thread_id}` (app to relay to Mac, signed by the device) says the owner began to type into a thread whose SDK
session sleeps. The Mac resumes that session with nothing to deliver, so no request goes to Claude. It does so only into a
free slot under the running-session limit, never with the plan brake on or while the thread's start is held, at most once in
10 minutes for a thread and for two threads at a time; a session that gets no message is parked after 5 minutes, and nothing
of it shows in the app or the thread. The relay passes it to a connected Mac and stores nothing; nothing is acked or answered.
An app sends it only when `ready.features` has `thread-warm/1` and `workers.status` has `warm`.

### Not delivered (`receipt.state = 'not_delivered'`, D38)

A message, card decision or settings change waits in the relay's outbox until the Mac takes it, and is dropped
with its stored frame when it is 7 days old. Just before that sweep the relay reports what it is about to drop, once per frame
(`nd:<frame id>` in the seen ids):

- Message: `receipt{message_id, state:'not_delivered'}` to every device. The relay keeps it in message meta,
  so `ready.not_delivered` (the last 200 ids, for 7 days) tells a device that was away. `Message.receipt` accepts the new
  value; an unknown receipt word reads as no receipt, never as a bad message. The row says it did not reach the agent and offers
  Edit and Delete (an old voice note: Delete only). If its thread was deleted meanwhile, a system row in the default thread says so
  and holds the words.
- A message the Mac **refuses** (`error{ref}` from the bridge for a frame the relay had already acked: an
  unknown thread, a signing time outside the window) gets the same `not_delivered` receipt at once, plus one
  `author:'system'` row in its thread with the Mac's code and words (`refusedMessageNote`), stored and sent to every
  device. When the thread is no longer in the config (deleted meanwhile), the row goes to the default thread and also holds the
  owner's words, the names of attached files and memory notes, and any shared page (`goneThreadNotes`; a message near the size limit takes a second
  row). The row's id is `m_<id of the error frame>`; the sender's own app, which still receives the `error`, writes the
  same row under the same id, so a relay that only forwards the error still leaves the sender with a failed row and a
  reason. Once per message (`rf:<message id>` in the seen ids). The bridge marks such a frame consumed only once its
  refusal went out on a live socket; otherwise the relay replays the frame and it is refused again. A replay of a frame
  the bridge has already refused gets the refusal again (by its stored code) before the `consumed` ack.
- A message whose hand-over to the agent fails 12 times over at least an hour is refused the same way (code `internal`, words
  that quote the message and say how to send it again), so it can never arrive beside the copy the owner sends again. Until
  then the bridge asks for it with `replay.request`, together with the thread's other failed messages, and a later message
  of the same thread waits behind it for up to 2 minutes (`apps/bridge/src/inbound-reask.ts`). An owner's act on that session
  (a control, a card answer, a Run, a settings change) ends the wait: the waiting messages are handed over first, then
  it runs.
- Card decision or settings change: a plain `author:'system'` row (`message.stored`) in the card's thread, or the default
  thread when it names none or its thread was deleted. There is no row of the owner's to put a receipt on. The card itself goes back
  to pending on every device (`card.update`, reason `resolve_rejected`), or to expired when its own time is up, whether the tap was
  made in the app or on a notification. A decision the owner has replaced since (the Mac refused it, the card went back to pending,
  and the relay took a newer one) reopens nothing and gets no row: the newer one holds the card. A card decision whose card the Mac did decide (its
  `card.update` carried a resolution) gets no row and no day-6 warning, whatever became of the ack. The retention sweep keeps a decided
  card while a decision about it is still queued, so the report can still read it; a card row that no longer opens counts
  as undecided.
- Only owner frames are reported: `audience both`, and a `share.item` (the owner's share, queued for the Mac for the whole
  buffer; its row gets the same `not_delivered` receipt and the day-6 warning counts it). Short-lived frames (session
  control, device notices, hook events) keep their own short `ttl_s` and are dropped silently, as before. A stored row that no
  longer decrypts is skipped by the report and still deleted by the sweep, and a failure in the report never stops the sweep.
- A frame the Mac acked `delivered` but never `consumed` (it took the frame, then died before pushing it into Claude) stays in
  the outbox, and gets this same report and the day-6 count. That applies only once the bridge has sent a `consumed` ack
  (`core_state.bridge_two_stage`, set by the relay, no migration). A bridge that only ever says `delivered` has handled its
  frames already, so its rows are dropped silently at 7 days as before. A card decision in this state reads "reached your Mac
  but never got to your agent". Consumed frames are dropped from the outbox and never reported. The relay cannot tell a Mac
  that died before passing the frame on from one whose `consumed` ack was dropped on a socket already down; a reconnect
  before day 7 settles the second (the relay resends, the Mac acks again), so a Mac away the whole week can be reported for
  a frame its agent did get.
- The app keeps a `not_delivered` row through `catchup.reset` (it is the only copy of the text). Edit on such a message brings
  its files back as chips that say "No longer stored. Attach it again.", because the relay deleted their bytes with the frame.
- Day-6 warning: one push (`messages_waiting`, "Your messages have not reached {agent} yet. Wake its Mac today.") per episode, the
  first hourly sweep that finds an owner frame six days old and still waiting. The "already warned" flag
  (`core_state.dead_mac_warned`) is kept in the store, so a relay restart does not repeat it, and is cleared when nothing is
  waiting any more. It is relay-sent and is not one of the Mac's push phrases.
  - A message with the receipt `waiting` is not counted there: the Mac is awake and its device must be paired. It has its own push,
    `pairing_waiting` ("Messages are waiting for a device to be paired with your Mac. Pair it today."), by the same rules and with its
    own flag (`core_state.pairing_warned`). When both kinds are due, both pushes go out.

## Answer choices on an agent message (`Message.choices`)

An agent text message may carry `choices`: 1 to 4 short answers (each one clean line of 1 to 80 characters, no repeats) for a
question the text ends in. The app shows them as buttons, plus Other, under each question at the end of the thread that
has no answer yet (`answerableChoicesIds` in `apps/web/src/features/threads/ChoiceButtons.tsx`); a tap sends the choice as the
owner's own text message with `reply_to` set to the agent message. The field is optional and read with a catch, so a value
that breaks a rule reads as absent, and an older app shows the text alone. On a row that is not an agent text message the field
also reads as absent. The agent sets it through `reply`'s `choices` argument; nothing else in the bridge acts on it.

## Card decisions: `resolution.taken_at` and `result.ran`

- `card.update` carries `resolution{action, at, edited, payload_hash, note?, taken_at?}`. `at` is the owner's signed tap; it can
  be hours older than the moment a sleeping Mac took it. `taken_at` is the Mac's own clock at that moment (optional). Apps place a
  card by `at`, and measure "no result yet" and "done today" from `taken_at`, falling back to `at` when an older Mac sends none.
- `result{ok, text, at, ran?}`. `ran:false` means the Mac knows nothing ran (the request was gone at the tap, Apps were off at the tap,
  the app changed before its call could run, the app's server refused the sign-in, or the write that tells the agent failed so it never heard), so the app shows the reason instead of "ask the agent to retry". `ran:"unknown"` means the
  Mac cannot say whether it ran (the text says to check first): it stopped while handing the decision to the agent, or an app's server
  had the call and answered with an error, too late or not at all. The app shows the text too. Absent means nothing is claimed; an older reader treats `"unknown"` as absent.
- Both are optional and an unreadable value reads as absent, so an older peer on either side is unaffected.

## A pairing code from a card (`card.code`, `card-code/1`)

A `peer link` card (alone on its card; `apps/bridge/src/card-cli.ts`) makes a one-time pairing code when the owner approves it. The
code is a bearer credential for 15 minutes, so it never becomes text: the card's result and the thread line say only "Pairing code
created". The Mac sends the code once, as `card.code { ref, card_id, code }`, to the app socket that sent the owner's signed
`card.resolve`:

- `ref` is the id of that `card.resolve`. The relay finds the socket from it, the same table that returns an `error{ref}` to the
  socket that sent a frame, checks the stored frame is that card's `card.resolve`, and sends the frame to that socket and no other: not
  another socket of the same device, not another device. A socket that is gone, or a `ref` older than ten minutes, drops the frame.
- It is transient: no `relay.seq`, no events row, no card row, no outbox row (the Mac sends it with `sendEphemeral`, never
  `sendDurable`), no push, no catch-up, no `ready.open_cards`, no replay when the Mac says hello again. The relay keeps nothing and
  never turns a refusal of it into a thread message.
- `card.code` is strict: `code` must be exactly a link code, with no space around it. The frame has no signature; the Mac sends it only
  after it ran the approved card, and a relay never makes one.
- Feature `card-code/1`: the Mac lists it in its hello, the relay in its `ready` (to a Mac that listed it), and an app in its own hello
  (`client.features`) when its build draws the code; the relay sends the frame only to a socket whose hello listed it. A `peer link`
  card on a relay without the feature runs nothing and says the app or relay needs updating.
- The page shows the code at once with Copy and Dismiss, from component state only: never in the store snapshot, IndexedDB or
  localStorage, and never in a bug report's capture (`data-no-capture`).

## Approve from a notification (`native.act` with `cert`)

Code: `packages/protocol/src/act-device.ts` and `push-rich.ts`; vectors `packages/protocol/fixtures/act-device/`
(`vectors.json` from `scripts/gen-act-device-vectors.ts`; `swift-wire.json` signed by the phone's Swift).

- **Certificate.** An owner frame signed by the device key, strict: `{v:1, type:"native.act_device", device_id, act_pub,
  ts, nonce, osig}`. `act_pub` is a raw P-256 point (87 base64url characters), made in the iPhone's Secure Enclave, and must
  differ from the grant's `act_pub`. No expiry. It travels and is stored as the exact JSON string (at most 2048 characters).
- **Hand-in.** `POST /api/push/act-device` (session, CSRF, `push_apns` limit): the session's own pinned device, `ts` within
  the registration skew, nonce used once; one certificate per device, a later one replaces it. `GET /api/push/act-device`
  answers `{registered, act_pub?, cert_osig?, bridge}`; `cert_osig` is the held certificate's `osig`, and `bridge` is true
  when the Mac's last hello listed `native_act_device/1`.
- **Keeping both sides on one certificate.** A tap counts only under the exact certificate the relay holds. On open, the
  page makes a new one unless the phone's stored `osig` (the shell's `actDeviceKey` answer) equals `cert_osig`. A phone
  whose certificate tap is answered `401 bad_signature` deletes that stored certificate, if it is still the one the tap
  carried, so the next open makes another. Until then its notifications get the buttons of a phone with no certificate.
- **Tap.** The `native.act` frame with `cert`. `asig` is then the certified key over
  `"talos-act-card/v1\n" + device_id + "\n" + id + "\n" + ts + "\n" + grant.osig + "\n" + cert.osig + "\n" + body`,
  and `body` may only be an `approve`. The grant must be in force, as for any `native.act`.
- **Accepted when** the certificate verifies under a pinned, unrevoked device key (relay: it is also the one held), the
  signature, card id, `payload_hash` and `shown` hash match a pending card, and the action id is new. Risk, kind and whether
  the notification showed the card whole are not limits. `actCertAppOnly` lists the cards refused with `open_in_app`,
  among them any card with words taken out as a link code. The words come from one function on every side, `cardWords`
  (`card-words.ts`); a side with an older rule gets another hash and its tap is refused with `card_hash_mismatch`.
  Refusals of the certificate itself: `bad_cert`, `cert_mismatch`; a certificate the relay does not hold is
  `bad_signature`; a Mac without the feature is `409 mac_update_needed`.
- **Without `cert`** nothing changed: low risk, whole card, `approve_low` scope.

## Never miss a card or a reply (owner calls O2, O7, O21)

- **Card lifetime.** A background card now lives 86400 s (one day), the same as a chat card; it used to be 1800 s, so it died
  unseen. `expires_in_s` still overrides it (at most 604800). An app card keeps its own 10 minutes.
- **A card that arrives late.** After an outage the Mac sends its waiting frames in order, whatever their age. A card past the
  relay's own expiry gets no "Needs you" push. A card made before the Mac's link came up, or more than 5 s before it arrived,
  waits for one `ping` to come back, so a closing `card.update` queued behind it is read first; it is pushed if it is still open
  then, or after 15 s with no `pong`. Every other card is pushed at once (`core/late-cards.ts`).
- **`card_expiring`.** One push, "A card in {thread} expires soon", about an hour before a card expires. Only a card that was
  given at least 2 hours to live gets one. Fixed text, no card title. For per-thread rules it is a needs-you push (a thread
  set to "needs you only" still gets it; "off" does not). The master switch and the quiet window still apply: a reminder held
  back by quiet is retried until the card expires. A card whose expiry falls inside the quiet window is reminded shortly BEFORE
  the window starts instead (the hour before its expiry would be quiet). The web push carries `renotify` (the reminder shares
  its card's tag; without it the browser would replace the unseen first banner silently). The "already reminded" flag is `core_state.card_reminded:<card id>`, so a
  relay restart repeats nothing. Every service, or every phone, refusing it is retried after 1, 2, 4 and 8 minutes, then every 10 minutes until the
  card is over. Sent by `core/card-reminder.ts`, not by the hub.
- **`session_waiting`.** A thread's session, or Main's own (`workers.status` `main_needs_you`, from the Mac app's
  `main-restart-check.json` while it is fresh; its push opens the default thread; the
  Mac writes `resets_at` for Main's usage limit too, SDK Main's included, so it gets the same soon-reset skip and shorter life; a sign-in Claude refuses while SDK Main runs is one too), that
  has waited on the owner (a dialog at the Mac, a usage limit, sign-in: `workers.status` `needs_you`) for 10 minutes (`SESSION_WAIT_PUSH_MS`) gets one push, "A session in {thread} is waiting on
  you", that opens the thread. Several that come due in the same look are one push, "{n} sessions are waiting on you", opening
  the bell. Once per wait: `core_state.session_waited:<thread>:<since>`, so a relay restart repeats nothing and a new wait is a new
  notice. Not while the Mac's supervisor is not reporting, not for a thread with an open card made since the wait began (or up to 30 seconds before; 11 minutes for the card of a question on Main's own screen, which the Mac calls a wait only after ten) that the owner was told of (its own push was accepted, by a phone if there is one; or the quiet window's summary counted it, or is about to), not
  for a usage limit that resets within 10 minutes, not for a thread set to "off". A needs-you push for per-thread rules; the
  master switch and the quiet window apply, and a push held back is retried while the wait lasts (it is not counted in the
  quiet summary). Every service, or every phone, refusing it is retried after 1, 2, 4 and 8 minutes, then hourly while the wait lasts. The push
  services keep it 12 hours for a phone without signal (a usage limit's at most until it resets); a push for several sessions has no
  tag, because the next one tells of other sessions and must not replace it. Fixed text only; the
  web push carries `renotify` (it shares its thread's tag with the reply banner before it). Its kind is `card` with no card
  id: high urgency, time-sensitive on iPhone, and the Open category only. Sent by
  `core/session-wait.ts`.
- **`quiet_summary`.** The quiet window drops chat and card pushes. The relay counts what it dropped (`core_state.quiet_held`:
  a reply count per thread and the ids of the cards) and, once the window is over, sends one push such as "3 replies, 1 card
  waiting". A reply the owner read before the window ended is not counted (the count is capped by each thread's unread now),
  and the summary keeps for 12 hours at the push service (a digest), not one.
  Counts only, never a name or text (`PushIntent.replies` and `.cards` are numbers). A thread set to off is not counted, the
  master switch off sends nothing, a card decided in the meantime is not "waiting", and nothing to report sends nothing.
  Webhook events are not counted here: the hooks digest (`overnight`) owns those, and schedule failures are held by the health
  watch. Every service, or every phone, refusing it is retried after 1, 2, 4 and 8 minutes, then hourly while something in it is
  still unread or open; the counts are taken again each time, and its one tag keeps it one alert. Sent by `core/quiet-summary.ts`.
- **App badge.** `badgeCount()` (`push.ts`) is the one number: open cards, plus threads that wait on the owner without a card,
  plus unread. Unread leaves out archived threads and threads set to off; an open card is always counted. A waiting thread is
  one the bell lists (`threadsWaitingWithoutCard()`, `waiting-threads.ts`): the agent marked it `needs_you`, or its
  session waits (a stuck one is not counted: it leaves the bell once opened) in `workers.status` while the Mac is connected and its supervisor reports (a drop under `MAC_AWAY_GRACE_MS`, 30 s,
  changes nothing; the bridge sends the status first at each `ready`, before its held frames). It counts 1, whatever its notify
  setting, its unread is not added while it waits, and a thread with an open card is counted by the card. Archived and system
  threads are left out. So the icon is the number of waiting cards and threads plus the unread outside those waiting threads. Snoozes of threads
  and cards are in the owner's config (`snoozed`), and this number does not read them: the icon still counts a snoozed card or thread, in the app and in the
  push alike. Main's own wait (`main_needs_you`) counts 1 on the thread Main answers in (`mainWaitThreadId()`), as the bell's line does, unless a card for that same prompt is open. The relay puts it in every push; the phone and the web app compute it from the same function between
  pushes. The Mac app's own badge is separate and unchanged.

## Acks

| Hop    | Rule                                                                                                                                                          |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App    | The app never acks relay-to-app frames; durability is `seq` + `catchup`. The relay acks every durable app frame with `ack{ref, seq}` after the durable write. |
| Bridge | Durable frames in both directions are acked with `ack{ref, seq?}`. Unacked frames are re-sent after reconnect; receivers dedupe on `id`.                      |

### Catch-up after a long absence (`catchup.snapshot`, `catchup-snapshot/1`)

A device that missed up to 300 frames and 1 MiB gets them replayed in `catchup.batch` pages. Past either bound, an app whose hello
lists `catchup-snapshot/1` gets `catchup.summary` and then one `catchup.snapshot` instead, and no pages; an older app still pages.

- `threads` names the threads that got a row meanwhile. The app drops the numbered rows it holds of those (they end above a gap), shows
  `messages` (the newest rows of each, no hole between them) and loads older ones with `history.request`. Other threads stay as they are.
- Cards that finished more than two days ago go with the rows of a named thread, except permission cards: no history row brings those back.
  In every other thread they stay.
- `not_delivered` rows stay in their place without their `seq`, so scroll-back does not start from them.
- A thread is named only when something after `last_seq` makes a row, and then with at least one row.
- `cards` are the cards that changed and are settled, `pending` the ids of all that still wait (whole in `ready.open_cards`). A card the
  app holds as pending that is in neither has ended, and the app closes it.
- `receipts` are the delivery marks that moved, `app_states` the last `app.update` of each view that ended.
- What can change something the device holds always goes: every settled card made at or before `last_seq`, every mark, every view state, one
  row per thread. When that does not fit in one frame the relay sends pages as before. Only new settled cards and older rows are cut.
- Threads, settings, read marks and unread counts come from `ready`. The app asks for the inbox lists again over HTTP.
- `to_seq` is the new `last_seq`.

### Two-stage ack on the bridge hop

Added after the crash-restart research: a message the bridge received but Claude never consumed before a crash must not
be lost or reordered.

- `ack{ref}` or `ack{ref, stage: 'delivered'}`: the bridge has the frame.
- `ack{ref, stage: 'consumed'}`: the bridge pushed it into the Claude session as a channel notification.
- For `CONSUMABLE_FRAME_TYPES` (`message`, `card.resolve`, `hook.event`, `hook.digest`, and the others in that list) the relay keeps the frame in its replay buffer until `consumed`.
- On **every** bridge `hello` the relay re-sends all consumable frames not yet `consumed` (delivered or not), in `relay.seq`
  order, original bytes. A (delivered, unconsumed) then B (sent while the bridge was down) arrive A, B.
- The bridge handles inbound frames one at a time in arrival order and dedupes on `id` when it notifies: a frame it already
  notified is answered `consumed` again, never notified twice.
- A frame the bridge rejects gets `error{ref, code}` and is then acked `consumed`, so it does not stay buffered. The exception: the owner's words
  (a `message` that is not a Run, or a `native.act` whose body is a Reply) sent before this Mac's first pairing by a device it does not
  know. They get no `consumed` and stay buffered until the device is paired ([bridge.md](bridge.md), "Owner signatures").
  - To a relay that lists `message-waiting/1` the bridge sends `receipt{state:'waiting'}` for each, on every hello. The relay stores it once,
    for every device (`Message.receipt`, `ready.waiting`), and only for a message nothing was said about yet. A later `delivered`,
    `not_delivered` (refused, or dropped at 7 days) replaces it. The app says it waits and offers no Edit or Delete, which could not
    take it back from the relay.
  - Once per device, not per message, it also sends `error{ref, code:'device_not_pinned', waiting:true}`: the relay adds the words as one
    system row and refuses nothing. An older relay ignores `waiting` and marks that one message `not_delivered` until it is delivered.
- `replay.request{ids}` (bridge to relay only, 1-200 ids) is an optional hint with the same result as the re-send on hello.

Tests: `defineTwoStageAckContract` (relay) and the ack-order checks in `defineBridgeContract` (bridge).

## Ephemeral session frames

`session.state`, `session.inventory` and `session.agents` (bridge to relay to app) are not durable: no `seq`, no
catch-up, no push. The relay keeps only the last of each in memory and hands it to a connecting app in
`ready.session_state` / `ready.session_inventory` / `ready.session_agents`. A relay restart forgets them until the
bridge sends again. Details: [CLAUDE-CODE.md](CLAUDE-CODE.md) C2.5.

`session.agents` (the subagent panel, [SUBAGENTS.md](SUBAGENTS.md)) carries one `AgentsSnapshot`, replaced wholesale on
every frame. It has its own cap below the frame limit: the snapshot's JSON may be at most `AGENT_LIMITS.frameBytes`
(64,000) UTF-8 bytes, and a larger one is `bad_frame`. The schema caps alone allow more, so the bridge runs
`trimAgentsSnapshot` before every send (recent lines on ended rows, then on live rows, then ended rows, oldest first).
Every text field is one line (`oneLine`); control characters, line separators and bidi overrides are refused. The
matching control is `session.control {action: 'agent_stop', agent_id}`; `agent_id` is required for it and refused on
every other action, and a row that is gone, ended or not stoppable is `agent_not_found`.

The relay keeps a `session.agents` snapshot only while the last `session.state` names the same session, forwards only
its envelope and snapshot, and advertises `agents/1` in `ready.features`; the bridge sends none to a relay without it.

`session.state.capabilities` is read leniently from this build on (unknown strings dropped). Older apps and relays
read it as a strict enum, so the bridge publishes only `SESSION_CAPABILITIES_V1` (`wireSessionState`); newer
capabilities ride elsewhere (the agents panel's in `AgentsSnapshot.can_stop`).

## The terminal stream (a read-only view of the agent's pane)

`term.*` frames carry the web app's and the iPhone app's read-only look at the agent's tmux pane (Main's, or a thread's own session).
It is a stream of its own beside the chat path, and **unsequenced**: no `relay.seq`, no catch-up, no outbox, no push, never stored (not
even encrypted), never re-sent when the Mac says hello again. The relay routes it like the ephemeral reads, except as a subscription:
one `term_id` is bound to one app socket and the one device behind it, from the signed open until the view ends. Bridge and relay list
`term-view/1` (`ready.features` and the bridge's hello); the frames are in `packages/protocol/src/frames-term.ts`. Every schema is strict,
with no `.default()`, so a frame that parses is exactly what was sent.

| Frame            | Direction                       | Signed         | Body                                                                                                                                                |
| ---------------- | ------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `term.open`      | app to Mac                      | owner (`osig`) | `term_id`, `tier` (`view`, `type` or `shell`), `target` (`main` or a thread id; REQUIRED for `view` and `type`, ABSENT for `shell`), `cols`, `rows` |
| `term.resume`    | app to Mac                      | owner          | `term_id`, `from` (a byte offset)                                                                                                                   |
| `term.close`     | app to Mac                      | owner          | `term_id`                                                                                                                                           |
| `term.input`     | app to Mac                      | owner          | `term_id`, `n` (an integer, 1, 2, 3...), `bytes_b64`: keys, at most 1 KiB raw                                                                       |
| `term.resize`    | app to Mac                      | owner          | `term_id`, `cols`, `rows`: the window changed size (a `shell` only; the agent's pane keeps its size)                                                |
| `term.ack`       | app to Mac                      | no             | `term_id`, `upto` (a byte offset): the credit, and the page's sign of life                                                                          |
| `term.opened`    | Mac to app                      | no             | `term_id`, `tier`, the pane's `cols` and `rows`, `idle_s`, `max_s`                                                                                  |
| `term.key`       | Mac to app                      | no             | `term_id`, `at`, `bytes_b64`: a picture, at most 128 KiB raw                                                                                        |
| `term.out`       | Mac to app                      | no             | `term_id`, `at`, `bytes_b64`: pane output, at most 16 KiB raw                                                                                       |
| `term.input_ack` | Mac to app                      | no             | `term_id`, `n`: the last `term.input` the Mac WROTE (0 when none yet)                                                                               |
| `term.closed`    | Mac to app, and the relay's own | no             | `term_id`, `why`                                                                                                                                    |
- **Bytes.** The pane's own bytes, base64url without padding in a JSON string. The page decodes them as UTF-8 in streaming mode, so a
  code point split across two frames is held, never mangled. `at` is the absolute byte offset in the pane's output stream: a `term.out`
  carries the bytes from `at`; a `term.key` is a picture that is exact for `at` (clear the screen, draw it, and the stream goes on from
  `at`). `term.ack{upto}` and `term.resume{from}` count in the same offsets. The Mac keeps the last 256 KiB of output per watched pane
  in memory, shared by its viewers; a joiner, or a resume from an offset that has fallen out of that ring, gets a `term.key`: the
  screen and up to 1,000 lines of history (`capture-pane -p -e -J -S -1000`), colour kept. A keyframe is never over 128 KiB: the oldest history goes first, then the longest rows are cut at a character boundary outside any
  escape sequence; it restores the pane's alternate screen, cursor visibility and scroll region, and a second one inside two seconds
  waits for the gap (a viewer that needs one again and again is closed with `keyframe`). A `term.opened` sent again for the same view
  means the pane's size changed on the Mac (its own window): the page resizes and a fresh `term.key` follows.
- **Flow control.** Per viewer, at most 8 frames or 64 KiB not yet acked. When the window is full the Mac stops sending but never stops
  reading the pane: the ring keeps filling, and if it has passed the viewer's offset the next frame is a fresh `term.key` (a skip
  ahead), so a slow phone never stalls the agent. The relay checks the same window on what it forwards, and the socket: a socket with
  more than 512 KiB waiting, or a Mac that sends past the window, gets `term.closed{why:'lag'}` once and no more output for that id
  until the page sends `term.resume{from}`. The view stays open at the Mac, and no other viewer is affected. A `term.key` moves the
  credit to its own offset. The page sends `term.ack` every few frames, and every 30 s while it is on screen (the Mac closes a view
  after 10 minutes without a word from the page, and after 60 minutes in all).
- **Limits.** 4 views open at once on the relay. One `term_id` per open, never reused. The relay answers an open at once with
  `error{mac_offline}` when the Mac is away, and with `term.closed{why:'unsupported'}` when the Mac does not list `term-view/1`. An open the Mac does not answer within 30 s (`TERM_OPEN_ANSWER_MS`) frees its place: the page gets `error{mac_offline}` ("Your Mac did not answer.") and the Mac `term.closed{why:'socket_closed'}`. An open whose handling fails at the Mac is answered `error{internal}` with fixed words, and anything it had started is ended.
- **Why a view ends** (`term.closed{why}`, a word and not a closed list): `closed`, `idle`, `max`, `lag` (resumable, see above),
  `no_pane`, `switching` (an SDK thread was put on the CLI for this terminal and its pane is not up yet: tap again), `pane_gone`, `resized`, `socket_closed`, `restart`, `mac_offline`, `unsupported`, `too_many`, `refused`, `no_mac_app`, `open_timeout`, `closed_at_mac`, `revoked` (the
  device that opened it was revoked: the Mac ends its views at once, or within a second of output when the revoke was made in the
  devices file), `keyframe` (a picture could not be made small enough, or the page needed new ones again and again), `input_failed` (typing into the pane failed: see "Typing"). When the viewing
  socket closes, the relay sends the Mac `term.closed{why:'socket_closed'}` (it cannot sign a `term.close` for the owner), and the view
  ends there; watching again is a new tap and a new `term_id`. When the Mac goes away the relay ends every view and says
  `term.closed{why:'mac_offline'}` to each socket; a bridge restart closes everything.
- **Checks at the Mac.** `term.open`, `term.resume` and `term.close` are verified like every owner frame: a pinned, unrevoked device, a
  signature over the raw JSON, `ts` within two minutes (the phone's clock skew allowed), and an id never seen before. The id goes in the
  persistent seen-id store, so the same bytes never reopen a view, not even after a restart. Only the device that opened a view may
  resume or close it. Output goes only to the socket that delivered the verified open.
- **Choices made in piece 1 that differ from the first plan.** (1) The relay cannot sign an owner `term.close`, so when the viewing
  socket closes it sends the Mac an unsigned `term.closed{why:'socket_closed'}`. (2) A change of the pane's size on the Mac (its own
  window) re-sends `term.opened` and a fresh `term.key`; the view does not close. (3) After a socket drop the old view cannot be
  resumed: watching again is a new tap and a new `term_id`; `term.resume` serves the lag case on a live socket. (4) Any `term.ack`
  moves the idle time on, and the page sends one every 30 s while it is visible. (5) There is no line in Main yet, only the audit row.

- **The view tier has no typing path.** A view opened with `tier: 'view'` takes no `term.input` (the relay and the Mac both refuse it), and the Mac's client is a control-mode client that ignores size
  (`tmux -C attach -f ignore-size`: it asks not to size the window; the flag alone does not keep the size when the view is the only client, so the
  size is protected by the allowlist below, which refuses `refresh-client`). It is not attached `-r`: a read-only client makes every plain
  `send-keys` on the session fail, which silently broke the agent's own automatic keys while someone watched. Read-only rests on the
  bridge instead: the client's stdin has one writer, which throws before writing anything but `capture-pane` and `display-message` with
  the exact formats the view uses (no key, paste, buffer, resize or chained command can pass). A tmux that refuses `-f` fails the view
  (`unsupported`); there is no fallback to an attach that could resize. The renderer's replies (cursor reports and the like) are dropped on the page.
- **Audit.** One row per view in the bridge's history store: tier, device, target, open and close times, why, and byte and frame counts
  (out, and in for typing). Never content.

### Typing (the `type` tier, `term-type/1`)

A view opened with `tier: 'type'` also takes keys. The Mac lists `term-type/1` only when it can write them (tmux, as for the view), and
the relay lists it too; a type open to a Mac without it is answered `term.closed{why:'unsupported'}`. The Mac answers a type open with
`term.opened{tier:'type'}`. Nothing else about a view changes: the same stream, caps, flow control and ways to end.

- **`term.input{term_id, n, bytes_b64}`** is owner-signed (`osig` over the raw JSON, like `term.open`), at most 1 KiB raw, and `n` is an
  integer from 1. `term.input_ack{term_id, n}` is the Mac's answer to every input frame, handled or refused, and carries the last `n` it
  WROTE.
- **Input is at most once.** The page numbers its frames 1, 2, 3... per `term_id`, each with a fresh frame id. The Mac writes a frame only
  when ALL of these hold: the view is open and of tier `type`; the signer is the device that opened it; `n` is exactly the last `n` taken + 1 (an `n` is taken the moment its frame passes the checks, before its write, so the same `n` arriving twice at once writes once);
  the frame id was never seen (the persistent seen-id store); and `ts` is within two minutes on the Mac's clock. A duplicate, a gap, a
  replay or a late frame writes NOTHING and is answered with `term.input_ack{n: last}`; a wrong device, a view-tier view and an id with no
  session write nothing and are not answered. Frames of one view are written one at a time in `n` order. A Mac or bridge restart closes
  every view, and `term_id`s are random per open, so an old input frame finds no session, on any socket.
- **The page never re-sends input.** It keeps ONE frame in flight (stop and wait), so an `n` equal to the frame in flight is its ack. An ack
  below it, or an error naming it, is impossible on an honest path: the view ends (`out of step`) and no `n` is ever reused. The Mac never
  acks while a write is pending: a duplicate or a gap that arrives during a write is answered after it, and not at all when the write's own
  ack already went. What the owner is told when a view ends with keys unacked: keys that never left the page (waiting behind the frame in
  flight, or refused by a socket that could not carry them) are **Not sent** and dropped; the frame that WAS sent and not acked (a stall of
  15 s, a disconnect, Close) is shown as **"May have reached the pane: check before typing it again"**, because the Mac takes a frame up to
  two minutes old, a relay can delay input that long, and a write may time out after the keys went. Counts are keys (the characters of typed
  text; one for Esc, an arrow or ^C), never the text. Keys typed while the view is still opening are Not sent. Nothing typed is ever kept in
  storage, a draft, a log or a problem report.
- **The relay** accepts `term.input` only from the socket and device the view is bound to, only for a view opened as `type` and already
  answered by the Mac, at most 50 frames a second per socket (`rate_limited` above that), and passes it on exactly as signed. It stores,
  queues, sequences and pushes nothing, remembers only the frame id for 30 s so an error about it reaches the asker (and is never stored as
  a message), and keeps no bytes. `term.input_ack` goes to the bound socket only.
- **Writing.** The Mac leaves copy mode and sends the bytes with `send-keys -H` (hex) in one tmux invocation aimed at the pane by its id,
  on the normal send-keys path (it works beside a view, whose client is not read-only), never through the control client, and it does
  not pass `key-guard.ts`: the keys are the owner's, as at the keyboard. If tmux refuses the write, nothing is retried: the view closes with `input_failed`.
- **Renderer replies are never written.** On the page xterm's replies to the agent's queries (device attributes, cursor position, mode and
  colour reports, version, focus and mouse reports) are dropped; only a key, the page's own paste (control bytes stripped) and plain text
  are sent.
- **The owner at the keyboard.** Typing from a view sets a tmux session option the supervisor reads as client activity for two minutes
  (`clientActivities`), so a remote typist is not interrupted by automatic keys, restarts or idle parking. A view alone still is not. The
  option counts only while the control client of a remote view (started with TERM=talos-view) is attached to the session, and the bridge removes it when the last type
  view of the session closes. The agent can set a session option itself, so it can forge the mark, but only to hold off its own parking and
  restarts.
- **Keyframes carry the pane's input modes.** A keyframe also sets application cursor keys (`ESC [ ? 1 h`), the application keypad (`ESC =`)
  and bracketed paste (`ESC [ ? 2004 h`) after its reset when the pane has them (`keypad_cursor_flag`, `keypad_flag`, `bracket_paste_flag`),
  so a late joiner's arrows and pastes match what the app expects.
- **A tmux menu.** Keys cannot be written into a pane that is showing a tmux menu (tree mode): the write fails and the view closes
  `input_failed`; the words tell the owner to close the menu on the Mac and open the view again.
- **Audit.** The row also counts bytes and frames typed, never what was typed.

## The browser stream (the agent's browser, watched and driven from the app)

`browser.*` frames carry the web app's and the iPhone app's look at the agent's Chrome on the Mac, and the owner's clicks and keys into it
(feature `browser-view/1`; the frames are in `packages/protocol/src/frames-browser.ts`). It is a stream of its own, copied closely from the
terminal's: **unsequenced** (no `relay.seq`, no catch-up, no outbox, no push), never stored, never re-sent when the Mac says hello again.
One `view_id` is bound to one app socket and the one device behind it, from the signed open until the view ends. The Mac lists
`browser-view/1` in its hello; the relay lists it in `ready.features` to an app only while its Mac lists it. A relay does not pass any
`browser.*` frame to a Mac whose hello lacks it: it answers the app `browser.closed{why:'refused'}`. Every schema is strict, with no
`.default()`, so a frame that parses is exactly what was sent. `view_id` is `bv_` + a ULID, chosen by the page for each open and never
reused.

| Frame             | Direction                       | Signed         | Body                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------- | ------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `browser.open`    | app to Mac                      | owner (`osig`) | `view_id`, `max_w`, `max_h` (1 to 4096): the largest picture the page can use; `install?`: only `true`, "install the browser first if it is missing" (sent only after the Mac said `installable_mb`)                                                                                                                                                                                                                                                                |
| `browser.close`   | app to Mac                      | owner          | `view_id`, `why?` (a lower-case word, at most 24 characters)                                                                                                                                                                                                                                                                                                                                                                                                        |
| `browser.input`   | app to Mac                      | owner          | `view_id`, `n` (an integer, 1, 2, 3...), `ev` (below)                                                                                                                                                                                                                                                                                                                                                                                                               |
| `browser.ack`     | app to Mac                      | no             | `view_id`, `upto`: the `seq` of the newest frame the page has drawn (the credit)                                                                                                                                                                                                                                                                                                                                                                                    |
| `browser.frame`   | Mac to app                      | no             | `view_id`, `seq`, `tab_id`, `w`, `h` (1 to 4096), `jpeg`, `url`, `title`                                                                                                                                                                                                                                                                                                                                                                                            |
| `browser.tabs`    | Mac to app                      | no             | `view_id`, `tabs`: up to 64 of `{tab_id, url, title, active}`                                                                                                                                                                                                                                                                                                                                                                                                       |
| `browser.install` | Mac to app                      | no             | `view_id`, `pct` (a whole number, 0 to 100): how far the browser's download has got; at most about twice a second, only when it changed; `installable_mb?` (up to 2000): with `pct: 0`, the offer, sent just before the `browser.closed` of a Mac whose browser is not installed (and again before the close of a failed install), meaning the page may send `browser.open{install:true}`. It is not on `browser.closed` because an older page parses that strictly |
| `browser.closed`  | Mac to app, and the relay's own | no             | `view_id`, `why`: `lag`, `gone`, `refused` or `ended` (an unknown short word is read as `ended`); `reason?`: the Mac's plain words, at most 300 characters                                                                                                                                                                                                                                                                                                          |

The envelope's own `id` and `ts` are the frame's id and time; the signed three also carry `device_id` and `osig`, like every owner frame.

- **Input.** `ev` is an object with a `type` field, and each type refuses any field not listed: `click{x,y,button,count,mods?}` (`button`
  `left`, `middle` or `right`; `count` 1 to 3; `mods` as in `key`, the modifiers held, sent only when some are held), `down{x,y,button}` and `up{x,y,button}` (a press and a release; `click` stays for taps), `move{x,y}`, `wheel{x,y,dx,dy}` (`dx` and `dy` whole numbers from -10000 to 10000),
  `key{key,code,mods,down}` (`key` and `code` 1 to 32 characters; `mods` a list of `alt`, `ctrl`, `meta`, `shift`, none twice), `text{s}`
  (1 to 1024 characters), `nav{url}`, `back`, `forward`, `reload`, `tab{op,tab_id?}` (`op` `select`, `new` or `close`; `tab_id` required
  for select and close and absent for new). `x` and `y` are whole numbers in FRAME pixels, 0 to 4096; the Mac scales them to the page's
  CSS pixels. A `nav` address is at most 8 KiB, `http:` or `https:` with a host, or exactly `about:blank`, with no whitespace or control
  character. A `tab_id` is 1 to 64 letters, digits, `_` or `-`. The schema is strict, so a bridge from before `mods` refuses a click that has them: the relay's schema is strict too. The page sends `mods` only when BOTH list `browser-click-mods/1`: the relay in `ready.features` (to every app, and to a Mac whose hello lists it, the way it lists `browser-view/1`) and the Mac in its hello (after `browser-view/1`, whenever it runs a browser); otherwise it sends the plain click. The Mac puts the modifier bits on both the press and the release. A page keeps the keys it sent down (by `code`, or `key` when the code is empty; left and right modifiers are separate keys) until their keyup is sent, and when it loses the keyboard (the stage or the window loses focus, the owner closes the view or leaves the screen) it sends one `key{down:false}` for each, the other keys first and the modifier keys last, each with the modifiers then held; when `Meta` comes up it first lets go of the other keys still down (not a modifier still held) (a Mac swallows their keyups while Cmd is held). It sends no keyup for a key it did not send down, and nothing once the view has ended.
- **Pictures.** `jpeg` is the JPEG's own bytes, base64url without padding. At most **180 KiB** raw (`BROWSER_JPEG_MAX_BYTES`): the spec's
  192 KiB becomes exactly 256 KiB once encoded, which is the relay's whole frame cap, so the schema stops lower and a test proves the
  biggest frame (a full picture, a 2 KiB `url` and a 512-character `title`, every character escaped to six bytes) is under it. `url` (at
  most 2048 characters) and `title` (at most 512) are only shown, never followed, and may be any text (`chrome-error://...` is fine).
- **Flow control.** Per view, at most 3 frames or 512 KiB of pictures not yet acked. The Mac sends only within the window (it drops, it
  does not queue) and the page sends `browser.ack{upto}` for each frame it draws. A frame the page could not draw is not acked (the Mac aims clicks by the pictures it knows were drawn) and moves nothing the owner sees (the size clicks are scaled by, the address, the title). One that cannot be decoded is tried again at once and then about once a second, the newest such frame only, until it draws (then it is shown and acked), a newer frame replaces it, or the view ends; a later frame that is drawn covers older unacked ones with its own ack. A frame that is empty or too big is never tried again, and its credit never comes back: three in a row end the view with the page's words and a `browser.close`. A last frame left unacked on a still page ends the view `lag` after the Mac's two minutes without an ack, never silently. The relay stops sending to a socket with more than 1 MiB
  waiting: the page gets `browser.closed{why:'lag'}` and the Mac is told the view ended.
- **Limits.** 2 views open at once on the relay. An open the Mac does not answer within 30 s (a picture, `browser.tabs`, `browser.closed` or `error{ref}`) frees its place: the page hears `browser.closed{why:'refused'}` and the Mac `browser.closed{why:'refused'}` too; an `error{ref}` for the open frees it at once. Input at most 60 frames a second from one socket; above that the relay answers the usual
  `error{rate_limited}`. A signed `browser.open` or `browser.input` older than two minutes (or that far ahead) writes and opens nothing:
  the relay refuses it (`browser.closed{why:'refused'}` for an open, `error{bad_frame}` for an input) and the Mac checks again, with the phone's clock skew allowed. Input is AT MOST ONCE as in "Typing": the Mac takes a frame only when `n` is the
  very next one for that `view_id`, with an `id` never seen, from the device that opened the view. There is no input
  ack: a repeated or older `n` does nothing, and a skipped one ends the view (`refused`), so a page never types into a view that has
  stopped listening. A frame the relay refused (`rate_limited`) never reached the Mac, so the page sends that `n` again, with those after it, after a pause of a second; the page sends at most 50 a second, and ends the view if it keeps being refused.
- **At the Mac** (`apps/bridge/src/browser`): a view shows the tab in front and follows it (the Mac reads Chrome's tab strip twice a
  second, so a switch or a new title shows within about half a second; a still page's title comes in `browser.tabs`); at most 12 pictures a second per view; a view whose pictures go unacked for two minutes
  ends (`lag`); pointer positions scale from the pixels of the newest picture the page has acked, and nothing aimed at one tab's
  picture (pointer, keys, text, an address, back, forward, reload) is carried out once another tab is in front; `click.count` is that click's number in a run, so a double click is a click with `count` 1 and then one with 2.
- **Why a view ends** (`browser.closed{why}`): `lag` (the relay dropped the socket's frames), `gone` (the Mac went away), `refused` (the
  open was refused: signature, device, age, replay, a Mac without the feature, or too many views), `ended` (the view ended at the Mac:
  the browser closed, or the owner's `browser.close` was handled). A Mac that runs a browser lists `browser-view/1` even while
  that browser is down: it answers an open `refused`, and ends views `ended`, with a `reason` the page shows. When the viewing socket closes, the relay tells the Mac
  `browser.closed{why:'gone'}` for each of its views (it cannot sign a `browser.close` for the owner); watching again is a new open and
  a new `view_id`. A page told a `reason` (and no `installable_mb`) shows it and, while it is visible and online, sends a new open by itself every 5 seconds for a minute and
  then every 30 seconds, so it switches to the browser once it runs; after any other end, opening again is the owner's tap.

## The private card for a password or key (`secret-card/1`)

The relay lists `secret-card/1` in `ready.features` to a reader that lists `features-64/1`; a page lists it in its hello. A page sends the frames below only when the relay lists it; a relay refuses them from a page that did not list it.

- Card kind `secret`, made only by the Mac (`bridgeHandled`, not approvable from a notification, no "Always allow", no edit, no ask for changes). `payload`: `{v:1, pub, name, agent, agent_key, path, replaces?}`; `pub` is a fresh P-256 public key (raw, base64url) for this card; `name` matches `^[A-Z][A-Z0-9_]{0,63}$`; `path` is the file, shown under "Where exactly?". Title is the plain name (at most 40 characters), summary the agent's reason (at most 120, one line). The card lasts one day. The only card answer a page may send is `kill` ("No thanks"); the relay and the Mac refuse `primary`, `revise` and `always`.
- `secret.give` (owner-signed, an ephemeral read like `thread.trace.request`): `request_id, card_id, name, agent, pub, sealed`. `sealed = {v:1, epk, iv, ct}`: ECDH P-256 with a one-time page key, HKDF-SHA256 (info `talos-secret/v1 aes-256-gcm`), AES-256-GCM with AAD `talos-secret/v1|card_id|name|agent`. The signature covers every field. The relay forwards it live to the Mac and stores nothing; offline gives `mac_offline` and nothing is queued. The Mac refuses a frame whose card id, name, agent or `pub` differs from what it sent, one it cannot open, or a used frame id.
- `secret.result`: `request_id, card_id, state: saved|refused, text`. Words only, never the value.
- `secret.keys` (owner-signed read): `op: list|prepare|delete`, with `agent_key` and `name` for the last two. `secret.keys_result`: `ok, text?, keys?` (name, agent, label, reason, date, file: never a value) or `prepared` (a new `card_id` and `pub` for a replacement field with no card).
- `secret.keys` with `op: new`, `thread_id` and `label` (at most 40 characters): a one-time field, five minutes, for a key the owner pasted into the message box and no agent asked for. The answer is `prepared`, and the value follows in an ordinary `secret.give`. The Mac chooses the agent (the thread's own, else Main), the real name (from the label: "OpenAI key" is `OPENAI_KEY`) and the file. It refuses a name or label that is already used, when the field is made and again before the write, so this never replaces a key; also a label that is itself a key, an archived or unknown thread, and the thread that takes jobs from other installs. A page offers it only when the relay lists `secret-new/1` and the Mac's `workers.status` says `save_key: true`: an older one of either refuses the frame.
- The card ends with the ordinary `card.update` frames: `resolved`, then `done` or `failed` with a result text; `expired` with reason `restarted` when the Mac restarted.
- A value may have line breaks inside (a key block). The page keeps the pasted text exactly and the Mac drops only one final line end; a value over 8192 bytes is refused on the page in words, never cut. An answer for a field that is not open says "This field is no longer open, so nothing was saved."; the restart words are used only for a card the Mac ended at its own start.
- A tool call from a thread with its own agent goes over the hub (`rpc` `request_secret`); the thread, the agent and the folder are the ones the connection proved, never the call's. When a card ends after the call stopped waiting, the agent hears it as a note from Talos (a `wake` with `trust=agent`) and the next call reads it once.
- `request_secret` with `saved: true` and only `name` (the label) raises no card: it answers how to use a key already saved for that agent, or `not found`. The owner's message carries only the label.
- Tool answers to the agent: `saved as NAME. Use it only like this: NAME="$(cat '<path>')" your-command. ...`, `declined`, `expired`, `failed: ...`, `still waiting ...` (ask again with the same name), or `not available: update the app or relay` (the agent must not ask for the value in the chat then).

## Errors and close codes

`bad_frame`, `unauthorized`, `stepup_required`, `stepup_invalid`, `card_not_pending`, `card_expired`,
`card_hash_mismatch`, `card_edit_forbidden`, `config_conflict`, `config_field_forbidden`, `integration_disabled`,
`device_not_pinned`, `sig_invalid`, `mac_offline`, `rate_limited`, `too_large`, `internal`. Option C adds
`worker_unavailable`, `worker_cap`, `usage_governor`, `worker_folder_claimed`, `needs_mac` ([OPTION-C.md](OPTION-C.md)).
WebSocket close codes: 4400 bad frame, 4401 unauthorized, 4403 bad origin, 4408 handshake timeout, 4409 superseded,
4413 frame too large, 4429 rate limited.

**Two bridges, one key.** The relay keeps one bridge socket. A second authed `hello` replaces the first, which is closed with
4409. A bridge that was replaced asks back in with `hello.standby: true`, only when the relay's
`ready.features` listed `bridge-standby/1` (an older relay would ignore the flag and replace the live bridge). While another
bridge holds the slot the relay closes the standby socket with 4409 and changes nothing; with the slot empty it is an
ordinary hello. `presence.superseded` (and `GET /api/status` `bridge.superseded`) is true from the first standby hello the
relay turns away (a replaced bridge that is still alive, so two bridges really share the key; a bridge that only redialled
over its own dead socket never asks again) until the next hello that finds the slot empty, so the app can say "bridge superseded" while it is offline and
"another bridge connected" while it is not. The relay logs one warning when the mark is first set.

**A relay put back to an earlier backup.** The bridge keeps the highest event number it has seen from its relay (`relay.seq`,
`ack.seq`, and `server_seq` in `ready` and `pong`) and names it in `hello.seen_seq`. When that is above what the relay's
database held, the database went back in time. Events a restarted relay stores before a bridge has connected do not count, over
any number of restarts. The relay then numbers every new event above `went_back.to_seq`, so no number a phone has counted is
used for a new row, and tells the bridge `went_back { from_seq, to_seq }` in this `ready` and every later one. It is news to a
bridge whose highest number was below `to_seq`; the bridge keeps it until it has been handled. An app `hello` whose `last_seq`
lies inside such a stretch is caught up from `from_seq`, and so are apps that were connected before the bridge was. An older
relay ignores `seen_seq`; with an older bridge the numbering is not moved. Nor is it when the bridge had seen nothing after the
backup (the Mac was off from then until the restore): the relay cannot tell.

When a session has ended, the 401 body (`{ "error": "unauthorized", "reason": ... }`) and the 4401 close reason carry
why, when the relay knows: `expired` (idle or past its limit), `revoked`, `logged_out`, `logged_out_everywhere` or
`replaced`, `signed_in_again` (the owner signed in again over it) or, on the close for a `hello` naming a different device
than the session's, `device_changed`. The field is optional. An app that gets no reason, or one it does not know, treats the
session as revoked: only `expired`, `signed_in_again` and `device_changed` let it keep messages that were queued but not yet
delivered.

## Media types

The relay takes an upload's type from its bytes, with one exception: text the bridge PUTs as `text/html` is stored as `text/html`, so a page that opens with a comment or a `<title>` is still served, sandboxed, at `/media/:id/page`.

## Identifiers

`Ulid` (26 Crockford chars), `m_ c_ e_ md_ v_` + ULID, `d_` + 20 base32 chars (device, from the SPKI hash), `cn_` + 22
base62 chars (connection, a capability). Frame ids are bare ULIDs.

## Other helpers in the package

| Module                              | Contents                                                                                                                                                                                                                                                                                             |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `canonical.ts`                      | `jcs`, `sha256Hex`, `payloadHash(binding)` = `sha256:<hex>`                                                                                                                                                                                                                                          |
| `hash.ts`                           | Synchronous SHA-256, HMAC-SHA256, HKDF-SHA256 (verified against `node:crypto` in tests)                                                                                                                                                                                                              |
| `enroll.ts`                         | Enrollment code, `code_auth`, `code_bind`, `bindingMac`, `verifyBinding`                                                                                                                                                                                                                             |
| `bridge-auth.ts`                    | Ed25519 challenge and HTTP signature helpers, key id, rotation signature                                                                                                                                                                                                                             |
| `untrusted.ts`                      | `wrapExternal`, `sanitizeExternal`, `stripSpecialTokens`, `sanitizeMetaValue`                                                                                                                                                                                                                        |
| `quiet-window.ts`                   | `isQuiet`, `nextQuietEnd` (Intl, any IANA zone, DST-safe)                                                                                                                                                                                                                                            |
| `push.ts`                           | `PushPayload`, `buildPushPayload` (fixed templates, no free text field; `push-words.ts` adds a browser reply's preview), `badgeCount` (the one app-icon number)                                                                                                                                      |
| `fingerprint.ts`                    | `fingerprintWords(device_id)`: four PGP words for pin confirmation                                                                                                                                                                                                                                   |
| `http.ts`                           | Request and response schemas and a route table for spec 3.8                                                                                                                                                                                                                                          |
| `native.ts`                         | Native-shell JS bridge messages (page <-> Mac/iPhone web view), strict zod; fixtures in `fixtures/native/`                                                                                                                                                                                           |
| `thread-sessions.ts`                | Option C: the per-thread switch, `dedicated` settings, `workers.json`, wake file, hub lines; fixtures in `fixtures/option-c/` ([OPTION-C.md](OPTION-C.md))                                                                                                                                           |
| `dialog-card.ts`, `dialog-files.ts` | Needs-you prompts: the `dialog` card (composer, payload, texts) and the files the Mac and the bridge share; `needs-you/1`, `generic-select/1`, `ask-files/1` for photos and files in an answer, and `ask-tabs/1` for one card of several questions ([OPTION-C.md](OPTION-C.md), "Needs-you prompts") |
| `frames-cards.ts`, `frame-base.ts`  | The three card frames (`card.resolve` carries `choice`) and the envelope builders, split out of `frames.ts`                                                                                                                                                                                          |
| `always-allow-tools.ts`             | "Always allow" on a Claude Code tool rule: the `always_allow_tools` entry, the words and the hashes (see below); `always-allow-tools/1`                                                                                                                                                              |

## Always allow on a tool rule

On a permission card that carries Claude Code's own offer (`session_allow.rules`), `session_allow.always_scope` (`main` or a thread id)
says the bridge can keep those rules. The owner's signed `card.resolve` then carries `session: true`, `session_hash` (the hash of the
rules), `always: true` and `always_hash` (`alwaysToolHash`: the sha256 of the canonical `{always_allow_tool: rules, scope}` the button
showed). The bridge stores `{tool, content, scope, added_at}` entries in config.json `always_allow_tools` (at most 50) only when both
hashes match what it holds and the scope it proved; otherwise the tap is the plain "for this session" allow. The list is read leniently
(an invalid entry is dropped, never the list), is written by the owner's signed tap and his signed `config.patch` only, and is never an
agent setting. The bridge does not answer a later call on a stored entry: the supervisor writes each entry as a Claude Code rule
string (`alwaysToolRuleString`: `Tool(content)`) into `permissions.allow` of the settings file of the session of its scope, at that
session's next start, and Claude Code's own engine decides what it covers. `always_scope` is `main` only when the hub socket's peer
pid proves the request is from below Main's Claude Code. The app
offers the button only to a bridge that says `always-allow-tools/1`. See [SECURITY.md](SECURITY.md), "Trust mode, 'Always allow' and the settings lock".

## Config patches: when a save counts

The relay acks a `config.patch` when it stores it. The bridge's answer is what counts: `config.sync` with
`applied: <patch id>` means applied, `error{ref: <patch id>}` means refused (`config_conflict` also re-sends the current
`config.sync`). A `config.sync` without `applied` (an agent's settings card, an edit of config.json) says nothing about a save in
flight. Only for a bridge from before `applied` does the app take any newer config as its save; one that lists `thread-sessions/1`
always sends `applied`, so that feature is never taken off a bridge's list.

A `threads` array is patched per thread: inside an existing thread an omitted key keeps its value and `null` clears it
(`resolveThreadsPatch`). Details: docs/THREADS.md.

### The shell (the `shell` tier, `term-shell/1`)

A third tier: a plain login shell on the Mac, run by the Mac app (`RemoteShellHost`), not tmux. The Mac lists `term-shell/1` (after the
other features, so an older page that reads the first 20 goes without it) and the relay lists it too; a shell open to a Mac without it
is answered `term.closed{why:'unsupported'}`. The frames are the same stream: `term.open{tier:'shell'}` has NO `target` (a shell open
with one, or a view or type open without one, does not parse), `term.opened{tier:'shell'}` answers it, and `term.out`, `term.key`,
`term.input`, `term.input_ack`, `term.resume`, `term.ack` and `term.close` work as above. Differences:

- **`term.resize{term_id, cols, rows}`** is owner-signed and only a shell takes it (the shell is the owner's own pty; the agent's pane
  keeps its size and a resize for a view or type is ignored). The bridge clamps it to 20..500 columns and 5..200 rows.
- **One shell at a time.** The relay allows `TERM_SHELL_MAX` = 1 shell per account (it also counts among the 4 open views); a second open
  is answered `term.closed{why:'too_many'}` by the relay. The ring is `TERM_SHELL_RING_BYTES` = 512 KiB, in the bridge's memory.
- **New close words:** `open_timeout` (the app did not answer an `open` within 15 s), `no_mac_app` (the Mac app's `shell.sock` is absent or refused the connection), `closed_at_mac` (Close on the
  Mac's indicator), and the existing `refused` (the app's own check of the open failed).
- **Bridge to app.** Over `$TALOS_APP_HOME/run/shell.sock` (newline-delimited JSON, one connection = one shell; the contract is kept in
  the project's shared specs, `rterm-shell-contract.md`): the bridge sends the owner's signed `term.open` and each verified
  `term.input` as the exact raw bytes the relay delivered (the app checks the signature again itself), `resize`, `keyframe` and `close`; the
  app answers `opened`, `out`, `key`, `input_ack` and `closed`. A closed connection ends the shell.
- **Never stored.** What is typed or printed is never kept: not in a log, history, the audit row (tier `shell`, device, times, why and
  counts only), a problem report, a push or the page's storage. On open the bridge writes one fixed-text system line in Main (the `reply` frame carries `shell_opened{device_id}`) and the relay pushes it, in fixed words and through quiet hours, to every pinned device except the one that opened the shell.
