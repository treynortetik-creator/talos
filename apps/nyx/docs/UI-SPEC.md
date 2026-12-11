# Nyx web app: build spec (2026-11-22)

The approved designs define the screen states below. See `docs/shots/` for examples rendered with the synthetic web fixtures.
Text in quotes is the exact wording. `[square brackets]` are filled from data. Board names are in (parentheses); add `Phone` for the 390 board, except Main, whose phone board is MinePhone.

## 1. Owner's decisions
1. One look, as drawn. Light only.
2. My team and Company each have a list page.
3. A page owner or a curator can approve their own change. It is always logged and the page owner is told.
4. The six set-up questions happen in Claude. The app connects, shows progress, reads the answers back and saves.
5. A phone keeps the last home page to read offline. Nothing else is kept. A computer keeps nothing.
6. My own pages can be edited in the app; every version can be brought back.

## 2. Routes
| Route | Screen | Boards |
|---|---|---|
| `/` | Mine | Main, MineNew, MineLate, MineOffline |
| `/team` | My team list | TeamList, TeamListFound, TeamListNone, TeamListEmpty |
| `/company` | Company list | CompanyList, CompanyListEmpty |
| `/page/:id` | A page | PageMine, PageMineSaved, PageTeam |
| `/page/:id/edit` | Editor, my pages only | PageEdit, PageEditDiscard, PageEditConflict |
| `/team/new`, `/company/new` | New shared page | PageNew, PageNewMissing |
| `/page/:id/history` | History | PageHistory, PageHistoryConfirm, PageHistoryDone, TeamHistory |
| `/page/:id/suggest` | Suggest a change | Suggest, SuggestMember |
| `/suggestion/:id` | After sending | SuggestSent, SuggestApproved |
| `/reviews` | Queue | Reviews |
| `/reviews/:id` | One review | ReviewOpen, ReviewAsk, ReviewReject, ReviewOwn, ReviewOwnDone, ReviewDecided, ReviewBeaten |
| `/search?q=&place=` | Search | Search, SearchNone |
| `/setup/connect` | Step 1 | SetupConnect, SetupFailed, SetupConnected |
| `/setup/questions` | Step 2 | SetupQuestions, SetupProgress, SetupPaused |
| `/setup/check` | Step 3 | SetupReadback, SetupFix, SetupMissing |
| `/setup/done` | First pages | SetupPages |
| `/settings` | Settings | Settings |
| any, offline | Offline page | OfflinePage |

Set-up pages have no side list or tabs. Everything else uses the shell (Shell).

## 3. Design values
**Colors**
| Name | Value | Use |
|---|---|---|
| Background / surface / sunk | #F5F7F9 / #FFFFFF / #EBEFF3 | page / panels / side list, toolbar, quotes |
| Line / edge | #D8DFE5 / #76848F | hairlines / field and button borders |
| Text / quiet text | #1A2632 / #4D5B67 | body / dates, helpers |
| Night ink / night soft | #1B2A3F / #C9D6E3 | brief header, moons / small text on night |
| Lake (the one accent) / deep / tint | #1F5B7D / #164560 / #E1EDF3 | main button, links / hover / chosen, new, approved |
| Amber / tint / border | #6B4100 / #FBF0DA / #D9B878 | needs a look |
| Brick / tint / border | #8A2A1C / #FAE9E5 / #D9A79D | failed, removed, destructive |
| Off-button text / loading bar / old-version panel / blue note border | #5A6772 / #DDE4EA / #FBFCFD / #A9C6D6 | |

Amber and brick never appear without words. No gradients, no shadows, no motion.

