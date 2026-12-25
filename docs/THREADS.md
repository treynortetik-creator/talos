# Thread management

Create, rename, reorder, recolor, re-icon, archive, restore and delete (archived ones only) threads from the app, and pick the default thread. Every
edit is one owner-signed `config.patch` (docs/PROTOCOL.md, docs/SECURITY.md): the bridge verifies the device signature,
checks the allowlist (`threads`, `default_thread`), validates the merged config and writes `config.json` atomically. The
relay can't forge or alter an edit. There are no extra approval steps.

## Where

| Surface           | How                                                                                                                                                                                                                                                |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop sidebar   | One row of three buttons: the magnifier (search all threads, in place), **+** (a new thread) and the pencil ("Manage threads": edit mode with drag handles, a gear per thread, Archived with Restore; **Done** leaves it).                         |
| Phone Threads tab | **+** and **Edit** in the header. Edit mode has the same list plus Move up / Move down arrows.                                                                                                                                                     |
| Phone menu        | The same row of three buttons; each thread in the list has its own **···**.                                                                                                                                                                        |
| Inside a thread   | **···** in the header opens that thread's settings sheet (it also has "Search this thread"). The magnifier in the phone's header opens the list of results, and tapping one shows it with the find bar. ⌘F opens the find bar on the conversation. |
| Settings > Agent  | A short note and a **Manage threads** link that opens the same editor (`/threads?manage=1`).                                                                                                                                                       |

The settings sheet holds: name, color, icon (searchable), "What goes here" (the topic), notifications, Default thread,
Archive / Restore. Notifications apply at once; everything else applies on Save. The default thread can't be archived
until another thread is the default (the bridge refuses it too, for any client and for the agent's `archive_thread`),
and the last active thread can't be archived. Archiving a thread with pending cards says so; the cards stay in Needs
you.

The phone list and the sidebar show the same order. Agent-made threads carry a small "by Talos" tag.

**Quiet threads.** A thread nobody has used for a week sleeps in a folded group, a moon and a number, at the end of the sidebar, the
phone menu and the Threads tab (`quietThreads.ts`, `QuietGroup.tsx`). The relay says in `ready` when each thread was last used (`thread_use`),
so every device folds away the same ones; nothing is saved to the config, and a new message brings the thread back. Never quiet: the default thread,
and a thread with an unread reply, a waiting card or session, work under way, or a message that did not go
through, however old and whatever was said after it. A parent and its sub-threads go together. **Let it sleep** in a thread's menu puts it there by
hand, with its side chats, on every device (`thread.sleep`, `sleep.tsx`); **Wake it up** or a new message or card brings it back.
With an older relay each app works it out from what it holds: a thread this device never
loaded then stays in the list, because the app cannot tell when it was last used. After a long time away the relay's
`catchup.reset` takes a device's old rows; the app keeps when each thread was last used (`lastUsed.ts`), so quiet threads
stay quiet. What the device missed for good is older than the oldest frame the relay still has, so until that frame is a week
old no thread is quiet on this device (minutes to hours with the default `BUFFER_DAYS` and daily use, longer with a shorter
buffer). Search, the palette and Manage threads still show every thread; the number shortcuts count quiet ones last.

## A new thread

**+** opens `/new`: an empty thread called "New thread" with the cursor in the message box, and no form. Nothing is saved until the
first message goes, so one left empty is simply not there. Words typed and not sent wait in its box for the next **+**.

- Send makes the thread with one `config.patch` and then sends the message into it. If the Mac does not take the thread, the
  words go back in the box and nothing was sent.
- Until the message is stored to go out into its thread, its words and files stay in the stored draft of the box (`keepFirst` in
  `composerStore.ts`), so a reload or a switch to another Mac loses nothing. Then they leave the draft.
- While the Mac is offline or this device is not connected, Send does nothing: no request, the words stay in the box, and the page
  says why.
- If the Mac goes away after Send, before it answered, the words go back in the box after 20 seconds. The next Send uses that
  thread if it was made after all, or asks for the same one (same id and `created_at`), so one message never makes two. The bridge
  refuses a request for such a thread that is over 2 minutes old, so an empty thread does not turn up later.
- The app names it by the message's first words (`shortThreadName`, at most 40 characters, a number added when the name is
  taken) and marks it `auto_name: true` in the patch. The usual kinds of keys and passwords are left out first
  (`withoutKeys`), here and before the call below; with nothing left the name is "New thread" and no call is made. The mark is not stored in the config.
