# UPGRADE — instructions for the agent

**For the agent of somebody who is already running an older version of this kit and wants the new one.** Work through it in order, and say what you
are doing before you do it.

> **If they have NO agent yet, you are in the wrong file.** That is `BOOTSTRAP.md`, and this
> procedure will refuse to run against an empty folder.

---

## What an upgrade actually is

**First, which agent is this?**

- `hooks/` in the agent folder is a link (`ls -l`): it runs on the plugin, and `upgrade.sh` refuses it. Use `talos update --dry-run`,
  then `talos update` (README, "Updating, rolling back, restoring a file"). Stop reading here.
- `hooks/` is a real folder and there is a `.talos-version`: this procedure.
- No `.talos-version` at all (kit 1.x): `./install.sh --agent-dir <agent folder>` in the clone shows a plan and changes nothing; the same
  with `--apply` does all of the steps below, hooks included.

You update the clone (`git pull` in the folder you ran `./install.sh` from), then this procedure carries
the new code into the agent folder. Two halves, and the whole job is keeping them apart:

- **CODE** — hooks, scripts, templates, the docs. Replaced wholesale. This is what they are
  upgrading *for*.
- **THEIR DATA** — `memory/`, the wiki notes, their edited `CLAUDE.md`, `.env`,
  `.claude/settings.json`, `.learnings/`. Never written. Not merged, not
  "carefully updated." Not touched.

The boundary is a file: **`.upgradeignore` at the root of the new kit.** It lists what an upgrade must never overwrite.
Everything it does not name is code. Do not improvise around it: a plain `cp -n` keeps every old hook and says it worked, and copying
everything over destroys their notes.

---

## Step 0 — Orient (touch nothing yet)

1. **`python3 --version`.** The hooks and the linter are Python and the upgrade's own tooling
   is Python. If it errors, stop and send them to `xcode-select --install` (15-40 minutes, and it looks frozen the whole time).

2. **Find the two folders and say them out loud.**
   - the **new kit**: the updated clone (`git pull` first), containing `BOOTSTRAP.md` and
     `scripts/upgrade.sh`.
   - their **agent folder**: the one with their `memory/` and `wiki/` in it.

   🔴 **If those are the same folder, stop.** Copying the new kit *on top of* the running agent is
   the most destructive way to start. If it has already happened, go to "If the new kit was already
   copied over the agent" at the bottom.

3. **`pwd` on the agent folder.** If the path contains `CloudStorage`, `Google Drive`,
   `OneDrive` or `Dropbox`, say so before writing: have them pause the sync first.

---

## Step 1 — Find out what they are running

```bash
cat "<agent folder>/.talos-version"
```

It names the version, the commit it was installed from (`source_commit`), and when it was installed. Tell them the jump. No such file: see the
top; do not guess a version.

---

## Step 2 — Read the plan before anything is written

```bash
bash "<new kit>/scripts/upgrade.sh" --into "<agent folder>" --dry-run
```

This writes nothing. It prints five lists and you must actually read them:

| Section | What it means | What to do |
|---|---|---|
| **NEW** | files this kit adds | nothing — expected |
| **UPDATED** | code that changes | skim it. Recognise the fixes they came for. |
| **PROTECTED** | matched `.upgradeignore`; never written | this is their data. Check their notes are in it. |
| **ONLY IN YOUR FOLDER** | in their folder, not in the kit | 🔴 read this one properly, see step 3 |
| **HOOKS TO RECONCILE** | hooks the kit registers that their settings do not | 🔴 step 6 |

🔴 **If `PROTECTED` is 0, or does not include `memory/` and their wiki notes, STOP.** Either
`.upgradeignore` is missing from the new kit or you are pointed at the wrong folder. Do not
continue and do not "fix" it by hand.

Show them the counts in one line.

---

## Step 3 — Deal with what is only in their folder

The upgrade **never deletes anything** — not one path, ever. So anything the new kit stopped
shipping stays where it is, and gets listed instead. Two kinds show up:

- **Theirs.** Leave it.
- **Ours, from an older release**, for example `hooks/job-inbox.py` and the `.agent-state/inbox/` mailbox.

🔴 **Order matters for hooks.** If a stale file is one that `.claude/settings.json` still registers as a
hook, remove that **registration first** and delete the file **second**. A hook whose script is missing makes
`python3` exit 2, and a `UserPromptSubmit` or `PreToolUse` hook that exits 2 **blocks every prompt or every
Bash call**. (The hook commands this kit ships now fail open when their file is missing; an old registration
does not.) `upgrade.sh` lists these under `HOOKS TO RECONCILE` as `STALE`.