**Type.** Reading face: Literata 400/600, fallback Georgia. App face: Atkinson Hyperlegible Next 400/700, fallback Verdana. Serve both from our own host.
| Name | Face | Computer | Phone (under 700) |
|---|---|---|---|
| Page title | Reading 600 | 32/40 | 26/34 |
| One line | Reading 400, max 34em | 20/32 | 18/29 |
| Page text | Reading 400, max 36em | 18/30 | 17/28 |
| Heading inside a page | Reading 600 | 22/30 | 22/30 |
| Brief and before/after text | Reading 400 | 17/28 | 17/28 |
| Section heading | App 700 | 20/28 | 20/28 |
| Small heading, button, label | App 700 | 16/24 (button 16/22) | same |
| App text | App 400 | 16/24 | same |
| Dates, owners, helpers | App 400 | 14/20 | same |
| Phone tab label | App 400, chosen 700 | none | 13/16 |

**Space.** 4, 8, 12, 16, 24, 32, 48. Corners 8 (state labels 4). Panel padding 24, phone 16. Page margin 40 top, 48 sides; phone 24 and 16. Content max 960; forms and Search 720; set-up 760. Side list 232. Side column on a page 296. History list 280.
**Sizes.** Buttons and list links at least 44 tall; fields 48; Search field 56; tabs 52. On a phone, main actions are full width.
**Other.** One breakpoint: 700. Focus ring 3 wide, lake, 2 away. Text contrast at least 4.5:1. Dates "Dec 8, 2026"; times "6:41 AM"; keep a date or time on one line.

## 4. Components
| Component | Notes |
|---|---|
| Side list | Nyx and moon; Mine, My team, Company; line; Search, Reviews [count], Settings; person, company, team. No count when 0 |
| Phone top bar, phone tabs | Settings icon (needs a spoken label); Mine, My team, Company, Search, Reviews [count] |
| Place mark | Thin moon = Mine, half = My team, full = Company. Always with its name |
| Brief card | Night header (title, date and time), sources, sections, action. Gray header when it hasn't arrived |
| Source row | Tick or cross, words, reconnect link |
| Panel, note (blue, amber, brick), state label | A note has a bold first line and at most one filled button |
| Buttons: main, plain, danger, danger filled, text link, back link | One filled button per view |
| Facts row | Owner, Source, Checked, Review by. 4 across, 2 on a phone |
| Page list row | Title, one line, owner, checked, review. Table on a computer, stacked on a phone |
| Filter buttons | Say which one is pressed to screen readers |
| Field | Label above, helper below, brick border and bold helper when wrong |
| Editor | Toolbar: "Heading", "Bold", "List", "Quote", "Link"; typing area in the reading face |
| Before and after | Two panels, stacked on a phone. Removed = struck out on brick tint. Added = underlined on blue tint |
| Version list, steps line, numbered steps, copy line | As drawn |
| Open item | Checkbox, text, due date and source |

## 5. States and exact words
**Everywhere.** Loading: "Getting your pages" with still gray bars; after 5 seconds "Still getting your pages". Save failed: "That didn't save" / "Nyx couldn't be reached. Your words are still in the box below, and nothing was lost." / [Try saving again].