- For a marked thread the bridge makes one small Claude call with that first message only (`thread-namer.ts`, run like the plain
  explanation of a permission card: no tools, files or connectors) and saves the better name. If the call fails or takes over
  20 seconds, the first words stay. The agent sees the new name in `list_threads`. A rename in the meantime wins, and later messages never change the name.
- The thread's id says nothing of the message (`new_thread`, `new_thread_2`, ...).

Heartbeat's setup still makes its thread in the sheet, because it has no first message. Side chats, imports and the agent's own
threads get their names as before.

## Saving

A save counts only when the Mac applied it. The relay acks a `config.patch` when it stores it; the bridge then answers
with `config.sync{applied: <patch id>}` (saved) or `error{ref: <patch id>}` (refused: `config_conflict`, `bad_frame`).
The app waits for that answer (20 s, then "Your Mac hasn't confirmed this change yet. It applies when your Mac picks it up."). A refusal shows in the sheet or the
list, which snaps back; on `config_conflict` the bridge also re-sends the current config so the app is up to date.
Reorders made while a save is in flight are coalesced into one more save.

**Per-thread patch semantics.** The `threads` array sets order and membership, but inside a thread that already exists
a key the client left out keeps its current value (`resolveThreadsPatch`, packages/protocol/src/patches.ts). So an
older app or tab that doesn't know `color` or `topic` can rename, archive or reorder without wiping them. A key sent
as `null` is cleared; the app sends `null` for a cleared icon, color or topic to a `threads/2` Mac.

## Linked threads

In a thread's Settings, use **Pass tasks to** to choose a destination. The link goes one way. Choose **No linked
thread** to remove it. A task shows as a link in both threads, and the agent answers in the thread that received it.
Existing task links stay in the history when the owner changes the destination.

Agents find the destination in the sending thread's handoff_to from list_threads. Call handoff with type TASK,
thread_id set to the sending thread and to_thread_id set to the destination. The receiving agent uses reply in the
thread named in the notification. An agent's task carries no owner approval.

## Reordering

Drag a row by its handle (mouse, finger or pen: pointer events, no long-press needed because the handle is dedicated).
Keyboard: focus the handle, Space to pick up, Arrow Up / Down to move, Space to drop, Escape to cancel; each step is
announced. Move up / Move down keep focus on the arrow. The order saves on drop as `Thread.order` (renumbered 0..n);
the inbox and archived threads keep their slots. The list snaps back if the save fails.

## Schema (packages/protocol/src/models.ts)

All new fields are optional, so configs written before this change still load unchanged.

| Field   | Type            | Notes                                                                                                                                                                                                                                                                   |
| ------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `icon`  | string, max 16  | A key from `THREAD_ICONS` (apps/web/src/ui/threadIcons.ts: 60 lucide-react glyphs) or `art-<name>` for the six black-figure icons. Anything else (an emoji in an old config, or nothing) shows the art for the thread id. Keys are saved in configs: add, never rename. |
| `color` | `^[a-z]{1,16}$` | A palette key: `red orange yellow lime mint cyan blue violet magenta pink` (`THREAD_COLORS`). The schema takes any short key so a newer app can add colors; an unknown key renders as Default.                                                                          |
| `topic` | string, max 200 | "What goes here". Shown under the thread header and returned by `list_threads`.                                                                                                                                                                                         |
| `order` | int, default 0  | Now defaults, so a hand-written config without it loads (ties keep file order).                                                                                                                                                                                         |

Colors are bright fills behind black ink with a black keyline, so one swatch works on the cream list, the black sidebar
and the dark theme. Every fill gives the ink at least 6:1 (icons need 3:1); `apps/web/test/threads/manage.test.ts`
computes it.

The thread **id never changes**. A rename only changes `name`; history, unread counts, cards and agent routing all key
on the id.

## Mac compatibility

The bridge lists `threads/2` in `hello.client.features`. Without it (a Mac on an older version) the sheet hides the
icon, color and topic pickers and says "Update Talos on your Mac": an older bridge's schema would silently drop those
fields. Create, rename, reorder, archive, notifications and default work with any bridge.

A device-only "what goes here" note from before topics existed is offered as the topic and moved into config on the
next Save.

## The agent