**Offer to delete the second kind, one file at a time, and never delete anything without a
yes.**

---

## Step 4 — The backup

`upgrade.sh` takes a full copy before it writes a single byte, and refuses to continue if the copy comes back short. **Tell them where it
went and what the undo command is**, in that message.

---

## Step 5 — Run it

```bash
bash "<new kit>/scripts/upgrade.sh" --into "<agent folder>"
```

In order, it: backs up → writes only the NEW and UPDATED files → **re-reads the bytes on disk
and proves every protected file is byte-for-byte what it was**, using a second pass that
shares no code with the one that did the writing → stamps `.talos-version` → runs the gate.

If it stops with `PROTECTED FILES WERE CHANGED`, that is a bug in the kit and not in their
folder. Roll back (step 8), tell them plainly that the upgrade was defective and their data is
intact, and report it.

---

## Step 6 — Reconcile the hooks by hand

`.claude/settings.json` is protected, so a **new hook can ship and never be registered**. `upgrade.sh` names every such hook under
`HOOKS TO RECONCILE`. If it lists anything:

`python3 "<new kit>/scripts/settings-merge.py" --agent-dir "<agent folder>" --template "<new kit>/templates/dot-claude/settings.json"`
is a dry run that prints which hook registrations it would add; the same command with `--apply` writes them, after
a timestamped backup next to the file, and touches nothing else. It never changes a matcher or rewrites a wrapper you already have: it reports
those; copy such a command from the template by hand (never retype it, keep their `permissions` block), then
`python3 -m json.tool "<agent folder>/.claude/settings.json" >/dev/null` must succeed.

Then re-run `bash scripts/verify-install.sh` in their folder — it fails if the pre-tool guard is
unregistered, which is the check that catches a merge you thought you did.

**New jobs.** If the new kit ships a job the old one did not, `python3 scripts/talos-jobs.py register
--agent-dir "<agent folder>" --kit-dir "<new kit>"` adds it to Chronos, disabled. Jobs that already exist,
and any prompt the user edited, are never overwritten. **The upgrade never touches Chronos itself.** Chronos
lives in the Talos repository (`apps/chronos`) and comes with it: updating the Talos clone updates Chronos.

**`claim-gate` is gone.** Copying files removes nothing, so take it out yourself: the two entries that run
`hooks/claim-gate.py` (`Stop`, and `UserPromptSubmit` with `inject`) from `.claude/settings.json`, leaving every other
entry, then the file, then `claim-gate.json`, `claim-gate-pending.json` and `claim-gate.jsonl` in
`~/.local/state/talos/<folder>-<hash>/`. If their entry or their copy of the file was changed, show them and ask first,
and keep the file as `hooks/claim-gate.py.bak-<date>`. (`talos update` does the removal itself.)

---

## Step 7 — The gate: every check green, or roll back

```bash
cd "<agent folder>" && bash scripts/self-test.sh
```

`upgrade.sh` already ran this. Run it again yourself after the hook merge, and read the last
line.

- **`ALL <n> CHECKS PASSED`** (the number grows as the suite does) → the code you
  just installed works in their folder. Done.
- **Anything else** → 🔴 **roll back.** Not "investigate first."

**One thing this is not:** `verify-install.sh` is a *report*, not the gate. It grades **their
setup**, which can be legitimately incomplete — an interview that never finished, an empty
wiki — without anything being wrong with the new code. Read its output to them, do not roll
back on it, and if it fails, fix the setup afterwards using `BOOTSTRAP.md`.

---

## Step 8 — Rolling back

```bash
bash "<new kit>/scripts/upgrade.sh" --rollback "<the backup folder>" --into "<agent folder>"
```

It restores every file the upgrade changed and removes every file the upgrade added, using the
receipt written into the backup. **It does not touch their data at all**, because the upgrade
never did either. The full pre-upgrade copy stays in the backup folder afterwards; tell them
they can delete it once they are happy.

---

## Step 9 — Report the diff, then close out

Give them a short, specific summary. Not "the upgrade succeeded":

- version: `<old or "unstamped">` → `<new>`
- **what changed for them.** Name the two or three fixes in this release that they will
  actually notice, in their words, not the changelog's.
- files added / files updated / files protected — the counts from the plan
- anything left on their plate: hooks merged (or not), stale files they declined to delete,
  `verify-install.sh` failures that are about setup rather than the upgrade

🔴 **Tell them to exit `claude` and start it again in the folder.** The new hooks register at session start.

Finally: write one line in `memory/` about the upgrade — version, date, anything you had to
merge by hand. Do not report success you did not verify.

---