**Mine.** Under the title: "Only you and your Claude can see what's here." Sections: "Today's brief", "Open items", "Reviews waiting on you", "Your suggestions", "Recent pages".
- Brief arrived: "[Weekday, Month day], arrived [time]". Sources: "Mail, read up to [time]", "Calendar, today and tomorrow", "Chat messages, read up to [time]", "Meetings failed: signed out." with "Reconnect meetings". Parts: "Needs you", "Today", "Changed since yesterday", "Due in the next 48 hours". [Make today's brief now] "Opens Claude with the request filled in. This version stays in your history."
- Not arrived: "Today's brief hasn't arrived" / "[date], due [time], it's now [time]" / "Your morning run started at [time] and ended at [time] without saving anything to Nyx. You didn't do anything wrong, and nothing was lost. Making it now takes about three minutes." / [Make today's brief now] [Read [weekday]'s brief] / "The button opens Claude with the request filled in. If this happens two days running, check your morning run in Settings." Never show an old brief under today's date.
- Suggestion states: "Approved" "By [person] on [date]. It's live." · "Question for you" "[question]" · "Rejected" "[reason]".
- New person: "Welcome, [first name]" / "Set up takes about 12 minutes" / "Nothing is saved here yet. Connect your Claude and answer its six questions there. You check the answers here, and Nyx writes your first three pages and your first brief." / [Set up Nyx]. Then "What will live here" and "You can already read" ([team], [n] pages; [company], [n] pages).
- Offline, phone: "You're offline" / "This is your last home page, kept on this phone at [time]. You can read it, but nothing here can be changed or opened until you're back online." / [Try again]. Links look like text, checkboxes off, action buttons hidden.
- Offline, computer: "You're offline" / "Your pages come back when you're online again. Nothing you saved is lost." / [Try again].
- Offline, any other page: "You're offline" / "This page isn't kept on your device. On a phone, Nyx keeps only your last home page, to read." / [Try again]; phone only: [Read my last home page].

**My team and Company.** "[Team], [n] pages. Everyone on the team can read them. Owners and curators decide on changes." / "[Company], [n] pages. Everyone here can read them. Page owners decide on changes." Field "Search in My team" or "Search in Company", hint "Type a word or two". Filters "All, [n]", "Review due, [n]", "Yours, [n]". Columns "Page", "Owner", "Checked", "Review". Review label: "By [date]"; from 7 days before, amber "Due in [n] days"; after, amber "[n] days late". Long sections: [See all [n]]. Button: curator [Add a page]; everyone else, and Company, [Suggest a new page].
- Searching: "[n] pages with "[words]" in My team". None: "Nothing in My team about "[words]"" / "Try another word, or look in every place." / [Look in all places] [Clear the search].
- Empty: "No pages in My team yet" / "Team pages hold what your team needs to know. Each one has an owner, a source and a date, so people can trust it." · "No Company pages yet" / "Company pages hold the facts everyone should be able to rely on. Each one has an owner, a source and a date." / [Add the first page] or [Suggest the first page], [Back to Mine].

**A page.** Mine: "Mine, only you can see this" [Edit this page] [Suggest it for My team] [Delete this page]. Shared: "My team, [team]" [Suggest a change] "[owner] owns this page. He or a curator decides." (use the owner's own pronoun, or "The owner or a curator decides."). Review by: "[date]" with "In date" or "[n] days late". "Related pages", "History" [See older versions].
- Just saved: "Saved at [time]" / "Your Claude reads this version from now on. The old one is in History."
- Disagrees: "This page disagrees with another page" / "Both stay as they are until an owner or curator decides which is right. Until then, check with [owner] or [other owner] before you promise a customer a date." (the last clause comes from the page; default "before you rely on it") / two panels, each "Source dated [date], checked [date]", "Owner: [person]" / [Open [other page]].

**Editor.** "Edit this page" / "Mine, only you can see this. Your Claude reads the new version as soon as you save." Fields "Title", "One line" ("What the page is for, in one sentence."), "The page", "Source" ("Where this comes from."), "Source date" ("When the source was written."), "Review by" ("We'll ask you to check it then."). [Save] [Discard changes] "Not saved yet. Your draft is kept on this device as you type."
- Discard: "Discard your changes?" / "The [what changed] since [time] will be gone. The saved page stays as it is." / [Keep editing] [Discard changes].
- Conflict: "Someone else changed this page" / "[Who] saved a new version at [time], while you were editing. Nothing you wrote is lost. Pick what to keep." / "Saved at [time] by [who]", "What you wrote" / [Put both in the page] [Keep what I wrote] [Keep the saved one] / "Whatever you pick, the other version stays in History." "Put both" opens the editor with both passages; it doesn't save by itself.
- New shared page: "New page for My team" / "Everyone in [team] will be able to read it." / "Who it belongs to": "You'll own this page. You're the curator for [team], so you can publish it yourself. The history will say you wrote it and approved it." / [Publish to My team] [Ask another curator first] [Throw it away].
- Missing: "Two things are missing" / "A team page needs a source and its date before it can be sent." / "Add where this comes from." / "Add the date of the source." Publishing is refused until fixed. One missing: "One thing is missing".

**History.** "Every version of this page, newest first. Nothing here is ever deleted unless the page is." Row: what changed, when, who. Shared pages: "Suggested by [person], approved by [person]" or "Suggested and approved by you". "The page now" marks the current one. "[date] next to the page now" / "Crossed out is only in the old version. Underlined is only in the page now." / [Bring this version back].
- Confirm: "Bring back the [date] version?" / "It becomes the page. Today's version stays in this list." / [Yes, bring it back] [Leave it as it is].
- Done: "The version from [date] is back" / "It's the page now. The one it replaced is still in this list, so you can undo this the same way." / [Open the page]. New row: "You brought back the [date] version".
- Shared, owner or curator: "You're the curator, so you can bring this back yourself. The history will say you did." Everyone else: [Suggest bringing this back], which opens Suggest filled in.

**Suggest a change.** "The page stays as it is until its owner or a curator approves the change." Panels "The page now" ("Version of [date]") and "With your change" [Keep editing the words]. "Why change it?" "Where does this come from?" ("A page, a message, a meeting or a file, with its date. Whoever decides sees this with your change."). "What happens next":
- Owner or curator: "You're the curator for [team], so you can decide this yourself." 1 "Approve it now. It's live right away. The history says you suggested it and you approved it, and [owner], who owns the page, is told." 2 "Or send it to [owner]. [Pronoun] can approve it, ask you a question, or reject it with a reason. The answer shows up on your Mine page." [Approve it now] [Send to [owner]] [Finish later] [Throw it away]. If the person is the owner: "You own this page, so you can decide this yourself." and no "is told" or "send" part.
- Everyone else: 1 "[owner], who owns the page, sees it on [their] Mine page today. So does the curator, [curator]. Either of them can decide." 2 "They can approve it, ask you a question, or reject it with a reason." 3 "The answer shows up on your Mine page, under Your suggestions." [Send the suggestion] [Finish later] [Throw it away].
- Sent: "Sent to [owner]" / "Today at [time]. The page still says [old] until [pronoun] or a curator approves it." / "Where it is": "Sent", "Waiting on [owner]" "You can send a reminder from tomorrow. You're a curator, so you can also approve it yourself any time." (second sentence only if true), "[Their] answer" "Shows on your Mine page, under Your suggestions." / [Back to Mine] [Approve it myself] [Take it back].
- Own approval: "You approved your own change; it's in the history" / "Today at [time]. The page now says [new], and everyone in [team] sees it. [owner] has been told." / "What the history says": "[What changed]. Suggested and approved by [person], [date and time]." If it fixed a disagreement: "This page and [other page] agree now, so the warning is gone." / [Open the page] [See the history].

**Reviews.** "Changes people suggested. You decide because you own the page or you're the curator for [team]. You can approve your own changes too. Every decision goes in the history." Filters "For you, [n]", "Yours, [n]", "Decided". Row: page, what changes, place, why it's yours, when; amber "Waiting [n] days" from 5 days. "Pages to check again": "Review by [date]" [Still right] [Open the page]. Empty queue (not drawn): "Nothing is waiting on you".
- Opened: "[person] suggested this change on [date] at [time]. You can decide because you are the curator." (or "because you own this page.") "Crossed out is what goes away. Underlined is what's new. The page hasn't changed since [person] wrote this." "Your decision" / "If you approve, everyone in [team] sees the new version right away. The old one stays in History." / [Approve] [Ask a question] [Reject].
- Ask: "Ask [person] a question" / "Your question" / "[person] can answer or change the words. It comes back to your queue when [they do]. The page stays as it is." / [Send the question] [Go back].
- Reject: "Reject this change" / "Your reason" / "Needed. [person] sees these exact words on [their] Mine page." / [Reject with this reason] [Go back]. Off while the reason is empty.
- Your own: "You suggested this change on [date] at [time]." "This is your own change" / "You can approve it because you're the curator. The history will say you suggested it and you approved it, and [owner], who owns the page, is told." / [Approve my own change] [Leave it for [owner]] [Take it back].
- Own, done: "You approved your own change; it's in the history" / "It's live as of [time]. [owner], who owns this page, has been told." / [See the history] [Next review].
- Already decided: "You already decided this" / "You approved it today at [time], and it's live. [person] has been told. There's nothing left to do here." / [Open the page] [Next review].
- Beaten to it: "Someone else decided first" / "[person], who owns this page, approved this at [time], while you had it open. Your rejection was not sent, and [suggester] hasn't seen it. The reason you wrote is still here:" / [Suggest a change with this reason] [Open the page].
- The page changed since it was suggested (not drawn): replace the last helper with amber "The page has changed since [person] wrote this. The left side shows today's version." Approve stays off until the two are combined.

**Search.** "What are you looking for?" Filters "All places", "Mine", "My team", "Company". "[n] pages". Result: place, title, the sentence that answers with the match bold, "Checked [date], owner [person]", amber "Disagrees with a page in [place]", "Review [n] days late". None: "Nyx has nothing on this in [place]" / "There's no page about "[words]" here. It may be in another place, or nobody has written it down yet." / [Look in all places] [Start a page in Mine].

**Set up.** Steps "1. Connect", "2. Questions", "3. Check". Every step has "Finish later" except 3.
- 1: "Connect Nyx to your Claude" / "Your Claude reads what you let it and writes short notes here. It takes one button." / [Connect to Claude] / "If the button doesn't work" / "In Claude, open Settings, then Connectors, then Add. Paste this line:" [address] [Copy] / "This page moves on by itself when Claude is connected." After copying, the button says "Copied" for 3 seconds.
- 1 failed: "That didn't connect" / "Claude opened, but Nyx never heard back from it. Try the button again. If it fails twice, use the line below." / [Try connecting again].
- 1 connected: "That part is done. Check what it can read, then carry on." / "Claude is connected" "Signed in as [person]" [time] / "What your Claude can read" / "You turn these on in Claude. The more it can read, the more the brief covers. Nyx itself never sees your mail or messages." Rows Mail, Calendar, Files, Chat messages, Meetings: "On" or "Off" / [Turn on more in Claude] [Next].
- 2: "Say "Set up Nyx" to Claude" / "Claude asks you six questions. Answer in your own words, typed or spoken. Your answers show up here as you go." / [Open Claude], then [Back to Claude] / "Set up Nyx" [Copy] / "[n] of 6 answered": "What to call your Claude, and how it should talk" · "What you really do, and who is on your team" · "What to take off your plate" · "What it must never do" · "Your hours, and when you want the brief" · "Three things you are working on". Each "Answered [time]", "Claude is asking this now" or "Not yet". "Nothing is saved until you've checked your answers on the next page." Moves on by itself at 6 of 6.
- 2 quiet 10 minutes: "Nothing new for 10 minutes" / "Your [n] answers are kept. Go back to that chat with Claude and say "carry on with Nyx"." Answers are held as a draft, not as pages.
- 3: "Here's what I understood" / "Read it through. Fix anything that's off, then save. Nothing is saved yet." Rows "Name and voice", "Your work", "Off your plate", "Never", "Hours and brief", "Working on now", each with "Fix". Under Never: "Always on: never send anything as you that you haven't seen, never touch passwords or sign-ins, never delete what can't be brought back." / [Yes, save this] [Answer again in Claude]. Fixing: [Done] [Undo my fix].
- 3 missing: "One answer is missing" / "Say at least one thing your Claude must never do. Then you can save." Row shows "You haven't said yet." and "Add". Save is off.
- Done: "Saved" / "Your answers are in Mine. Only you and your Claude can see them." / "Your first three pages": "How to work with me", "My work", "My open items", each "Read and fix" / "Your brief": "Workdays at [time], your local time, starting tomorrow. Your first one is being made now and takes about three minutes." [Change the time] / [Go to Mine] [Change an answer].

**Settings.** "Places you're in": "Only you and your Claude can read or change it." · "You can read every page and suggest changes. You're the curator, so you also decide on them, including your own." · "You can read every page and suggest changes. Page owners decide." "Wrong team? Ask to have it fixed". "Morning brief": "Make my brief every workday", "Time (your local time)", "Last one: today, due [time], arrived [time]. [problem]" "See past mornings", "Off means your Claude stops reading your sources in the morning. Briefs you already have stay in Mine." "What your Claude can read": "Working today" / "Signed out since [date]" [Reconnect meetings]. "Delete my Mine": "Deletes your pages, briefs, open items and answers. Pages in My team and Company stay, with your name in their history. Backup copies are gone within [days] days. This can't be undone." [Download a copy first] [Delete my Mine] "You'll be asked to type the word "delete" before anything happens."

## 6. Data each screen needs
| Screen | Fields |
|---|---|
| Shell | person name, company name, team name, reviews waiting (number), online or not |
| Mine | set up or not; brief: date, due time, arrived time, state (ready, partial, not arrived, paused), run start and end, sources (name, worked or not, read up to, reason), parts (text, source kind, sender, time, link); open items (text, due, source, done); reviews (page, suggester, sent); suggestions (page, state, answer, decided by, date); recent pages (title, place, last change); time this copy was kept |
| Lists | place, page total, sections (name, total), pages (title, one line, owner, checked date, review-by date), due count, yours count, whether I'm a curator |
| A page | title, one line, text, place, owner, source (name, link, date), checked date, review-by date, version number, related pages, last versions, what I may do, disagreement (other page, the two statements, both source dates, checked dates and owners) |
| Editor | all page fields, the version I started from, my draft, the newest version and who saved it |
| History | versions (number, what changed, when, who wrote, suggested, approved), text of any two versions |
| Suggest | page version, new text, reason, source and its date, owner, curators, whether I'm owner or curator |
| Suggestion | state, sent time, reminder allowed from, the change, decided by, decided time, whether the suggester approved it, owner told or not |
| Reviews | suggestions I can decide (page, place, summary, suggester, sent, why it's mine, days waiting), my own, decided ones, pages to check again |
| One review | page text now, suggested text, reason, source, suggester, sent time, version it was written against, current version, state, decided by and when, my unsent words |
| Search | words, place, results (page fields, matching sentence, disagrees with, days late) |
| Set up | connection state and time, address to copy, sources on or off, six answers (text, answered time), question being asked, last activity, first three pages, brief time, first brief state |
| Settings | places and my role in each, brief on or off, time, time zone, last run, sources and their state, days until backups are gone |

## 7. Rules the builder must keep
1. The server decides who may do what. The app only hides what the server would refuse.
2. Approve, reject, save and bring back all send the version they were made against; a mismatch shows the conflict or "Someone else decided first" state and keeps the person's words.
3. An own approval writes both names in the history and tells the owner.
4. A shared page needs an owner, a source and a source date.
5. The phone's kept home page is cleared at sign-out, and when access is turned off at the next time online.
6. Drafts live on the device only and are cleared at sign-out.
7. Keyboard works everywhere; states are announced; before and after never rely on color alone.

## 8. Not drawn, or my own choice (check with the owner)
- Not drawn: sign-in, opening an older brief, past mornings, curator with no team, empty review queue, type-delete box, the suggest editor itself, a Company version of the new page.
- My choice: 7 days for "due", 5 days for "waiting", 10 minutes for "gone quiet", "35 days" for backups on the Settings board, "Pages to check again", the connect line's menu path in Claude.
- Worded here but on no board: the owner's version of Suggest and Review ("You own this page..."), "One thing is missing", "Copied", "Suggest bringing this back", "Nothing is waiting on you", and the "page has changed since" warning.
- Who decides: in My team, the page owner or a curator; in Company, the page owner.