- `list_threads` returns each thread's `topic`; the instructions say to route by name or topic.
- `create_thread` takes an optional `topic`. It and `archive_thread` are wrappers over `config_propose` (`threads.<id>` and `threads.<id>.archived`, docs/bridge.md): the owner approves a card first, and the agent can also rename, retopic, re-icon, change the alert level or switch the own session of a thread the same way (old and new on the card, a way back in the result).
- **Setting up thread agents** (owner ruling 2026-11-19). `create_thread` also takes `parent_id`, `session` (its own session), `folder`, `color`, `model`, `effort`, `mcp`, `idle_park_min` and `instructions`: one atomic `threads.<new_id>` proposal creates and configures it. `set_thread_instructions {id, text}` writes a thread's AGENTS.md later.
  - **Who may set what.** Main: any thread, with the owner's own folder rules (no containment check against the parent, the refused roots apply to the real paths). A thread's own session (reaching the same service over the hub, as the thread the connection proved): the low fields of its own thread; threads with `parent_id` = itself (a sub-thread can't make threads); any field of its own sub-threads except their parent; the instructions of its own sub-threads only (its own are the owner's); it archives its own sub-thread with `config_propose` (`threads.<id>.archived`), `archive_thread` stays Main's.
  - **Folders.** The folder must already exist and be a directory (nothing is created for the agent). It is judged on disk at propose and again at apply: not the owner's home itself, `~/.claude`, the Talos data folder or the agent folder, also when a link leads there; for a thread session's sub-thread, the real path must lie inside the parent's real path, by whole path segments (`/a/site2` is not inside `/a/site`). Moving a parent's folder is refused while a sub-thread has its own folder outside the new one ("<child> has its own folder outside the new one; the owner must move <child> first.").
  - **The gate.** The fields that set a session up (its own session, folder, model, MCP list, and a create that carries any of them) are a card while "Lock Talos settings" is on. With it off they are made straight away when nothing outside reached the agent since the owner last spoke (the one strict check every agent session meets: outside text in any thread, a lead that spoke, the peer taint, `agent-quiet.ts`); otherwise a card. The two-hour "he asked in this thread" window does not apply to them; the low fields (name, topic, icon, colour, alerts, idle time, effort) keep it.
  - **Instructions.** Written only into the target thread's own folder (a thread with its own session and a folder that is not the shared agent folder), through the owner's no-follow, rename-over AGENTS.md save; at most 32 KB (the owner's own editor takes up to 64 KB); the text it replaces is kept as `agents-md.prev`. With the lock on, or after outside text, the write is refused (there is no card for a file write; the owner edits it in the thread's settings). On `create_thread` they are written only when the create was made at once; after a card, call `set_thread_instructions` once the thread exists.
  - **What the owner reads.** After a change made at once: "Changed <field>: old → new. To undo: …", plus "<thread> now has its own session (uses your Claude plan)." and "<thread> now works in <folder>." (fixed sentences and validated values only). The card shows the same words.
- After a `config.patch` that adds, renames, archives or restores a thread, changes a topic, or moves the default, the
  agent gets one `system` channel notice listing the changes (names and topics JSON-quoted) and "call list_threads".
  Reorders, colors, icons and notification changes don't notify it.

## Sub-threads

