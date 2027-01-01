# Security and privacy

What Talos can do on your Mac, what leaves it, and what goes wrong if a part is broken into. The first half is for
everyone. The second half is for an IT person. This page describes a new install with today's default settings.

## The short version

- Your agent works on your Mac as you. It can do most things you can do there.
- Approval cards are mostly a rule your agent is told to follow. They are not a lock.
- Whoever runs your Talos server can read what is stored on it. Use your own server, or one run by someone you trust.
- Your agent is Claude. What it reads to do its work goes to Anthropic, under your own agreement with them.

## What Talos can do on your Mac

- **Files and commands.** Your agent can read and change files and run commands with your own user account.
- **A folder you drop on a thread.** The Mac app counts it first and copies it only after you press "Give it to Talos". Your agent
  can read the copy like any other file; your own folder stays as it is, and copying sends no file to your Talos server. Hidden files, key
  files and instruction files are left out. Talos does not notice a password inside an ordinary file. The copy is in that thread's
  folder: to take it back, delete it there in the Finder. Your agent may already have read it.
- **The screen.** Once macOS allows it, your agent can see, click and type in almost any app. "Let my agent use any app" is on
  from the start. The common web browsers, System Settings, Passwords, Keychain Access and iPhone Mirroring stay closed until you add them.
- **Your approvals.** When your agent uses the mouse and keyboard, it can't press Approve for you or type into Talos's own terminal.
  The rest of the Talos window is open to it: it could write a message there as you, or change a setting.
- **Work on its own.** Scheduled jobs run while you are away.
- **Updates.** A new install updates itself. You can turn that off. The updater takes only releases signed with the Talos release
  key. Before an update Talos posts a warning and waits up to about 3 minutes, less if your agents finish. Then it restarts your agent, even in the middle of an answer.
- **A terminal from afar.** From a phone or browser you paired, you can open a terminal on your Mac. It closes after an hour at
  most. When someone opens a full command window, your Mac shows it and your other devices are alerted. That window also closes after 10 minutes without typing.
  Looking at your agent's own terminal, or typing into it, gives no alert.
- **The microphone.** Only the Hands-free screen (a try-out, off until you turn it on) can use your microphone, after you tap Start
  and allow it. OpenAI then gets your voice, your chat names, recent messages of the open chat and your agent's answers.
  No Talos page gets your camera. Programs your agent runs are a separate matter: macOS decides about those.

## What asks you first, and what doesn't

You choose how much your agent asks: **Auto** (what setup suggests), **Ask me**, or **Bypass**, which never asks. In Auto,
Claude itself judges what is risky enough to ask about. A project that runs without a window makes and changes files in its own folder without
asking. On Auto and on Ask me, just looking at files doesn't ask.

| What                                                               | Does it ask?                                                                                               |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Sending, posting, paying or deleting for you                       | Your agent is told to show you a card first. It is a rule, not a lock, and your agent could miss it.       |
| Something you chose "Always allow" for                             | No. For sends and settings you see a line in the chat. For a command or tool only once, when you allow it. |
| Changing a Talos setting you just asked for                        | Usually no. It is changed at once and you are told how to undo it.                                         |
| A new scheduled job your agent suggests                            | Yes, when it uses Talos for it. It is told to do that.                                                     |
| A small change to a job                                            | Yes, unless you always allow schedule changes.                                                             |
| A one-time reminder your agent sets for itself                     | No.                                                                                                        |
| Editing your agent's shared notes from a thread with its own agent | No.                                                                                                        |
| On Auto: a project's files in its own folder                       | No. Deleting, commands, hidden files, files that can run and anything outside the folder still ask.        |
| On Auto and Ask me: looking at files in your home folder           | No, when Talos can tell that it only looks. Names that sound like passwords or keys still ask.             |
| Turning on "Fewer questions"                                       | You turn it on yourself. Your agent has no command for it, but could click the switch.                     |
- One tap approves a card. Talos doesn't ask for Face ID each time.
- "Lock Talos settings" makes your agent ask before it changes a setting. It is off until you turn it on. It is a rule your agent follows, not a wall.
- Emails and other messages from outside reach your agent marked as "not from you". That makes tricks harder, not impossible.

## What leaves your Mac

