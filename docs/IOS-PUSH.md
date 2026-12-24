# iPhone app push (APNs)

Native push for the iPhone app. Web push for browsers and the Home Screen app is untouched and keeps working.
Everything below is inert until the four `APNS_*` variables exist on the relay: the Settings row says "Needs setup".

## What it does

- The relay signs an ES256 token with your `.p8` key (refreshed every 50 minutes) and sends HTTP/2 requests to Apple.
- The app asks iOS for a token only when you tap "Turn on notifications". The page signs the token with the device key; the relay
  accepts it only from the pinned device, fresh within 2 minutes, once.
- The alert Apple sees is a fixed phrase (`buildApnsBody`): never message text, a card title, a sender, a subject or a thread name. A phone that has registered a notification grant also gets the words inside a seal that Apple cannot read but your Talos server can (it builds the seal), exactly as it can read your messages today (see "Message text and quick actions").
- Quiet window, per-thread notify settings, the master switch and "app is open" apply exactly as for web push.
- Web push is untouched and always sent: an iPhone that has both the Home Screen app and this app gets both, and a Mac Safari subscription is never muted. The two
  are separate devices to the relay; to stop the double buzz, turn notifications off in one of them. Settings > Notifications has a
  "Turn off" on the browser row (it unsubscribes the browser, deletes it at the relay, and is remembered on that device so the next open does not
  switch it back on), and the iPhone row says the same thing in a plain line.
- Only Apple's 410 deletes a token. `BadDeviceToken` or `DeviceTokenNotForTopic` are logged and the token is kept (they can mean a typo in `APNS_BUNDLE_ID` or the wrong host). The app re-registers its current token once per page load (and again when it returns to the front after five minutes), not on route changes, and only if you turned notifications on and did not turn them off.
- A bad or half-set `APNS_*` never stops the relay booting: it logs which variable is missing or malformed (never the value) and native push stays off.
- Apple shows only the newest notification per collapse id, whichever relay sent it. The relay makes that id from the tag (`thread:general`, `mac`), its relay id and its `DATA_KEY`, so two Macs on one phone never replace each other's. The plain tag goes out as `thread-id`.
- Signing out (or "sign out everywhere") removes the phone's token. Turning notifications off for Talos in iOS Settings makes the app tell the relay on the next open.
- Nothing a person or an agent named reaches Apple, at any setting. An iPhone push is TLS to Apple only (web push is encrypted to
  the browser), so on the APNs path every thread except the built-in General and Inbox reads "a thread", and no thread id appears
  anywhere in it (not in the alert, the deep link, the grouping id or the collapse id). Instead the relay puts in an opaque,
  random reference; tapping opens `/open/<reference>`, the signed-in app asks the relay what it means, and goes to that thread.
  If the relay cannot be asked (no signal, a restart), the app stays on "Opening…" and asks again; only a reference the relay does not know goes to the start page.
  A card keeps its own deep link (card ids are random). The Apple payload uses fixed strings only: the title Apple gets is always "Talos"
  (never the agent's name; with several Macs paired the phone itself puts the Mac's name there when it opens the words), and General and Inbox are the words "General" and "Inbox", never the names in the config, so a renamed
  General or a renamed agent never reaches Apple. **Show thread names (Settings > Notifications) governs browser notifications and, for a phone that turned message text on, the thread name inside the seal; the Lock Screen box shows every name unless it is Never** (never the Apple-visible part),
  and the iPhone row says so.