A thread may sit under one other thread (`Thread.parent_id`), one level deep. The rules are in
`packages/protocol/src/sub-threads.ts`; the bridge applies them to every config write (the app's `config.patch`, the agent's
cards and the bridge's own tools).

- **Supervisor support first.** No thread gets a parent, and no sub-thread is changed, until the supervisor (the Mac app,
  or the Linux supervisor since P3d5) reports `supervisor.subthreads_supported` in `workers.json` with a fresh heartbeat;
  only then does the bridge list `subthreads/1` in `hello.client.features`. Both start a sub-thread's session by the same
  rules (the Mac's `SubThreads.swift`; Linux's `worker-subthreads.ts` is its port). Taking a thread out from under its parent, archiving a sub-thread, and narrowing a parent's
  MCP list are always allowed.
- **Inheritance.** A sub-thread uses its parent's folder, model, effort and MCP list unless it sets its own
  (`effectiveSessionOpts`). Its own MCP list is cut to the parent's. Mac-only options (`ops_read`, the park timer) are never
  inherited. A sub-thread whose parent is missing or archived inherits nothing and, without a list of its own, gets no MCP
  servers.
- **Folders.** A sub-thread's folder is strictly inside its parent's; the Mac
  app re-checks the resolved paths before every start. One with its own session may also have no folder, or the parent's own
  (below, `subthreads_shared_folder`); without that capability it needs a folder of its own inside. One exception, only when the supervisor says
  `supervisor.subthreads_own_folder` in workers.json (both supervisors do):
  a sub-thread with its own session may keep an existing folder outside its parent's, written as an absolute path with no
  `.` or `..`. It is used as it is and never made, so a missing one is refused. The parent's own folder (equal) is the shared case below, and a path under the parent that a link leads out of is
  still refused. Saving it shows one line, `thread "<id>" keeps its own
  folder, so it does not get "<parent>"'s instructions; the parent's privacy rules still apply` (`subThreadWarnings`), also under Under in the thread's settings.
  The parent's privacy rules still apply to it: the Mac adds the deny rules from the parent's folder chain (parent first) to the
  child's own, and the bridge's attach check reads the `.talos-lead` markers at or above both folders, so any refusal refuses.
  A sub-thread without its own session still runs in its parent's lane and keeps the inside rule.
- **A folder of its own under a parent with none** (2026-11-19). A parent with no folder runs in the agent folder, so a
  sub-thread with its own session and a folder of its own is judged against the agent folder, as against any parent's: an
  existing one outside is kept as its own folder (never made, so a missing one is refused) and the agent folder's deny and ask
  rules are carried in. A folder inside the agent folder cannot be saved from the app (the bridge refuses the agent folder for
  every thread session when it knows it, `TALOS_AGENT_DIR`, as every install does); one written by hand is made there, as for a parent whose folder is the agent folder. The attach check
  reads `.talos-lead` markers only from a parent's own folder setting, so here none come from the parent (which runs in the
  agent folder and reads none itself). Only when the supervisor says `supervisor.subthreads_folderless_parent`
  (both do; the Mac's `DedicatedSettings.judgedAgainstAgentFolder`, the bridge's `dedicatedThreads`); without it the bridge
  refuses in plain words: `thread "<id>" can't have a folder of its own while "<parent>" has none until the Talos app on your
  Mac is updated; update it, or give "<parent>" a folder first`.