## Have a SUB-AGENT audit it. You do not get to grade your own upgrade.

Launch one with this brief, verbatim:

> You are auditing a Talos Agent upgrade another agent just performed. **Assume nothing it
> claims is true.** The files on disk are your only evidence.
>
> 1. `cat .talos-version` — what version does this folder claim to be running?
> 2. Run `bash scripts/self-test.sh` and report the last line exactly, including every FAIL.
> 3. Run `bash scripts/verify-install.sh` and report every FAIL.
> 4. Open `.claude/settings.json`. Which hook scripts (everything under `hooks/` that the new kit's
>    `templates/dot-claude/settings.json` registers) are registered, and on which events? **Name any
>    that are missing, and any registered command whose script file does not exist.**
> 5. Open `CLAUDE.md`. Is it a rendered config, or does it contain
>    `<!-- talos:placeholder -->`? **If it is the placeholder, the upgrade overwrote their
>    config and that is a data-loss event — say so first, loudest.**
> 6. `ls memory/` and `ls wiki/` — are there real notes with real content, or template text?
>    **Quote a line from two of them as proof.**
>
> 🔴 **Report only. Fix nothing.** Name the file and the line. An auditor that edits is an
> auditor that hides what it found.
>
> End with one line: **UPGRADE SOUND** or **UPGRADE HAS PROBLEMS: <list>**.

If it comes back with problems, fix them and run a **new** sub-agent. Do not argue with the
audit and do not have the same one re-check its own complaint.

---

## If the new kit was already copied over the agent

1. **Stop writing anything.**
2. If the folder is a git repo — and it should be, BOOTSTRAP step 7 makes one —
   `git status` will show exactly which of their files were overwritten, and
   `git stash list` / `git log` gives you the undo. Restore their files from git first:
   `git checkout -- memory wiki CLAUDE.md .learnings`
3. If it is not a repo and files were overwritten, tell them plainly what was lost and check
   Time Machine or their sync provider's version history before doing anything else. Do not
   run the upgrade on top of the damage.

---

## What the upgrade does not bring

It never edits their `CLAUDE.md`, never deletes and never touches Chronos. Offer these one at a time, never without a yes.

1. **`memory/rules-ledger.md`.** If it is missing, render `templates/rules-ledger.md.tmpl` (replace `{{FAMILIAR_NAME}}` with the name in their
   `CLAUDE.md`); `verify-install.sh` fails without it.
2. **Their `CLAUDE.md` stays as it is.** Talos's rules now live in `.claude/rules/`, and `templates/CLAUDE.md.tmpl`
   holds none, so do **not** offer to replace their file with it: that would drop the rules their file holds.
3. **Chronos must be 0.2.2 or newer** for the jobs that use Claude, and it is the Chronos the timer RUNS that counts. Run the root
   `./install.sh` again: when the Chronos it recorded is another one, it runs this Chronos's installer, which rewrites the launchd
   plist and keeps your config and jobs. `./install.sh --reinstall-chronos` runs it again whatever is recorded; do that after
   pulling a clone that lives under Desktop, Documents or Downloads, where Chronos runs from a copy a pull does not change.
4. **Jobs registered before 1.1.2 run with permission prompts skipped until you harden them:**
   `python3 scripts/talos-jobs.py harden --agent-dir "<agent folder>" --kit-dir "<new kit>"`. An edited `prompt.md` or `guard.md` is kept and
   reported: check that every command it runs is one the tool list allows. The morning brief then has no MCP tools: add them with
   `talos-jobs.py allow talos-morning-brief mcp__<server>__<read tool>` (`MORNING-BRIEF.md`).
5. **A `talos-memory-index` that still runs `claude -p`:** remove that one entry from `~/.config/chronos/jobs.json` and delete
   `~/.config/chronos/jobs/talos-memory-index/`, then `talos-jobs.py register --agent-dir .` and `talos-jobs.py enable talos-memory-index`.
6. **Their own action rules** belong in `~/.config/talos/action-rules.yaml`; `hooks/action-rules.yaml` is replaced on upgrade.
   `python3 hooks/action-rules.py test` checks both files.
7. **A symlinked `memory/`, `wiki/` or `scripts/`** is refused by the session hook, and the continuity digest is then empty: move the real folder in.
8. **An agent from the desktop-app era:** delete its old scheduled tasks in the desktop app, and re-create the brief as a Chronos job (`MORNING-BRIEF.md`).

---

`bash "<new kit>/scripts/upgrade.sh" --explain memory/STATE.md wiki/me.md hooks/session-start.py`
prints `PROTECT` or `CODE` for each path, with the pattern that decided it.