- Notification buttons: Open opens the card. Approve opens it armed. The arm is passed in memory by the app shell (`onNativePushAction`), never in a URL, so a link in agent text (`?arm=primary` or anything else) cannot start an approval prompt in a browser or the app. It is spent once, at one place, and lapses after two minutes. On a phone with an act-device certificate, Approve on a card runs in the background and none of this is used ("Approve in the background" below). Without one, on a `TALOS_CARD` notification (a high-risk card) the Approve tap that iOS delivers also gets a one-time token, made by the app (`ApproveHandoff` in TalosPushCore): 32 random bytes kept only in the app's memory, with the card id and the hash of the words the notification displayed. The page must spend the token with the app (`claimApprove`) before it signs; it then signs and sends the owner's `card.resolve` with its own device key at once, with no second tap, and the card says "Approved" and its title (no card approval has an Undo, so none is offered). It does this only for a plain high-risk approval card (`decision` or `generic`) that the notification showed whole, that is still pending, unaltered and unexpired, and whose words hash to what the notification displayed. A tap that launched the app waits up to 10 seconds for the page to be ready to sign (its config, the connection, this device confirmed) before it decides; one run per token, which a second view of the card or the same tap delivered again joins. A token is good once, for its own card, for two minutes, and is forgotten on a relay switch or relaunch. A link, a typed URL, page content or a plain tap never carries one. Cards the bridge answers in the app only (a CLI card, permission-mode, update-resend, session-error, peer-address) and every other card are shown with their button focused, as before; so is a card the page cannot sign for right now (offline, not confirmed, the key unusable), with a line saying so. The Approve button also needs the phone unlocked. An expired, changed or already decided card ignores it. The app only redirects away from `/card/<id>` once a `ready` has landed (a cached snapshot never decides a card is gone), so a card that arrived while the app was closed still opens; this is shared with web push.

## Owner steps (needs the paid Apple Developer membership)

1. **App ID**: developer.apple.com > Certificates, Identifiers & Profiles > Identifiers > your app's ID (the same bundle id you put in
   `ios/Local.xcconfig` as `TALOS_BUNDLE_ID`) > turn on **Push Notifications** and **Time Sensitive Notifications** > Save. The share
   extension (`<id>.share`) does not need either. Time Sensitive is what lets an approval ("Needs you") through a Focus or Scheduled
   Summary instead of being held. `App/AppPush.entitlements` carries `com.apple.developer.usernotifications.time-sensitive`, so the
   provisioning profile must include the capability: tick it before building, and let Xcode regenerate the profile (automatic
   signing does this) or re-download it. A build whose profile lacks it can fail to sign (Apple rejects an entitlement the profile does not grant). If you skip the
   capability, delete that key from your copy of `AppPush.entitlements`; approvals then arrive as ordinary alerts that Focus can hold.
2. **Key**: Keys > + > name it, tick **Apple Push Notifications service (APNs)** > Register > download `AuthKey_XXXXXXXXXX.p8`
   (one download only). The 10 characters in the file name are the **Key ID**.
3. **Team ID**: Membership details > Team ID (10 characters).
4. **Railway variables** on the relay (a deploy; never commit them):
   - `APNS_KEY_ID` = the Key ID
   - `APNS_TEAM_ID` = the Team ID
   - `APNS_KEY_P8` = the whole contents of the `.p8` file (literal `\n` for newlines is fine)
   - `APNS_BUNDLE_ID` = your bundle id (the APNs topic; must equal `TALOS_BUNDLE_ID`)
5. **Build with push**: add one line to the untracked `apps/mobile/ios/Local.xcconfig`:
   `TALOS_APP_ENTITLEMENTS = App/AppPush.entitlements`, then `pnpm --filter @talos-app/mobile cap:sync`, rebuild and reinstall.
   Without that line the app builds as before; tapping Turn on then makes iOS say the build has no push capability and the row reads "Needs setup" until the app is rebuilt.
6. In the app: Settings > Notifications > iPhone notifications > Turn on notifications > Allow.

## Message text and quick actions