| What                                                      | Where it goes                                                                                                                                  | How long it stays                                          |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| What your agent reads and writes                          | Anthropic, who run Claude                                                                                                                      | Their terms decide, not Talos                              |
| Messages, cards and files you or your agent send          | Your Talos server, encrypted on its disk                                                                                                       | 7 days, delivered or not                                   |
| A picture, PDF or Office file you open under Thread files | A copy goes to your Talos server                                                                                                               | 7 days                                                     |
| Lists your agent makes for you, with your ticks           | Your Talos server, encrypted on its disk. With a list on the Home Screen, that iPhone too                                                      | Until your agent deletes them                              |
| Web pages your agent publishes                            | Your Talos server                                                                                                                              | Until they are deleted. The app has no button for that yet |
| Bug reports you send                                      | Your Talos server and your Mac, then the address the form names, if any. "Also post it on GitHub": only your words and the versions, in public | 90 days on the server                                      |
| Notifications                                             | Apple, Google or your browser's maker                                                                                                          | Their terms decide                                         |
| What your agent sends through services you connect        | Those services                                                                                                                                 | Their terms decide                                         |

**Copies that live longer.** An Inbox item you have not opened stays 30 days (one from a work tool, 7 days). An item you snooze can stay about 30 days longer. If the server is backed up, a message stays in the backups after the 7 days. On Railway a
daily backup can hold it for about 13 days in all, a weekly one for about 34 and a monthly one for about 96. The server also
keeps up to three older copies of its own database from past updates, until newer ones replace them.

**What the encryption covers.** Messages, cards, files and their names are encrypted on the server's disk. Not encrypted: page
titles, device names, a short form of each thread's name, times and sizes, the names and filters
of connected services, the email addresses a page is shared with, account details of connected services that are not passwords, some network addresses, and for Inbox items the service, the priority and your agent's one-line summary.

**Who can read it.** The server holds the key, so whoever runs the server can read everything on it. Encryption protects you
if someone gets only the disk or a backup.

**Notifications.** Apple sees only fixed phrases such as "New reply in a thread". Once you turn on notifications on an iPhone,
message text comes along too, unless you turn that off. It travels encrypted and only your phone can open it. Browser notifications show up to 80 characters of a reply
unless you turn that off, and are encrypted for your browser. If you turn on the Lock Screen box, Apple can also see what each row in it is
doing, such as working or waiting for you. Apple can't read the names.

**On your Mac.** Messages and files from your chats stay for good, until you choose a time in Settings, under Privacy & sharing, Chats and
attachments. Claude keeps its own record of each chat on your Mac. The Claude sessions Talos starts keep those records for good too, unless you
set `cleanupPeriodDays` in Claude Code yourself. But if you also use Claude Code outside Talos and never set it, that session deletes every
record on this Mac that is older than 30 days, those of your Talos chats included. Your messages in Talos stay. The time you choose in Talos doesn't
delete Claude's records. Talos doesn't encrypt your messages on your Mac, so turn on FileVault.

**Passwords and keys.** What you give your agent on a private card is kept on your Mac as a file that is not encrypted, and backups copy it. The keys
of connected services are in your Keychain. Your agent works as you, so it can read both.

**Deleting a thread** removes its messages from Talos on your Mac. The server's copy goes when its 7 days are over. Claude's
own record stays.

**Without a server** Talos works on that Mac only, and nothing goes to a Talos server. Your yes to a scheduled job, or to a call of your agent that needs a permission, is your own click in a small Talos window.

## If something is taken over

**Only the server's stored data.** A thief without the server's key sees the unencrypted parts listed above. With the key they can read
everything stored there, including access keys of services connected there. They can't send a message as you: each one is signed with a key that stays on your device.

**The whole server.** An attacker can read almost everything that passes through it. They can also change the app it sends to your
devices. Once you open that changed app, it can write to your agent, approve cards and open a terminal on your Mac as you.
It can show you made-up answers, because answers are not signed, and a false sign-in page for Claude, and it can read what you type into the app.
Even before you open the app, it can send your agent made-up messages from outside services. So protect the logins of your server's host and code well.

**Your Mac.** Whoever controls your account on the Mac has your messages, your files and the key that connects Talos to the
server. With that key another computer can pose as your Mac. Talos alerts you to some signs of this, but not to every case.