- **Sharing the parent's folder.** Only when the supervisor says `supervisor.subthreads_shared_folder` in workers.json (the Mac app
  and the Linux supervisor both do; without it the old refusal holds, "a sub-thread's folder must be inside its parent's
  folder"), a sub-thread with its own session may have no folder, or the same folder as its parent (compared as written, with
  trailing slashes ignored; a path with `.` or `..` or a link to it is not "the same"). It then runs in its parent's
  effective folder (the agent folder when the parent has none), follows it when it moves, and nothing is made or fenced for
  it. Both sessions can edit the same files, so saving it shows one
  line, `thread "<id>" and its parent "<parent>" work in the same folder; they can edit the same files`
  (`subThreadWarnings`, also under Under in the thread's settings): a warning, not a refusal. The folder claim
  (`folder_claimed`) is lifted for one family only: a parent and its own sub-threads that share its folder, and two such
  siblings. Siblings that name the same subfolder, threads of different parents and any unrelated pair are still refused.
  A parent whose folder setting cannot be read refuses its sub-threads too (never a fall back to the agent folder). A supervisor without
  the capability that refuses such a thread gets one plain line from the bridge in that thread, once per run: "this thread can't
  start: the Talos app on this computer is older than its settings; update it" (`old-supervisor-notice.ts`).
  The child uses its parent's AGENTS.md, so its own Instructions editor is off (`agentsMdFolderFor`), and a lead's
  `.talos-lead` markers in that folder bind it (`attach` reads the effective folder, not only the thread's own setting).
- **Instructions.** A sub-thread's session reads its parent's AGENTS.md as well as its own. Claude Code loads AGENTS.md
  where it loads CLAUDE.md, from the session's folder and every folder above it, and thread sessions run with
  `instructionFiles: claude-md-and-agents-md` (`withInstructionFiles`, `InstructionFiles.swift`). Verified on 2026-11-11
  with Claude Code 2.1.3xx: a session in `parent/child` got both folders' AGENTS.md, with and without a CLAUDE.md in the
  child; in the default mode, with a CLAUDE.md there, it got neither. So no launch step adds the parent's file. A sub-thread with its own folder outside its parent's is read from its own folder and the folders above it, which
  do not include its parent's folder, so it does not get the parent's instructions (`instructionFolders`, `WorkerInstructions.folders`). Each
  thread's AGENTS.md is edited in its settings, under Instructions.
- **The Mac decides the folder.** If a sub-thread's own folder can't be read (a hand edit, a newer value), the Mac app
  refuses to start it rather than use the parent's folder. The bridge and the app read such a folder as unset, so
  `effectiveSessionOpts` may show the parent's folder; the Mac's decision is the one that counts.
- **Who answers.** An owner message (or file) in a sub-thread goes to the sub-thread's own lead when it has one,
  else to its parent's lead when the parent has one, else to the main session (`leadThreadFor`). A parent lead that is not
  reachable parks the message and offers "Have Main take it" in the sub-thread. A sub-thread's scheduled jobs run in its own
  session only; without one, main runs them. A message waiting for the parent's lead moves to the sub-thread's own lead if it
  gets one; if the sub-thread loses its parent or is archived it is parked for the owner's choice.
- **Where a lead may post and read.** A parent's lead may answer in the sub-threads it answers (`reply`, `attach`, `card`,
  `set_status`; `leadPostThreads`) and read every sub-thread under it (`read_thread`; `leadReadThreads`). Its other
  thread-locked tools (settings and schedule proposals, hand-offs) stay on its own thread. A sub-thread with its own lead is
  that lead's alone, and that lead posts and reads only there. The hub applies the same list to every frame a lead sends.
  A reply the hub refuses (the sub-thread got a lead of its own between the tool's check and the send) is taken out of the
  Mac's history again, so `read_thread` and "stopped before it answered" never count it; one the outbox kept stays.
- **A thread the owner links.** `@` and a thread's exact name in the owner's message is a link to it (`threadMentions`, read from
  the signed text by the app and the Mac alike; code and quoted terminal output never count). The bridge adds a note with the thread's
  id and `linked_threads` to the message's meta. The session that takes that message may then read that thread (`read_thread` only)
  while the message's route is kept (7 days). Main's front doors (the default thread, the inbox, system threads) stay closed to a
  lead, so the app does not offer them there. Main reads every thread already. Words the owner did not write make no link: a thread named
  in one of the agent's `choices` that the answer holds (a tap sends the agent's text as the owner's; the app still draws the name as a
  link, which only opens the thread), an answer to a message the Mac does not hold, and an event's title or a job's name that "Ask"
  puts in the box (`withoutMentions`), and a file's name that "Mention in chat" does (`mentionText`). What such a read returns, unless it is all the owner's own words, counts as outside text for the
  reading session (`noteLinkedRead`), as a hand-off does: until the owner writes there again, a change it asks for that needs a quiet
  agent goes on a card.
- **In the app.** Every thread list draws a sub-thread right under its parent (the keyboard's thread numbers follow that
  order). The sidebar and the phone menu draw it as an accordion: the chevron on a parent opens and closes its sub-threads,
  the choice is remembered on that device (`talos-subthreads-open` in localStorage), a parent stays open while one of its
  sub-threads is on screen, and a closed parent's count includes its sub-threads' unread replies. A list with no sub-threads
  looks as it did before. A sub-thread whose parent is not on the list (archived, or a hand edit) is drawn at the top level.
- **Archiving.** The agent can't post into an archived thread: `reply`, `attach` and `app_show` refuse it and name the
  default thread to post to instead (an archived thread is in no list and no badge, so a row there would never be
  seen); `read_thread` still works. A parent can't be archived while a live sub-thread depends on it: archive them together. The agent's
  `archive_thread` proposes the parent and its sub-threads on one card, however many there are: a parent archived with its
  sub-threads counts as one of the 6 changes a proposal may hold. A sub-thread the owner made can only be archived by the owner.

### Known gaps

- A sub-thread's own folder or parent that the app can't read (a hand edit) reads as unset, so the app may show the parent's
  folder or the thread at the top level. The Mac app's reading is the one that counts.

## Past chats brought in during setup

The Mac app's setup screen has an optional row, Past chats, once Claude is ready. Its list and its copy are two owner-only commands
(`apps/bridge/src/past-chats`), run on the Mac by the app; there is no frame, route or web screen for either.

- `talos-app chats list --json` gives the folder, time and title of up to 20 chats from the last 30 days. To get the title it opens each
  of those chats and reads at most 256 KB from its start and 64 KB from its end (looking at 40 files at most). The title is the name you
  gave the chat, else the one Claude Code made, else its summary, else the first message typed: one cleaned line of at most 80
  characters. A chat with none, or one that can't be read, is listed without. The title goes only to this command's output on your Mac;
  it is not logged or sent.
- `talos-app chats add <id>...` opens only the named chats and copies what was typed and answered into history: how the chat began and the
  latest messages, 200 at most and small enough for one history page. It sends nothing. The thread list, which the relay does get, shows
  only "Claude chat, <date and time>". A copied message leaves the Mac as any other does: when one of the owner's devices opens the thread.
- Both refuse without a terminal and inside a Claude session; `add` also refuses while Talos settings are locked.
- A session Talos started is not offered, though Claude Code saves a thread's session beside your own chats of that folder. `list` leaves out
  Main's folder, the Talos home and every session id Talos has on record (`own-sessions.ts`); if a record can't be read it offers nothing.
  An old session that is in no record any more is left out if Talos's own messages or tools show in what `list` reads; otherwise it can
  still be listed, and `add`, which reads the whole chat, leaves it out.
- One `add` runs at a time (`past-chats.lock` in the Talos home). A copy that was stopped halfway is cleared when the chat is added again.
- History cleanup counts a copied row from the day it was copied (`copied_at`), not from the old time it shows.
- Every copied row carries `imported`. It is never the owner speaking: `ownerRowsSince` and `previousOwnerAt` skip it, and `read_thread`
  gives it to the agent as outside text. A reply to one tells the agent it is copied (`reply_author` is
  `copied_chat`), not whose message it was. A new message in the thread goes to the agent as in any thread; the old session is not resumed.

## Limit and Delete

At most 40 threads may exist (the inbox counts) and, for now, archived threads count too: an archived thread is deleted to make room
(#1825 lifts that once web bundles from before #1816 are gone; they read at most 40 threads, so the Mac does not write more yet,
though the schema already reads up to 500). `BRIDGE_TOTAL_CAP_ENFORCED` is the one switch. When the limit is hit the empty new
thread says so ("You have 40 threads, including archived ones. Delete an archived thread to make room.") and Send keeps the words in
the box; the + button's tooltip and the sheet say it too.

A `config.json` edited or restored past the limit while Talos runs is not taken, and it is not written over either: every settings save
is refused, saying so, until the file is back within the limit. A config that was already over it when Talos started still works, saves,
and takes an outside edit that adds no thread.

An ARCHIVED thread can be deleted from its settings, after a confirm card that names it. Delete is the owner-signed `config.patch`
with the thread left out (the same path as archive). The Mac refuses, in words, a patch that leaves out the inbox, Main (`general`),
the default thread, a thread that is not archived, one another thread is still under, or one with a card still waiting for the owner. When it applies one, it removes the thread's
messages, cards and app views from history and its `workers/<id>` folder under the Talos home (a link in it is removed, not followed),
and its inbox copies and Always allow rules go with it as for any thread removed from the config. It also removes what the bridge keeps by that id: wake-me timers, held routes, offers and raisers, restart records and a few
per-thread notes; a scheduled job that posted there is paused with a notice on its next refresh (its result thread counts as gone only when its id is in `deleted_threads`; one that is merely missing from the
config pauses nothing). The id goes into `deleted_threads` in config.json, which only the Mac writes, and no thread is made
under it again (the app, the agent's `create_thread` and the config check all refuse it), so nothing left behind is inherited. The
per-thread folder is `<talos home>/workers/<id>`, the bridge's own state, never the thread's working folder. The peer
ledger keeps its own retention. It never touches the thread's working
folder, the owner's files, or Claude Code's own session store. An archived thread has no running session (archiving turns its own
session off), so nothing live is left behind. The app offers Delete only when the config the Mac sends carries `deleted_threads` (an empty list
when none): only a Mac that guards, cleans up and keeps the ids sends it, and an older Mac or relay leaves it out. The hello has no free
slot for a feature name, so this is the capability signal.

When such a config arrives, the relay and the app take the deleted threads out of the unread counts (their mark-unread flags too), and
nothing that comes later under a deleted id counts: no screen could clear it, so it would stay in the app icon's number. A thread that is
merely missing from the config keeps its unread.

The app also drops a deleted thread's messages from its own copy, in memory and in the saved cache, so search on the device cannot find
them while the Mac is away (`withoutDeletedMessages`, on every state change). A device that was off does it on its next connect.