Status (2026-11-01): built end to end and tested in pieces, **not yet run on a real phone**. The relay, the Mac and the
protocol are in `packages/protocol/src/push-rich.ts`. The phone half is Swift: `TalosPushCore` (`RichPush`: open a seal, choose
the buttons, sign an action), `TalosPushShared/NativeKeyStore.swift` (keys and grant in the shared Keychain group),
`TalosPushExtension` (the notification service extension that opens the seal) and `App/Plugins/TalosQuickAct.swift` (Reply and
Approve in the background). Message text is **on by default** (`PUSH_TEXT_DEFAULT` in `packages/protocol/src/config.ts`, the same constant the Mac's browser-notification setting uses). The one "Turn on notifications" tap registers the token and then makes the grant, so a new phone gets words with Reply and Approve at once. The row before Turn on says only "Turn on notifications to see message words, with Reply and Approve for simple ones. Apple never sees the words. You can switch them off any time."; the detail belongs here and in the in-app help: the words travel sealed (Apple only gets the fixed phrase), only this phone can open them, and your Talos server can still read them, as it can your messages. The default applies at that tap and nowhere else: opening the app never makes a grant. The owner's own choice always wins: a tap on "Use a fixed phrase only" or "Show message text" is kept across Turn off and Turn on (`talos.nativePush.textPref`). A page from before the default (it had recorded keys) keeps its stored "off" and is offered words once ("Show message words in notifications?", Turn on or Not now; Not now is remembered). Signing out clears the choice, so the next person gets the default. If the grant cannot be made, notifications stay on and the row says "Notifications are on, but message words didn't turn on." with Try again; it never says words are on. Lock-screen words are visible to anyone holding the phone: the row and the Home card say "On a shared phone, set Show Previews to Never for Talos: iPhone Settings, Notifications, Talos, Show Previews." The page renews the grant on open only while text is on (`features/pwa/nativePush.ts`). A phone with no grant, or an older app, gets the fixed phrase exactly as before.

What is proven: the Swift opens a seal the TypeScript made and the TypeScript accepts an action the Swift signed
(`packages/protocol/fixtures/push-rich`, `swift test` in `apps/mobile/ios/TalosPushCore`); the whole app and both extensions
compile for the simulator. What is not: the extension running inside iOS, the shared Keychain with a real signing team, a Reply
or Approve pressed on a real lock screen, APNs delivering `mutable-content`. Try it from a TestFlight build with the paid
push entitlement: Settings > Notifications > Turn on notifications (the row should say "Notifications show a fixed phrase"), then
tap Show message text; the row should say "Replies and cards show their words";
send a message from the Mac and expect its text on the lock screen and a Reply button; press Reply (it asks for Face ID or the
passcode) and expect the text in the thread; send a small decision card and expect Approve; send a high-risk email card and expect
Approve too (open the app once first, so it can certify its Secure Enclave key), press it with Talos closed and expect the
card resolved on the Mac; revoke the phone and expect the next press refused. If the lock screen shows the fixed phrase instead, the extension did not run or the Keychain group did not match.

Keys belong to one pairing each. The encryption key, the action key and the grant are Keychain items named by a key id the PHONE
minted when it scanned the relay's code (`enc.<key id>`, `act.<key id>`, `grant.<key id>`; the key id is the profile's data store
id), never by the relay's own id: a relay chooses its own id, so a hostile relay can claim an earlier relay's, and a new scan must
never reach the earlier pairing's keys. Removing or replacing a relay deletes its items, and at every launch the app deletes the
items of any pairing no stored profile owns (a deletion that failed is tried again then). The notification extension tries each
paired relay's key on a seal (the active relay first); the seal opens only with the key of the relay that made it, so that pairing is
the push's relay, and the extension believes nothing the push says about where it came from. A push from a paired relay that is not
the active one shows its words with no Reply or Approve; a push no paired relay's key opens stays the fixed phrase. The
extension also marks each push it opened with the key id of its pairing (`talos_from`), after dropping any mark the relay sent. The
phone never tells a relay or a page that id. A tap opens its path only on the Mac the push is marked for; "this thread is on screen"
and "read" act only on that Mac's notifications. A push with no mark (a fixed phrase) counts as the only paired Mac's; with several
Macs paired nobody can say whose it is, because every relay calls its first threads General and Inbox, so the tap opens
Your Macs, the list of paired Macs, and its path goes nowhere. With exactly one Mac paired an unmarked push is that Mac's, also after another Mac was removed or paired again. iOS holds one APNs registration for the whole app, so the phone gives it back only when no Mac is paired any more. Keys made
by the single-relay builds may be known to a relay the owner has left, so they are deleted at launch, not adopted: turn "Show message
text" on again once per relay.