**An unlocked phone or browser.** It can read your chats, write to your agent, approve cards and open a terminal.
It can also turn on "Fewer questions" and remove your other devices. It can't let a new Mac take over by itself: that needs a passkey. But it can open a terminal on your Mac, connect another device there first, and say yes on that one. A sign-in ends after 90 days without use. Remove a lost device from another one, in Settings under Account & devices: its sign-in and its
notifications stop. Chats saved on it are erased only when it next connects.
If your server is put back to an older backup, a device you removed since then can get in again until your Mac has reconnected.

**Your agent, tricked or misbehaving.** It can do what your account can do: read, change, send and delete, as far as you gave
it access. Any program running as you, your agent included, could also change Talos's own files, such as the list of devices
it trusts. Talos looks for such changes every 30 seconds and tells you in your main thread. A determined program can get around that.

**A link meant for pairing.** It works once, for at most 10 minutes. Your Mac then shows four words and asks you. Say yes only
if you started it and the words match.

## What we have not solved

- Nothing makes a card a hard wall. An agent that ignores its rules, or is tricked by something it reads, may act without one.
- A server that has been taken over can change the app. Signatures don't help against that.
- The iPhone app checks that it is talking to your Mac. If it can't, it warns you and turns off phone features, but you can
  still type and approve. After 24 hours without a check it closes.
- The optional guards and ask rules catch the usual ways of doing something. An agent that sets out to avoid them can.
- The extra lock on protected files is experimental. Some newer Claude Code settings and plugins are not covered.
- Talos refuses most files that are a hidden second name for another file. It can't recognize every one.
- Talos can't take back what your agent already sent to Anthropic or to other people.

## What you can do yourself

1. Use strong passwords and two-step sign-in for your server's host, GitHub and Claude.
2. Turn on FileVault, and lock your Mac and your phone.
3. Choose "Ask me" if you want to see more before it happens. Leave Bypass alone.
4. Look at your list of devices now and then. Remove what you don't know.
5. Give your agent only the accounts it needs.
6. Turn on "Lock Talos settings" if your agent should ask before it changes a setting.

## How to report a problem