A button press must come from button data the extension made. The extension adds to the data (`talos_rich`) the key id of the pairing
(`r`) and a MAC (`m`): HMAC-SHA256, base64url, over the ASCII text `talos-rich/v1` followed, for each of `r`, `t`, `c`, `h` and `shown`
in that order, by a line break and `<field>=<UTF-8 byte count>:<value>` (a field that is absent counts as an empty value), keyed by
HKDF-SHA256 (secret: the pairing's 32-byte encryption private key, empty salt, info `talos-rich/v1 hmac`, 32 bytes). Before any
action key or grant is read, a press checks that `r` is the active pairing's key id and that `m` verifies with that pairing's key;
a missing or wrong `m`, or another pairing, is refused with a fixed notice and nothing is signed or sent. The press looks at the
active pairing again just before the frame goes out.

What the phone has to do, and what each side checks:

1. **Grant.** Only after you tap "Show message text". The phone makes two keys that never leave the shared Keychain: an encryption key and an action key. The page
   signs their public halves with the pinned device key (`native.grant`, 30 days at most) and posts it to
   `POST /api/push/grant` (session, CSRF, single-use nonce). `GET /api/push/grant` says whether the relay holds a current one,
   never the keys. A signed `native.grant.revoke` takes it away; the Sign out button and sign-out-everywhere delete it at the relay. Idle expiry does not, and the phone only learns of it at its next open (a 401 there empties its Keychain). Until then, and after it, the relay keeps sealing text for the phone and `POST /api/native/act` accepts taps, because that route needs no session: it checks the grant, not the cookie. A grant is renewed whenever less than 20 days are left, so at the last open it had 20 to 30 days left and the session's 14-day idle limit leaves text and buttons working for about 6 to 16 more days (reasoned from the code; the cookie-free route is tested in `apps/relay/test/push/native-act.test.ts`, an expired session end to end is not). The next open after you sign in again (a signed-in device only signs in; it does not need to be paired again) takes the grant back (see below). A grant for a device the Mac revoked is never used to seal.
2. **Seal.** For a phone with a grant the relay adds `talos.enc` to the APNs body: ECDH P-256, HKDF-SHA256, AES-256-GCM, a fresh
   key per push, bound to the device, kind, card and a random push id. The alert stays the fixed phrase (it is what shows if
   the extension cannot open the seal or the seal would push the body past 3900 bytes). The sealed words for a card come from
   `cardNotice`: title, summary, destination, body, fields, warning and the button label, with invisible and direction-changing
   characters made visible and link codes taken out (`cardWords`; a card that had one is answered in the app only). The card id and hash ride in the seal for every card a notification can
   approve; the risk rides with them only when that text is the whole card.
3. **Reply.** The extension only shows the words and picks the buttons. Pressing Reply (the phone must be unlocked) wakes the app in the background, which signs and posts `native.act` to `POST /api/native/act` with no cookie. The credential is the chain device key
   to grant to action key. The relay checks it, claims the action id (a retry of the same bytes is answered "done", the same id
   with other bytes is refused), stores the reply for the Mac and for the app, and queues it. The Mac checks the chain again
   against the key it pinned.
4. **Approve in the background.** A phone that holds an act-device certificate gets the `TALOS_CARD_ACT` category (Open,
   Approve) on every card that arrives with its id and hash: every kind and risk, cut or whole. Approve is signed by a key
   made in the iPhone's Secure Enclave (the app makes it once, the page's device key signs its public half, the relay keeps
   that certificate at `/api/push/act-device`), and the same `native.act` frame carries the certificate in `cert`. If the
   phone and the relay ever hold different certificates, opening Talos makes a new one, and a tap the relay refuses as a bad
   signature makes the phone delete its copy ("Approve from a notification" in `docs/PROTOCOL.md`). Nothing
   expires; revoking the device turns it off (the short version is "Approve on a notification" in `docs/SECURITY.md`; `actCertAppOnly` in
   `packages/protocol/src/act-device.ts` lists the cards that still need the app). Without a certificate the older rule holds, described in the rest of this step and
   signed by the notification key. That Approve is offered only for a low-risk card whose notification showed the whole card, and never for a card that leaves the
   app (email, message, deploy, publish, purchase), a schedule or an app action, and never for any card that lists a destination
   (a "To:" line), whatever kind the agent gave it: those open in the app whatever risk the agent
   gave them. The phone signs `shown`, a hash of everything it displayed: the title (the extension sets it itself: "Talos", or with
   several Macs paired the name the phone keeps for that Mac; the hash always holds "Talos", and a press is refused when the title on
   screen is neither "Talos" nor that Mac's name now), the subtitle (the thread name, or none) and the body (`shownHash`, `talos-shown/v3`). The relay and the Mac each rebuild that text from
   their own copy of the card and refuse a mismatch, so a relay cannot have the phone show one thing and sign another. The
   guarantee is the check at the press: the phone hashes what the notification on the screen actually displays and signs
   nothing unless it is the hash the extension stored, so a push the extension never rewrote cannot show one card and carry
   another. On top of that, when the extension runs it keeps button data and the Reply and Approve buttons only from a seal it
   opened, so a seal it cannot open is shown plain, with no button that signs. A push sent without `mutable-content` never
   reaches the extension and keeps whatever buttons the relay gave it; any Reply or Approve on it is refused, because its button
   data carries no MAC that only the extension can make (see "A button press must come from button data the extension made"). The signed approval
   also carries `shown_v` (the hash version), which an older phone never sends: an older build signed whatever hash the
   notification data held, so the relay and the Mac refuse its approvals, and it is told to open Talos. A card
   with an attachment or a hidden payload is never approvable here. The relay and the Mac also refuse a high-risk card on this path. In the iPhone app, the Approve on a high-risk card's notification is a different button: it opens the app, which for some cards signs the approval with no second tap and no passkey (see "Notification buttons" above, and "Approve on a notification" in `docs/SECURITY.md`).
5. **Sleeping Mac.** (An Approve is also capped at 12 hours from the phone's signed time, on the Mac's own clock; the relay's stamp cannot extend that. Past it the card stays pending and you get the failed-tap push. A Reply keeps the 8-day rule.) A tap is good for 10 minutes by the phone's clock, judged at the moment the relay took it (the relay stamps
   `relay.received_at`). The Mac judges both a Reply and an Approve at that stamp, so a tap queued while the Mac slept still runs
   when it wakes (a Reply for as long as the frame is still held: the relay keeps a frame `BUFFER_DAYS` days, 7 by default, and the Mac's own outer limit is 8 days; an Approve up to 12 hours), **as long as the card itself is still alive**: a card's own expiry is
   always judged on the Mac's clock, so a card that ran out while the Mac slept is expired, not approved. (The app's own
   `card.resolve` follows the same two rules: the 10 minutes judged at the relay's stamp, and the 12 hours on the Mac's clock; past 12 hours the app is told to tap again.) If the Mac refuses a tap for any reason, the relay
   puts the card back to pending, adds a system row to the thread and sends a push ("That tap did not go through. Open Talos to
   check."), because the relay already told the phone "done" when it queued the tap. If the Mac never comes back, a Reply gets a `not_delivered` receipt and an Approve puts the
   card back to pending with a system row. A Mac that predates the feature (no `native_act/1` in its hello) gets
   `409 mac_update_needed` instead of a silent "done".

A permission card whose notification cannot show the whole call is sent with the Open category. A phone with an act-device
certificate adds Approve from the seal, except for a repeated request id, which has no Allow anywhere and no Approve here.

Turning message text off: Settings > Notifications > iPhone notifications has "Use a fixed phrase only" (and "Show message
text" to bring it back). Off takes the grant away on the phone first, then at the relay, and the choice is remembered on the phone
so opening the app never makes a new grant. If the relay cannot be reached when you tap, the phone is cleared at once, the row says the server has not confirmed it, and every open asks again until it does. Signing out, a blocked iOS permission or cleared page storage also put text back to off, and the next open takes any grant the relay still holds back. The row says text is on only when your choice, the keys on the phone and the relay's grant all agree. Words that are already on the lock screen or in Notification Center are taken off too: the extension marks every notification whose words it opened (`talos_text` in `userInfo`), and clearing the grant (text off, Turn on, Turn off, sign-out, a revoked pairing, a blocked permission) removes only the marked ones, never a fixed-phrase notification (`identifiersShowingText`, tested in `PushCoreTests`; that `clearGrant` calls it, in `apps/mobile/test/config.test.ts`). Limits: this works only in a build that has the marker, so a notification delivered by an older build keeps its words until you swipe it away; and that iOS hands the rewritten `userInfo` back to the app is not proven without a real iPhone. A phone that never turned text on (including one that had notifications on before
this feature) also shows the fixed phrase until you tap "Show message text".

Who can read what, plainly: **Apple cannot read the message text, but your Talos relay can**, the same as it can read all your messages
today. The seal keeps the words from Apple; the relay builds it, receives every Reply over TLS and stores events encrypted with a
key it holds itself.

What this does not protect: the relay reads every notification text and every Reply in plain text (it builds the seal, and it
receives the Reply over TLS), and stores events encrypted with a key it holds itself. The seal keeps the words from Apple. It is
not end-to-end encryption between phone and Mac.

### Why was that push plain?

Settings, under the iPhone notifications row, has one line: "Last push showed its text." or "Last push was plain: ..." with the
cause. The relay keeps the latest outcome per phone (table `core_push_last`, one row, no history) and `GET /api/push/apns` returns
it as `last: { rich, reason?, id?, at }`. `at` is when that push started, and an older start never replaces a newer one. `id` is
the seal's id when the push left sealed. The relay's reasons: `no_grant`, `grant_expired`, `grant_bad`, `seal_failed`, `too_big`,
`grant_changed`. Only a push that was given text (a reply or a card) writes the row: Send test and reminders do not. Pushes Apple
refused, and pushes that hit the send deadline, are not recorded. The row goes with the phone: turn off, Apple's 410, a new token,
sign-out and revoke all delete it.

A phone may add its own reason through the optional TalosPush call `lastPlainReason()`, which returns
`{ reason, id, at }`: `reason` is `phone_no_key`, `phone_open_failed` or `phone_timed_out`; `id` is the `id` of the sealed envelope
(`talos.enc.id`) of the push it could not open; `at` is milliseconds since 1970 (a value under 1e11 is read as seconds). The page
uses the phone's reason only when its `id` is the id the relay recorded, so a report about an older push never describes a newer
one. An older app without the call is fine. The codes live in `packages/protocol/src/push.ts` and the words in
`apps/web/src/features/pwa/plainPushWords.ts`.

## Lock Screen box (#1713)

One Live Activity follows the threads: up to three rows, whoever waits first, each Working, Waits for you, Done, Stopped or No news. Never a
message, question, command, file or error text, never a sound, and a tap opens the Mac the box is for and the thread of its top row. The tap is the widget's own address,
`talos-follow://open/<mark>/<row ref>`; the scheme is not registered, and the system hands the address to the app that holds the widget (seen on a
simulator, warm and cold start, with no `NSUserActivity`; not seen on a phone). The app takes it as text from outside: only exactly that form, with a
mark this phone made, opens that Mac (`MacSwitcher.openMac`) and then `/open/<ref>`, the path a notification tap uses; any other address of the
scheme shows the list of Macs. With no address the system's `NSUserActivity` (type `NSUserActivityTypeLiveActivity`) is the fallback: with one box
the app reads its own box for the top row, with several it shows the list. A tap approves nothing. iOS 17.2 or newer.

- **Mac to relay.** `follow.state` (protocol `follow.ts`, bridge `router/follow-publisher.ts`): thread ids and one of four words per thread,
  coalesced, repeated every 4 minutes while any thread is in play, retried after a refused send. Sent only to a relay that lists
  `lock-follow/1`.
- **Phone to relay.** The app watches for the push-to-start token and the running box's token; the page signs them with the device key and posts
  `push.activity` to `POST /api/push/activity` (fresh, once, this session's pinned device, like the APNs token). Tokens are kept sealed; logout
  and logout-all delete them. An older relay answers 404 and Settings says the server needs an update.
- **Relay to Apple.** `core/follow.ts`, apns-push-type `liveactivity`, topic `<bundle id>.push-type.liveactivity`, an `alert` only on the start, with a fixed phrase ("Following your agents", no name) and no `sound`, as Apple's page asks; updates carry none.
  A start goes to the push-to-start token when a thread waits, or an agent has worked a minute with nobody at a screen; updates and the end go to
  the box's token. Nothing starts in the quiet window or with the master switch off; a thread set to Off is left out, one set to "needs you" shows
  only when it waits. Silence from the Mac for 10 minutes turns every row to No news (only for a report that listed rows: the Mac sends no heartbeat for an empty list, and an empty list claims nothing) (and is Apple's stale date); after 30 the box ends.
- **Mark.** The box's fixed attributes carry an opaque mark of its pairing: 16 random bytes the phone makes per pairing for this purpose only (never derived from a name, address, key or id), registered with the tokens and handed back with every token event and every tap. It only matches; it grants nothing. A token event or tap with a mark the phone never made is ignored, and the relay drops a box token whose mark differs from the one registered.
- **Several Macs.** Each Mac has its own box (a new box ends only older boxes with the same mark). An activity token or an ended note goes only to the page of the Mac whose mark it carries and is kept until that Mac is opened; the start token goes to every page with that page's own mark. A tap on a box opens the Mac its mark belongs to (`MacSwitcher.openMac`), then the thread: the widget sets `talos-follow://open/<mark>/<row ref>` as its `widgetURL` (the scheme is not registered; the system hands it to the containing app), and the app reads exactly that form as text from outside. Any other address of the scheme, and a tap that arrives only as the system's activity while more than one box is showing, opens the list. Removing a Mac or signing out ends that Mac's box and deletes its mark only; a switch touches neither. With two or more Macs the box shows its Mac's name beside "Talos": the widget finds the pairing whose key opens its row seals and reads the stored name from the shared Keychain group it already uses (no new permission). The switch in Settings applies to the whole phone.
- **Swipe, sign-out, restart.** A box the owner swipes away does not start again for the rows that were on show; only a thread that newly waits, or work that newly begins, starts one. An "ended" note names the box's token, and the relay clears only that token. Sign-out, switching the box off and removing a server end the box on the phone at once (and delete its mark); the relay deletes the phone's rows at once and keeps only the box's token, sealed, on a list of boxes to end: the end goes out at once and, if Apple does not take it, again every minute (for 12 hours at most, which is also how long Apple holds it for a phone that is offline). A phone removed from either revoke route, or that the Mac no longer trusts, is treated the same. The app keeps the latest push-to-start token and gives it to every page load and pairing; a failed post is retried after 5 s, 30 s, 2 min and 10 min. Main (General) shows Working and Done from the status the chat's "Talos is working" line reads. If the Mac drops off while Main works, the chat status is reset to idle; that is no end, so the row says No news, not Done. A swipe silences only rows still in the state they were swiped in. A start token Apple calls dead is dropped; after a relay restart with no word from the Mac a showing box is left alone for 10 minutes, then says No news.
- **The box's own token without a page.** A start push carries, next to the mark, a random 32-byte ticket in the box's fixed attributes; the relay stores only its sha256, before the push leaves for Apple. The app can then post the box's token itself, `POST /api/push/activity/box` (no cookie, no signature; body at most 2 KB, a limit per address): `{v, mark, ticket, env, activity_token}` or `{..., ended_token}`. The relay finds the phone by the ticket's hash (the request names none), checks the mark and env, and can only set or clear that box's token: never the start token, the mark, the env or a new row. At most 5 token changes per ticket; ending the box still works after that. The ticket is void at a new start, when the box ends, on switch off, sign-out, a removed phone, and after 12 hours. When the phone is removed before its box has reported a token, the ticket's hash moves to the list of boxes to end and stays there until the ticket's own end (12 hours): a late token posted with it is taken once, only to end that box, and the app is answered as for a normal token. A wrong, expired, voided or used-up ticket, a wrong mark and a malformed body all get the same 401. Neither ticket nor token is logged. The page route stays for the start token and as a second way. Not tried on a real iPhone: whether iOS wakes the app to post it on a locked phone.
- **The box's token without a page.** With the phone locked no page is awake, and if iOS ended the app a background start makes no window at all. So the server puts a one-time ticket (32 random bytes; it keeps only the hash) into the start push next to the mark, and the app tells the server the box's own token itself: `POST /api/push/activity/box` of the pairing the mark names, body exactly `v: 1, mark, ticket, env` and one of `activity_token` or `ended_token`. The address comes only from that pairing's stored profile (https; an unknown mark sends nothing), through a session of its own with no cookies, no cache and no redirects, inside background time. 204 is done; 401 is final for that ticket; 429, 408, 5xx and no connection are kept and tried again at the next wake or opening. The box's token goes before its "ended" note, the same token is not sent twice, and at most five changes are sent per ticket. What waits is kept in one device-only Keychain item (after first unlock) with the latest push-to-start token, and goes when it is done, when the box ends, when its Mac is removed, and the start token when the last Mac is. A box with no ticket (an older server) is left to the page. A Mac whose server cannot be reached never holds up another's box (it is skipped for that pass, and a pass starts nothing new after about 20 seconds); only 400, 401, 404 and 413 end a ticket, any other answer is kept and tried again; what waits is also sent at each opening of the app and at an unlock. Before the first unlock after a restart nothing can be read: the app judges and ends no box then, decided by a fixed "readable" entry the app writes while it is on screen. The switch is off by default in this trial build. The app still keeps, on the phone only, at what time iOS last woke it in the background for a new box and at what time your Talos server was told how to update that box (`getStatus`, `trial`); no page shows it and no bug report carries it. Only that box's own token counts; a box found while the app is opened is no wake. A box starts only when the server is set up for iPhone notifications, not in the quiet window and not with notifications switched off. Not tried on a real iPhone: whether iOS wakes the app on a locked phone, also after the owner swiped it away.
- **Names.** Apple gets an opaque row reference (the one notifications use), a state code and, per row, a seal made for that phone's own
  notification key (kind `follow`), for every thread unless "Show thread names" is Never. No grant or a hidden name: no seal, the row says "A thread". The
  widget extension opens the seal itself, with the key in the shared Keychain group, so it needs the same grant as message text: names show only if "Show message text" is on for the phone too. Nothing logs a
  name, token or key.
- **Not tried on a real iPhone:** opening the seal while the phone is locked (the key is readable after the first unlock), whether the start's alert phrase shows a banner on a real phone or the box appears silently, and whether the web view runs long enough in the background to sign the box's token when iOS starts the box while Talos is closed.
  Until that token reaches the relay the box shows what it was started with and turns to No news after 10 minutes.
- **Apple side.** A bundle id `<app id>.follow` for the widget extension (Automatic signing creates it with the paid team). No new App Group, no
  new Keychain group, no new capability: the push key already covers Live Activity pushes.

## Passkeys in the app (WP-I6)

No card approval asks for a passkey, high risk or not: the passkey step-up was removed on 2026-11-14 (see "Sign-in and
devices" in `docs/SECURITY.md`). The iPhone app signs in with a setup code. A high-risk card is approved by the owner's
signed tap, or from its notification as described in "Notification buttons" above.

The app-association pieces are still in the repo, all inert until set, and no card approval uses them. Apple's engineer on the
developer forums: "In iOS 16, passkeys can be used in a WKWebView if the client app is using Associated Domains for the relying
party." (https://developer.apple.com/forums/thread/723273). This app's minimum is iOS 17.0.

1. **Relay** serves `/.well-known/apple-app-site-association` with `{"webcredentials":{"apps":["<TEAM>.<BUNDLE>"]}}` when
   `APNS_TEAM_ID` and `APNS_BUNDLE_ID` are both set (the ones you already set for push; the `.p8` key is not needed for this). Unset
   or malformed = a plain 404, as before. Apple wants HTTPS, a valid certificate and **no redirects**
   (https://developer.apple.com/documentation/xcode/supporting-associated-domains). Apple's own CDN fetches it, not your phone, so
   a change can take a while to show.
2. **App build**: `App/AppPush.entitlements` (the opt-in file) carries `com.apple.developer.associated-domains` =
   `webcredentials:$(TALOS_RELAY_HOST)`. Add one line to the untracked `apps/mobile/ios/Local.xcconfig`:
   `TALOS_RELAY_HOST = <your relay host>` (the bare host, equal to the relay's `RP_ID`, no `https://`). It is not in the free-tier
   `App.entitlements`, so a free Personal Team build is unchanged. Tick **Associated Domains** on the App ID in the developer
   portal (same place as Push Notifications), then rebuild and reinstall. A debug build can add `?mode=developer` to the entry while
   you test to skip Apple's CDN.

A passkey is bound to the relay's RP ID (the host). Moving to a different relay host voids every passkey (decision 0001).

### Sandbox vs production

The app reads how the build was signed (its provisioning profile's `aps-environment`). A build run from Xcode is **development**: its tokens are sandbox tokens and the app reports `sandbox`, so the relay sends to `api.sandbox.push.apple.com`. A Release build for TestFlight or the App Store is
`production` (`api.push.apple.com`); Xcode rewrites the entitlement when archiving. The same `.p8` key works for both. A token sent to the
wrong host is `BadDeviceToken` and is kept; open the app once after switching build type and it registers the right one.

### Keep out of git

The bundle id, Team ID, Key ID and `.p8` live only in `ios/Local.xcconfig` (gitignored) and Railway variables. Nothing in the repo
holds them; the repo's bundle id is the placeholder `app.talos.shell`.

## Tests

`pnpm exec vitest run` covers the sender against a local HTTP/2 fake Apple (`apps/relay/test/push`), the relay routes, the web row and
plugin wrapper (`apps/web/test/native`), and the iOS config (`apps/mobile/test`). `pnpm --filter @talos-app/mobile test:swift` runs the
Swift core tests. Real delivery is smoke I-S5 (needs the key and a phone).