Please report a security problem privately: open the Security tab of the
[Talos repository](https://github.com/treynortetik-creator/talos) and choose "Report a vulnerability". Don't open a public issue.

## How to leave

1. In the app, remove your devices or choose "Sign out everywhere".
2. Delete your own jobs in the app first. Then follow [`kit/UNINSTALL.md`](../kit/UNINSTALL.md). `./uninstall.sh` removes only the jobs that came with Talos. With `--purge-app` it also
   deletes Talos's own data on your Mac. It asks you to type `purge-app` first.
3. By hand, delete the folder `.talos-inbox` in your home folder and your agent folder. The guide lists the Talos entries in your Keychain.
4. Delete the server at its host, with its storage and its backups. Nothing on your Mac does that for you.

---

# For IT

Paths and names below are for this repository. Code comments that name another section of "docs/SECURITY.md" mean the
maintainers' own working notes, which are not published.

## Parts and connections

The bridge on the Mac dials out to the relay (the Talos server) and proves itself with an Ed25519 key. Devices reach
the relay over HTTPS and WebSocket. The relay opens no connection to the Mac. A relay has one owner and one active bridge; a
second bridge with the same key replaces the first.

## Sign-in and devices

- Browsers sign in with a passkey, with user verification required. There is no password and no email reset. The iPhone and
  Mac apps use a one-time setup code instead.
- A new passkey needs a live setup code. Five wrong codes from one address lock that address out for 10 minutes. Behind your own proxy this
  works only if the proxy sets `X-Real-IP` to the visitor's address itself and overwrites whatever the visitor sent. If it only adds to
  `X-Forwarded-For`, set `IGNORE_X_REAL_IP=1`. On Render the server reads `CF-Connecting-IP` instead, by itself.
- A device gets data only after a yes at the Mac. Until then data routes answer `403 device_not_pinned`.
- You compare four words before that yes, with one exception: the Mac app's own window, and only while the Mac trusts no device. In first
  setup, and once after each change to another server or address, your click on **Connect this Mac** pairs it. Without an invite, the very
  first time needs no click: the server is the one inside the app. The Mac checks that window's whole key instead of the words, and every
  time but the first in setup the chat says that a new device connected.
- Sessions are 32 random bytes; the relay stores only the hash. The cookie is `__Host-`, `Secure`, `HttpOnly` and
  `SameSite=Strict`. Changes made with the cookie also need a matching `Origin` and a CSRF header.
- A new Mac without the old Mac's key can ask to take over. The owner signs in with a passkey on it, then says yes with a passkey on a paired
  phone or browser, where four words must match. A request lasts ten minutes, and the devices are asked at most three times an hour. The old Mac's key ends at once, and
  every other device is told. The Mac app's window can't answer. The phones and browsers paired at that moment stay paired: the new Mac takes their
  keys from the server, once, in that answer, and shows you the list with **Remove** next to each. A server that is taken over could add one
  there, so look at the list.
- After such a move the old Mac turns its agent, threads and schedules off, ends a schedule that is running, and nothing there starts them again. It does so only on the server's
  exact answer about the key it uses, given to its own signed hello or removal: not on an outage, another refusal, a new server or another
  address. It deletes nothing. So whoever controls the server can stop an agent this way, as they can by refusing it. The new Mac's name and the
  time go only to a Mac that proves it held the old key. A Talos server that runs on the old Mac stays on
  until someone chooses **Remove Talos from this Mac** there.
- A copy of your agent that comes back on a new Mac goes only into Talos's own folders, your agent's, its conversations and the folders
  you packed, replaces nothing, brings no list of devices and none of Talos's own keys, and leaves all schedules paused. Your agent's folder is
  what tells your agent what to do, so use only a copy you made yourself.
- A passkey that two devices share works until both are removed.
- Any signed-in, paired device can remove another. No passkey is asked again for that, or for approving a card.
- `DEVICE_PROOF_REQUIRED` is `0` by default. A device that never proved its key can then still sign in, and you get a push.

## Signed messages and approvals

- Each message, card answer and settings change is signed with a non-extractable P-256 key in the device's browser storage.
  The bridge checks it against the devices it trusts before the agent sees it.
- A card answer is bound to a hash of the card. It counts once, not after the card expires, and for 12 hours at most.
- What the Mac sends to a device is not signed, neither replies nor history. A hostile relay could change or invent it.
  One exception: the link and code for signing in to ChatGPT, Gemini or Grok. A device that knows the key of its Mac shows them only with that
  Mac's signature. A device paired before the key was kept doesn't know it and shows them unchecked, until
  it is paired again.
- A signed message is accepted for up to 8 days, so a hostile relay could deliver a real one late.
- In Chrome and similar browsers, a page your agent shows in a chat can catch a few of the keys you type.
- Messages not sent yet wait in the device's browser storage, not encrypted by Talos.
- **Approve on a notification.** The iPhone app can approve from a notification with a key made in the Secure Enclave. The phone must be
  unlocked, and iOS must always show previews. Some cards can only be answered in the app. A long card
  can be approved there although only part of it is shown.

- **Widgets on the iPhone's Home Screen.** They have a key of their own, one per phone. With it, they can read the lists your agent made and
  tick items in them, and read what your agent is doing, the title of what waits for you, and the times and names of your next schedules.
  Nothing else: no messages, and no answer to a question. A tick is not signed: someone who takes over your server could tick or untick an item, but not change
  its words. A tick starts no work and approves nothing. The key stops working when that phone signs out or is removed, and then the words kept on
  the phone cannot be read any more. On a locked phone the widget shows no words.

## Storage

| Place                 | What                                               | Protection                                                              | Time                                         |
| --------------------- | -------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------- |
| Relay volume          | `relay.sqlite`, files                              | AES-256-GCM per item with `DATA_KEY`; the columns named above are plain | `BUFFER_DAYS`, 7                             |
| Relay volume          | bug reports                                        | the same                                                                | 90 days                                      |
| Relay volume          | lists                                              | AES-256-GCM per item with `DATA_KEY`; of a phone's key only the hash    | until deleted                                |
| Relay volume          | published pages                                    | the page is encrypted, its title is plain                               | until deleted                                |
| Relay volume          | `snapshots/`, copies made before a database change | as in the database                                                      | newest 3 kept, fewer when storage runs short |
| Mac, `history.sqlite` | messages and cards                                 | not encrypted by Talos                                                  | for good, or the time set in Settings        |
| Mac, Keychain         | tokens for connected services                      | macOS login Keychain                                                    | until removed                                |
| Mac, `bridge.key`     | the Mac's key to the relay                         | file mode 0600                                                          | until `talos-app rotate`                     |
| Mac, `bridge.log`     | ids and events, cleaned of keys                    | file mode 0600                                                          | two files of about 5 MB                      |
- The relay also keeps in plain text: settings of connected services such as an Atlassian email or a feed address (which can hold a key), the names of
  share links, and the addresses behind their last use and behind wrong setup codes.
- The Mac keeps a raw record of some threads' sessions for 7 days (`threads/*.trace.jsonl`, file mode 0600).
- `DATA_KEY` is an environment variable of the relay. A server made with a one-click template keeps it in a file beside the data instead
  (`server-keys.json`, mode 0600): there, whoever has the whole disk or a backup of it can read everything. Losing the key makes the stored messages and files unreadable, backups included.
- The log holds no messages, but it does name each send, settings change or other card that "Always allow" let through. Commands and tools allowed that way are not in it.
- Settings, the thread list and device records stay on the relay for as long as it is in use.
- Railway keeps daily backups 6 days, weekly 27 and monthly 89 (its documentation, December 2026). None is on for a new
  service; our setup guide suggests daily ones. The totals above are those numbers plus 7 days.

## Trust mode, "Always allow" and the settings lock

- Trust mode, "Fewer questions" in the app, is off by default. It is switched on at the Mac or in the app by a paired device. When on, the agent is told to act on your own typed request without a card, except for sending as you,
  spending money and permanent deletes. Jobs keep their own rules.
- "Always allow" is per kind of action, whoever gave your agent the idea. Adding one, or a plugin, always takes a card. Each skipped card leaves a line in the
  thread, without a push; several within 10 minutes share one. Rules for commands and tools are different: Claude Code applies them itself, with no line and no log entry.
- A settings change is made without a card if you wrote in that thread in the last two hours and nothing from outside arrived there
  since. Kinds you always allow skip the card without that. Setting up a thread's own session has its own rule: no card if nothing from
  outside arrived since your latest message, however long ago. The settings lock (`settings_lock`) turns all of this off.
- Linking another Talos or removing a device needs no card. Your agent is refused it while the settings lock is on or when outside text arrived since you last wrote. The device you
  last wrote from can't be removed this way.
- A tripwire hashes `devices.json` and the security fields of `config.json` and reports changes made outside Talos. It undoes nothing.

## An agent in Talos

Events the screen tools post carry a token. The Mac app drops them at terminals and prompts, and the page ignores them on answer
buttons. This covers only those tools: a program with its own access to the mouse is outside it.

## The remote shell

The Mac app itself checks the device signature on opening and on every input: at most 2 minutes old, each id once. One shell at a time.
A page from a hostile relay holds the device key too, so this does not protect against a taken-over relay.

## Guards, ask rules and the extra lock (OS sandbox)

All three are opt-in, and none is a boundary against code that already runs as you.

- `talos-app install-guards` adds a hook and deny rules around commands, file changes, reads and searches. Web and connector tools are not covered.
- `talos-app install-ask-rules` makes Claude Code ask for common spellings of pushes, deletes and rollbacks.
- **Bypasses that remain.** They match the text of a command, so they catch common forms only. A determined agent gets past them.
- "Extra lock on protected files" starts sessions in Claude Code's own sandbox, so commands can't write Talos's protected
  files. A start is refused if the folder overlaps the Talos code or has a project hook Talos doesn't know.

## MCP Apps

Off by default (`TALOS_APP_APPS=1` turns them on). An app runs in a sandboxed frame with only the network addresses you approved. Its
tools need a card unless their server labels them read-only. Talos can't check that label. It doesn't check where an app's server points either, and accepts plain `http://`. Code of another site embedded in an app is not checked.

## Services and other installs

- Web hooks are checked for a valid signature, or for some services a shared secret, before their content is stored. `WORK_INTEGRATIONS=off` blocks all work sources.
- Slack bot tokens stay in the Mac's key store and are sent only to Slack.
- **The bug inbox** takes reports from other installs. It is off unless `BUG_INBOX_SECRETS` is set, and each install has its own secret.

## Updates

The app looks for a release about once an hour. It checks the manifest's signature against a built-in key, the file's SHA-256, and
Apple's code signature and team. The relay is updated separately, where it is hosted.
The Mac can do that for you with a Railway token. Use a project token: an account token can change every project you have there.
