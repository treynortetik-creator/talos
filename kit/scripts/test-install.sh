#!/usr/bin/env bash
# test-install.sh -- dry-run and sandbox-run install.sh / uninstall.sh against a FAKE HOME.
#
# Nothing here touches your real ~/.claude, your real Chronos config or launchd. HOME, XDG_CONFIG_HOME,
# CHRONOS_CONFIG and CHRONOS_LAUNCHAGENTS_DIR all point inside a throwaway directory, Chronos is replaced by
# a stub (scripts/fixtures/fake-chronos) unless you point TALOS_TEST_CHRONOS at a real checkout, and a
# `launchctl` shim on PATH records any call and fails it. The suite asserts the shim was never called.
#
# Usage: scripts/test-install.sh        (TALOS_TEST_CHRONOS=/path/to/chronos to also run the real Chronos)
# Do not litter a Chronos checkout (or this kit) with __pycache__ when the suites run python.
export PYTHONDONTWRITEBYTECODE=1
export TALOS_INSTALL_OS=Darwin # the launchctl shim stands in for launchd, so the Chronos steps run on any system
set -uo pipefail
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
PASS=0; FAIL=0; SKIPS=0
# An installed agent folder (scripts/ is a link into the plugin release) and the release itself are not a kit: they lack the zone or the data
# the other half of a kit holds, so there is nothing for install.sh to install FROM, and every check below would only test that. Said, not hidden.
if [ -L "$KIT/scripts" ] || [ -f "$KIT/.claude-plugin/plugin.json" ]; then
  echo "  skip   [shipped kit] every check: this is an installed agent folder or a plugin release, not a kit to install from (run it from a kit copy or the repository)"
  echo "  install: PASS 0 FAIL 0 SKIP 1"; exit 0
fi
# Where this runs. In the repository the kit is <clone>/kit, with the clone's install.sh and apps/ beside it, and every check runs (a clone with no
# apps/chronos FAILS them). Anywhere else (an installed agent folder, a kit 1.x folder, the plugin release the folder's scripts/ link leads to)
# the repository is not there: a check that truly needs it prints a `skip` line with its reason, and the shipped-form checks run instead.
if [ "$KIT" = "$(cd "$KIT/.." && pwd)/kit" ] && [ -f "$KIT/../install.sh" ] && [ -d "$KIT/../apps" ]; then SHIPPED=0; else SHIPPED=1; fi
skip(){ SKIPS=$((SKIPS+1)); printf '  skip   [shipped kit] %s\n' "$1"; }
ok(){ PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
no(){ FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; }

SB="$(mktemp -d)" || exit 2
case "$SB" in /*/*) ;; *) echo "suspicious temp dir '$SB'" >&2; exit 2 ;; esac
trap 'for p in $(jobs -p); do kill "$p" 2>/dev/null; done; chmod -R u+w "$SB" 2>/dev/null; rm -rf "$SB"' EXIT   # kit releases are read-only by design
HOME="$SB/home" talos_test_sandbox "$SB"
REALHOME="$HOME"
fresh_home(){ # $1 = name; sets up an empty fake HOME and a launchctl tripwire
  export HOME="$SB/$1"; chmod -R u+w "$HOME" 2>/dev/null; rm -rf "$HOME"; mkdir -p "$HOME/bin" "$HOME/Library/LaunchAgents"
  export XDG_CONFIG_HOME="$HOME/.config"; export CHRONOS_CONFIG="$HOME/.config/chronos/config.json"
  export CHRONOS_LAUNCHAGENTS_DIR="$HOME/Library/LaunchAgents"; export TALOS_VENDOR_DIR="$HOME/.local/share/talos"
  printf '#!/bin/bash\necho "launchctl $*" >> "%s/launchctl.calls"\nexit 1\n' "$SB" > "$HOME/bin/launchctl"; chmod +x "$HOME/bin/launchctl"
  export PATH="$HOME/bin:$ORIGPATH"
}
ORIGPATH="$PATH"
STUB="$KIT/scripts/fixtures/fake-chronos"
# an installed folder carries no test doubles (scripts/fixtures is not shipped): the same four small files are made here, and in the repo a check
# keeps the two from drifting apart
if [ "$SHIPPED" = 1 ] || [ ! -d "$STUB" ]; then STUB="$SB/fake-chronos"; talos_fake_chronos "$STUB"
else
  talos_fake_chronos "$SB/fake-chronos-made"
  diff -r "$STUB" "$SB/fake-chronos-made" >/dev/null && ok "the stub Chronos that shipped folders make for themselves is the fixture" || no "talos_fake_chronos (kit/scripts/_test-env.sh) differs from scripts/fixtures/fake-chronos"
fi

# The sections below are parts that share nothing but the stub Chronos: each runs in a folder of its own ($SB is the part's), side by side
# (TALOS_TEST_JOBS at once, else a third of the cores, 2 to 6), and its lines are printed whole.
part_fresh(){
# ---- 2. a real install with the stub Chronos
fresh_home h2; A="$HOME/agent"
out="$(bash "$KIT/install.sh" --agent-dir "$A" --chronos-path "$STUB" --no-load --notify macos 2>&1)"; rc=$?
[ "$rc" = 0 ] && ok "install.sh exits 0 against the stub Chronos" || no "install.sh exited $rc" "$(printf '%s' "$out" | tail -5)"
miss=""; for f in BOOTSTRAP.md START-HERE.md CLAUDE.md hooks/session-start.py hooks/pre-tool-guard.py scripts/verify-install.sh \
  scripts/talos-jobs.py templates/CLAUDE.md.tmpl wiki/README.md .claude/rules/talos-defaults.md .claude/settings.json .talos-version jobs/jobs.json; do
  [ -e "$A/$f" ] || miss="$miss $f"; done
[ -z "$miss" ] && ok "the agent folder has the kit, settings.json and a version stamp" || no "agent folder is missing:$miss"
[ ! -e "$A/.git" ] && ok "the agent folder is a copy, not a git checkout (no .git)" || no ".git was copied into the agent folder"
{ [ -L "$A/hooks" ] && [ -L "$A/scripts" ] && [ "$(readlink "$A/hooks")" = "$TALOS_VENDOR_DIR/kit/current/talos-kit/hooks" ] && [ ! -e "$A/.claude/agents" ] && [ ! -e "$A/.claude/skills" ]; } \
  && ok "the Talos zone is a plugin: hooks/ and scripts/ are links into the release under \$TALOS_VENDOR_DIR/kit/current, and skills and agents are not copied" || no "plugin layout wrong in the agent folder" "$(ls -la "$A" | grep -E ' hooks| scripts')"
[ -x "$A/hooks/session-start.py" ] && [ -x "$A/install.sh" ] && ok "hooks and scripts are executable" || no "a hook or script lost its executable bit"
python3 -m json.tool "$A/.claude/settings.json" >/dev/null 2>&1 && ok ".claude/settings.json is valid JSON" || no ".claude/settings.json is not valid JSON"
grep -q "^version=$(tr -d ' \t\r\n' < "$KIT/VERSION")\$" "$A/.talos-version" && grep -q '^kind=git-checkout$' "$A/.talos-version" && ok ".talos-version records the version" || no ".talos-version wrong: $(cat "$A/.talos-version" 2>/dev/null | tr '\n' ' ')"
grep -q "workspace $A noload=1" "$HOME/.chronos/fake-install.log" 2>/dev/null && ok "Chronos's installer was run with the agent folder as workspace and --no-load" || no "Chronos installer args wrong: $(cat "$HOME/.chronos/fake-install.log" 2>/dev/null)"
n=$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); on=sorted(j["id"] for j in d if j["enabled"]); print("%d %s" % (sum(1 for j in d if j["id"].startswith("talos-")), ",".join(on)))' "$HOME/.config/chronos/jobs.json" 2>/dev/null)
[ "$n" = "10 talos-weekly-snapshot,talos-weekly-wiki-lint" ] && ok "ten Talos jobs are registered: the weekly wiki check and snapshot on (plain commands, no Claude usage), every other one off" || no "jobs registered/enabled wrong: $n (want 10, on: snapshot and wiki-lint)"
grep -q "$A" "$HOME/.config/chronos/jobs/talos-morning-brief/prompt.md" && ok "the job prompt names this agent folder" || no "job prompt does not name the agent folder"
python3 - "$HOME/.config/chronos/jobs.json" "$A" <<'PY' && ok "a default install registers the Claude jobs RESTRICTED (tool list, agent folder filled in, no bare Bash)" || no "default install did not register restricted jobs"
import json,sys
d={j["id"]:j for j in json.load(open(sys.argv[1]))}
for i in ("talos-morning-brief","talos-state-sweep"):
    assert d[i]["restricted"] is True and "Bash" not in d[i]["allowed_tools"] and not any("{{" in t for t in d[i]["allowed_tools"]), i
    assert any(sys.argv[2] in t for t in d[i]["allowed_tools"] if t.startswith("Bash(")), i
PY
python3 -c 'import json,shlex,sys; sys.exit(0 if shlex.split(json.load(open(sys.argv[1]))["notify"])[-1].endswith("notify/macos.sh") else 1)' "$CHRONOS_CONFIG" && [ -x "$XDG_CONFIG_HOME/talos/notify/macos.sh" ] \
  && ok "--notify macos installs the wrapper and sets Chronos's notify" || no "notify not wired"
grep -q 'chronos-session-start.py' "$A/.claude/settings.json" && ok "the Chronos session hook is registered in the agent's settings" || no "session hook not registered"
{ <<<"$out" grep -q '   chronos: chronos 0.2.2 installed' && ! <<<"$out" grep -q 'empty jobs.json'; } \
  && ok "Chronos's installer runs --quiet: one labelled summary line, and no stray \"created an empty jobs.json\" before the jobs are registered" || no "Chronos output not quiet/labelled" "$(printf '%s' "$out" | grep -i chronos | head -4)"
grep -q 'quiet=1' "$HOME/.chronos/fake-install.log" && ok "install.sh passed --quiet to a Chronos that supports it" || no "--quiet not passed"
{ <<<"$out" grep -q 'NOT running (--no-load)' && <<<"$out" grep -q 'io.github.chronos.tick.plist' && <<<"$out" grep -q 'ui/server.py'; } \
  && ok "--no-load ends with how to start the scheduler and the UI by hand (and claims no UI address is serving)" || no "--no-load instructions missing" "$(printf '%s' "$out" | tail -8)"
[ -f "$XDG_CONFIG_HOME/talos/chronos-dir" ] && ok "install remembers where Chronos came from (for uninstall)" || no "chronos-dir not recorded"
vi="$(cd "$A" && bash scripts/verify-install.sh 2>&1)"; <<<"$vi" grep -q 'hook parsed' && ok "verify-install.sh parses the installed hook registration" || no "verify-install does not see the hook"
<<<"$vi" grep -q 'enforcement hooks registered' && ! <<<"$vi" grep -q 'registered but the file is missing' \
  && ok "verify-install reports the enforcement hooks as registered, and does not mistake Chronos's own hook for a missing one" || no "verify-install hook note wrong" "$(printf '%s' "$vi" | grep -i hooks)"
# the pre-tool guard also covers the file tools (the Mac app's folders): a fresh install does, an agent set up with the old Bash-only matcher is told
<<<"$vi" grep -q 'registered for Bash only' && no "a fresh install is told its pre-tool guard covers Bash only" || ok "a fresh install's pre-tool guard covers the file tools too (no note)"
cp "$A/.claude/settings.json" "$A/.claude/settings.json.keep"
sed -i.bak 's/"matcher": "Bash|Write|Edit|MultiEdit|NotebookEdit"/"matcher": "Bash"/' "$A/.claude/settings.json"; rm -f "$A/.claude/settings.json.bak"
vi2="$(cd "$A" && bash scripts/verify-install.sh 2>&1)"
mv "$A/.claude/settings.json.keep" "$A/.claude/settings.json"
<<<"$vi2" grep -q 'registered for Bash only' && ok "verify-install notes a pre-tool guard registered for Bash only (it does not cover the file tools)" || no "verify-install does not note a Bash-only pre-tool guard"
# K5b: a fresh install is a working agent. The default is rendered, the memory rules are beside it, and the closing message does not make the interview a prerequisite.
if ! grep -q 'talos:placeholder' "$A/CLAUDE.md"; then ok "a fresh install renders CLAUDE.md (no placeholder marker left)"; else no "fresh install left the placeholder CLAUDE.md"; fi
{ ! grep -q '\[R-' "$A/CLAUDE.md" && [ -f "$A/.claude/rules/talos-memory.md" ]; } \
  && ok "the installed CLAUDE.md has no Talos rules, and the memory rules are in their own file" || no "installed CLAUDE.md or talos-memory.md wrong"
{ <<<"$out" grep -qi 'ready' && <<<"$out" grep -qi 'optional' && ! <<<"$out" grep -q 'then say:  Read BOOTSTRAP'; } \
  && ok "install's closing message says the agent is ready and the interview is optional" || no "closing message wrong" "$(printf '%s' "$out" | tail -8)"
[ ! -e "$SB/launchctl.calls" ] && ok "launchctl was never called" || no "launchctl WAS called" "$(cat "$SB/launchctl.calls")"

# ---- 3. second install is refused, with the upgrade hint for its layout (the plugin layout: talos update, not upgrade.sh)
out="$(bash "$KIT/install.sh" --agent-dir "$A" --chronos-path "$STUB" --no-load 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && <<<"$out" grep -q 'bin/talos-update" update --agent' && ! <<<"$out" grep -q 'upgrade.sh'; } && ok "re-running install on an installed folder is refused and points at the release's talos-update" || no "second install was not refused with the talos-update hint (rc=$rc)"
}

part_variants(){
# ---- 1. --dry-run changes nothing
fresh_home h1
out="$(bash "$KIT/install.sh" --agent-dir "$HOME/agent" --chronos-path "$STUB" --notify macos --dry-run 2>&1)"; rc=$?
[ "$rc" = 0 ] && ok "--dry-run exits 0" || no "--dry-run exited $rc" "$(printf '%s' "$out" | tail -3)"
{ [ ! -e "$HOME/agent" ] && [ ! -e "$HOME/.config" ] && [ ! -e "$HOME/.chronos" ]; } && ok "--dry-run created nothing" || no "--dry-run wrote files"
<<<"$out" grep -q 'would:' && ok "--dry-run prints a plan" || no "--dry-run printed no plan"

# ---- 1b. --notify talos records the absolute path of talos-app, or warns when it is missing (R1-4)
fresh_home h1b; A="$HOME/agent"
printf '#!/bin/bash\nexit 0\n' > "$HOME/bin/talos-app"; chmod +x "$HOME/bin/talos-app"
out="$(bash "$KIT/install.sh" --agent-dir "$A" --chronos-path "$STUB" --no-load --notify talos 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(cat "$XDG_CONFIG_HOME/talos/talos-app-bin" 2>/dev/null)" = "$HOME/bin/talos-app" ]; } \
  && ok "--notify talos records the absolute path of talos-app" || no "talos-app path not recorded (rc=$rc)" "$(cat "$XDG_CONFIG_HOME/talos/talos-app-bin" 2>&1)"
fresh_home h1c; A="$HOME/agent"
out="$(PATH="$HOME/bin:/usr/bin:/bin" bash "$KIT/install.sh" --agent-dir "$A" --chronos-path "$STUB" --no-load --notify talos 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && <<<"$out" grep -q 'warning: --notify talos: the talos-app command was not found' && [ ! -e "$XDG_CONFIG_HOME/talos/talos-app-bin" ]; } \
  && ok "--notify talos warns, and records nothing, when talos-app is missing" || no "no warning for a missing talos-app (rc=$rc)" "$(printf '%s' "$out" | grep -i talos-app)"

# ---- 2b. an older Chronos without --quiet still installs; its output is shown, labelled
fresh_home h2b
OLD="$SB/old-chronos"; rm -rf "$OLD"; cp -R "$STUB" "$OLD"; sed -i.bak 's/--quiet/--q-u-i-e-t/g' "$OLD/install.sh"; rm -f "$OLD/install.sh.bak"
out="$(bash "$KIT/install.sh" --agent-dir "$HOME/agent" --chronos-path "$OLD" --no-load 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && grep -q 'quiet=0' "$HOME/.chronos/fake-install.log" && <<<"$out" grep -q '   chronos: no jobs yet'; } \
  && ok "a Chronos without --quiet is not passed it, and its output is still labelled" || no "old-Chronos fallback wrong (rc=$rc)" "$(printf '%s' "$out" | tail -4)"

# ---- 2d. THE REVIEW'S CASE: a Chronos config already exists, so Chronos's installer is not re-run; the pinned clone is 0.2.2
# but launchd still runs an older copy. Talos must read the version of the copy launchd runs, and skip the restricted jobs.
fresh_home h2d
OLDRT="$SB/old-runtime"; rm -rf "$OLDRT"; mkdir -p "$OLDRT/lib" "$OLDRT/bin"; printf 'VERSION = "0.2.1"\n' > "$OLDRT/lib/chronoslib.py"
python3 - "$CHRONOS_LAUNCHAGENTS_DIR/io.github.chronos.tick.plist" "$OLDRT" <<'PY'
import plistlib,sys
plistlib.dump({"Label":"io.github.chronos.tick","ProgramArguments":["/bin/bash",sys.argv[2]+"/bin/chronos-tick.sh"]},open(sys.argv[1],"wb"))
PY
mkdir -p "$HOME/.config/chronos/jobs" "$HOME/.chronos"; echo "[]" > "$HOME/.config/chronos/jobs.json"
printf '{"workspace": "%s", "jobs_file": "~/.config/chronos/jobs.json", "jobs_dir": "~/.config/chronos/jobs", "notify": ""}\n' "$HOME/agent" > "$CHRONOS_CONFIG"
out="$(bash "$KIT/install.sh" --agent-dir "$HOME/agent" --chronos-path "$STUB" --no-load 2>&1)"; rc=$?
n=$(python3 -c 'import json,sys; print(sum(1 for j in json.load(open(sys.argv[1])) if j["id"].startswith("talos-")))' "$HOME/.config/chronos/jobs.json")
r=$(python3 -c 'import json,sys; print(sum(1 for j in json.load(open(sys.argv[1])) if j.get("restricted") is True))' "$HOME/.config/chronos/jobs.json")
{ [ "$rc" = 0 ] && [ "$r" = 0 ] && [ "$n" = 7 ] && ! grep -q 'install.sh --workspace' "$HOME/.chronos/fake-install.log" 2>/dev/null \
  && <<<"$out" grep -q 'not running its installer again' && <<<"$out" grep -q 'SKIPPED talos-morning-brief' && <<<"$out" grep -q "$OLDRT"; } \
  && ok "an existing Chronos config + an OLDER runtime under launchd: Chronos's installer is not re-run, and the restricted jobs are skipped (read from the runtime launchd runs, not the 0.2.2 clone), with the runtime named" \
  || no "install trusted the clone's version or registered restricted jobs on an old runtime (rc=$rc jobs=$n restricted=$r)" "$(printf '%s' "$out" | tail -8)"

# ---- 2c. the documented opt-out: --full-access-jobs registers the Claude jobs unrestricted, and says so
fresh_home h2c
out="$(bash "$KIT/install.sh" --agent-dir "$HOME/agent" --chronos-path "$STUB" --no-load --full-access-jobs 2>&1)"; rc=$?
python3 - "$HOME/.config/chronos/jobs.json" <<'PY' && [ "$rc" = 0 ] && <<<"$out" grep -q 'permission prompts SKIPPED' && ok "--full-access-jobs records restricted:false with no tool list, and the installer says prompts are skipped" || no "--full-access-jobs wrong (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
import json,sys
d={j["id"]:j for j in json.load(open(sys.argv[1]))}
assert all(d[i]["restricted"] is False and "allowed_tools" not in d[i] for i in ("talos-morning-brief","talos-state-sweep"))
PY
}

part_aside(){
# A fresh install can set aside the default folder, including an earlier stamped agent.
for earlier in folder agent; do
  fresh_home "earlier $earlier"
  agent="$HOME/talos-agent"
  mkdir -p "$agent/notes"
  printf 'old\0notes\377' > "$agent/notes/.private"
  [ "$earlier" != agent ] || echo 'version=old' > "$agent/.talos-version"
  cp -R "$agent" "$HOME/expected"
  out="$(bash "$KIT/install.sh" --no-chronos 2>&1)"; rc=$?
  { [ "$rc" != 0 ] && diff -r "$HOME/expected" "$agent"; } && ok "earlier $earlier stays in place by default" || no "earlier $earlier changed or install succeeded"
  if [ "$earlier" = folder ]; then
    grep -Fq 'Choose a new folder, or let Talos set this one aside.' <<<"$out" && ok "refusal explains the choice" || no "missing folder choice"
    grep -Fq 'with --move-existing-aside' <<<"$out" && ok "refusal names the flag that sets the folder aside" || no "refusal does not name --move-existing-aside" "$out"
  fi

  # Pin the timestamp and occupy its name so the earlier save must survive, too.
  printf '#!/bin/sh\nif [ "$1" = "+%%Y%%m%%d-%%H%%M%%S" ]; then echo 20261210-123456; else exec /bin/date "$@"; fi\n' > "$HOME/bin/date"
  chmod +x "$HOME/bin/date"
  first="$agent-old-20261210-123456"; mkdir "$first"
  saved="$first-1"
  out="$(bash "$KIT/install.sh" --no-chronos --move-existing-aside --dry-run 2>&1)"; rc=$?
  { [ "$rc" = 0 ] && [ ! -e "$saved" ] && diff -r "$HOME/expected" "$agent" && ! grep -q '^AGENT_DIR_MOVED_ASIDE=' <<<"$out"; } \
    && ok "dry run leaves the earlier $earlier in place" || no "dry run mishandled the earlier $earlier"
  out="$(bash "$KIT/install.sh" --no-chronos --move-existing-aside 2>&1)"; rc=$?
  message="Talos set your earlier folder aside as ${saved##*/}. Nothing was deleted."
  [ "$earlier" != agent ] || message="Talos found your earlier agent. It was saved as ${saved##*/}."
  { [ "$rc" = 0 ] && [ -d "$first" ] && diff -r "$HOME/expected" "$saved" && [ ! -e "$agent/notes/.private" ] \
    && [ -f "$agent/BOOTSTRAP.md" ] && cmp -s "$agent/BOOTSTRAP.md" "$KIT/BOOTSTRAP.md" && grep -q '^version=' "$agent/.talos-version" \
    && grep -Fxq "$message" <<<"$out" && grep -Fxq "AGENT_DIR_MOVED_ASIDE=$saved" <<<"$out"; } \
    && ok "saved the earlier $earlier intact and installed a fresh agent" || no "earlier $earlier reinstall failed (rc=$rc)" "$out"
  grep -Fq 'Quit the Talos app and stop any agent sessions' <<<"$out" && ok "the move warns to quit the app and stop sessions first" || no "no quit-the-app line before the move" "$out"
done
}

part_add(){
# ---- 3b. --add-to-existing: Chronos and the jobs are added to an agent that exists, and nothing in the folder is overwritten
fresh_home h3b2; A="$HOME/agent"
bash "$KIT/install.sh" --agent-dir "$A" --no-chronos >/dev/null 2>&1 || no "setup for --add-to-existing failed"
echo "my tuned notes, do not touch" >> "$A/CLAUDE.md"; echo "mine" > "$A/memory/mine.md"
sum_before="$(cat "$A/CLAUDE.md" "$A/memory/mine.md" "$A/.talos-version" | shasum | cut -d' ' -f1)"
[ ! -e "$CHRONOS_CONFIG" ] && ok "(setup) the agent was installed without Chronos" || no "(setup) Chronos config exists already"
out="$(bash "$KIT/install.sh" --agent-dir "$A" --chronos-path "$STUB" --no-load --add-to-existing --dry-run 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ ! -e "$CHRONOS_CONFIG" ]; } && ok "--add-to-existing --dry-run prints a plan and changes nothing" || no "--add-to-existing --dry-run wrong (rc=$rc)" "$(printf '%s' "$out" | tail -3)"
out="$(bash "$KIT/install.sh" --agent-dir "$A" --chronos-path "$STUB" --no-load --add-to-existing --notify macos 2>&1)"; rc=$?
n=$(python3 -c 'import json,sys; print(sum(1 for j in json.load(open(sys.argv[1])) if j["id"].startswith("talos-")))' "$HOME/.config/chronos/jobs.json" 2>/dev/null || echo 0)
{ [ "$rc" = 0 ] && [ -f "$CHRONOS_CONFIG" ] && [ "$n" -ge 1 ] && <<<"$out" grep -q 'nothing is copied'; } \
  && ok "--add-to-existing on an installed agent installs Chronos, registers the Talos jobs (disabled) and copies nothing" || no "--add-to-existing did not add Chronos (rc=$rc jobs=$n)" "$(printf '%s' "$out" | tail -5)"
grep -q "workspace $A noload=1" "$HOME/.chronos/fake-install.log" 2>/dev/null && ok "Chronos's installer got the existing agent folder as its workspace" || no "workspace not passed" "$(cat "$HOME/.chronos/fake-install.log" 2>/dev/null)"
grep -q 'chronos-session-start' "$A/.claude/settings.json" && ok "the Chronos session hook was registered in the existing agent's settings" || no "session hook missing"
sum_after="$(cat "$A/CLAUDE.md" "$A/memory/mine.md" "$A/.talos-version" | shasum | cut -d' ' -f1)"
[ "$sum_before" = "$sum_after" ] && ok "CLAUDE.md, memory/ and .talos-version are byte-identical after --add-to-existing" || no "--add-to-existing changed the owner's files"
out="$(bash "$KIT/install.sh" --agent-dir "$A" --chronos-path "$STUB" --no-load --add-to-existing 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && <<<"$out" grep -q 'kept existing talos-morning-brief'; } && ok "running --add-to-existing twice keeps the jobs it registered (no duplicate, no overwrite)" || no "second --add-to-existing misbehaved (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
# an owner who switched the zero-cost jobs off keeps them off: a re-run only turns on a job THIS run registered
python3 "$A/scripts/talos-jobs.py" disable talos-weekly-wiki-lint >/dev/null 2>&1; python3 "$A/scripts/talos-jobs.py" disable talos-weekly-snapshot >/dev/null 2>&1
out="$(bash "$KIT/install.sh" --agent-dir "$A" --chronos-path "$STUB" --no-load --add-to-existing 2>&1)"; rc=$?
on=$(python3 -c 'import json,sys; print(",".join(sorted(j["id"] for j in json.load(open(sys.argv[1])) if j["enabled"])))' "$HOME/.config/chronos/jobs.json")
{ [ "$rc" = 0 ] && [ -z "$on" ] && ! <<<"$out" grep -q ': on (a plain command'; } && ok "a re-run never turns on a job the owner already had (both weekly jobs stay off)" || no "a re-run turned jobs on: $on (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
fresh_home h3b3; mkdir -p "$HOME/plain"; echo x > "$HOME/plain/a.txt"
bash "$KIT/install.sh" --agent-dir "$HOME/plain" --chronos-path "$STUB" --no-load --add-to-existing >/dev/null 2>&1; rc=$?
{ [ "$rc" != 0 ] && [ ! -e "$CHRONOS_CONFIG" ] && [ ! -e "$HOME/plain/.talos-version" ]; } && ok "--add-to-existing refuses a folder that is not a Talos agent, and writes nothing" || no "--add-to-existing touched a plain folder (rc=$rc)"
}

part_vault(){
# ---- 3c. review fixes: vault safety, idempotent re-runs, flag values, the old default folder
fresh_home h3c; A="$HOME/agent"
mkdir -p "$HOME/work"; ( cd "$HOME/work" && git init -q clone && git -C clone remote add origin https://github.com/someone/talos.git )
out="$(bash "$KIT/install.sh" --agent-dir "$A" --no-chronos --with-vault "$HOME/work/clone/vault" --dry-run 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && <<<"$out" grep -q 'git work tree'; } && ok "a vault inside a git work tree with a GitHub remote is refused" || no "vault inside a GitHub clone was not refused (rc=$rc)" "$(printf '%s' "$out" | tail -2)"
out="$(bash "$KIT/install.sh" --agent-dir "$A" --no-chronos --with-vault "$HOME/work/clone/sub/deeper/vault" --dry-run 2>&1)"; rc=$?
[ "$rc" != 0 ] && ok "so is one in a folder that does not exist yet under it" || no "nested path under a GitHub clone accepted"
( cd "$HOME/work" && git init -q local-only )
bash "$KIT/install.sh" --agent-dir "$A" --no-chronos --with-vault "$HOME/work/local-only/vault" --dry-run >/dev/null 2>&1 && ok "a git work tree with no GitHub remote is not refused by that rule" || no "local-only repo refused"
( cd "$KIT/.." && pwd ) >/dev/null
fresh_home h3d; A="$HOME/agent"; V="$HOME/private-vault"
bash "$KIT/install.sh" --agent-dir "$A" --no-chronos --with-vault "$V" >/dev/null 2>&1 || no "(setup) first install with a vault failed"
echo "keep me" > "$V/note.md"
out="$(bash "$KIT/install.sh" --agent-dir "$A" --no-chronos --with-vault "$V" --add-to-existing 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(cat "$V/note.md")" = "keep me" ] && <<<"$out" grep -q 'already made by this installer'; } && ok "a vault this installer made is recognised on a re-run: skipped, nothing overwritten" || no "re-run with the same vault failed (rc=$rc)" "$(printf '%s' "$out" | tail -3)"
out="$(bash "$KIT/install.sh" --agent-dir "$A" --chronos-path "$STUB" --no-load --with-vault "$V" --add-to-existing 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ -f "$CHRONOS_CONFIG" ]; } && ok "the same vault flag plus Chronos reaches Chronos (the step 3 then step 9.1 sequence)" || no "vault flag blocked the Chronos step (rc=$rc)" "$(printf '%s' "$out" | tail -3)"
mkdir -p "$HOME/foreign"; echo x > "$HOME/foreign/a.txt"
bash "$KIT/install.sh" --agent-dir "$A" --no-chronos --with-vault "$HOME/foreign" --add-to-existing --dry-run >/dev/null 2>&1 && no "a foreign non-empty folder was accepted as the vault" || ok "a foreign non-empty folder is still refused as the vault"
out="$(bash "$KIT/install.sh" --agent-dir "$A" --no-chronos --with-vault --dry-run 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && <<<"$out" grep -q 'needs a'; } && ok "--with-vault followed by another flag is refused, not read as the folder" || no "flag taken as a value (rc=$rc)"
fresh_home h3e
mkdir -p "$HOME/my-agent"; echo "version=1.0.0" > "$HOME/my-agent/.talos-version"
out="$(bash "$KIT/install.sh" --no-chronos 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && <<<"$out" grep -q 'my-agent' && <<<"$out" grep -q -- '--agent-dir' && [ ! -e "$HOME/talos-agent" ]; } && ok "an old ~/my-agent with no --agent-dir stops and asks; no second agent is created" || no "silently created a second agent (rc=$rc)" "$(printf '%s' "$out" | tail -3)"
bash "$KIT/install.sh" --no-chronos --agent-dir "$HOME/my-agent" --add-to-existing --dry-run >/dev/null 2>&1 && ok "naming the old folder on purpose is fine" || no "explicit old folder refused"

# ---- 3d. round-2 review fixes
fresh_home h3f; A="$HOME/agent"; V="$HOME/private-vault"
bash "$KIT/install.sh" --agent-dir "$A" --no-chronos --with-vault "$V" >/dev/null 2>&1 || no "(setup) install with a vault failed"
rm -f "$XDG_CONFIG_HOME/talos/vault-dir"
out="$(bash "$KIT/install.sh" --agent-dir "$A" --no-chronos --with-vault "$V" --add-to-existing 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(cat "$XDG_CONFIG_HOME/talos/vault-dir" 2>/dev/null)" = "$V" ]; } && ok "a vault found only by its marker is recorded again (vault-dir restored; the guard hooks need it)" || no "vault-dir not restored (rc=$rc)" "$(cat "$XDG_CONFIG_HOME/talos/vault-dir" 2>&1)"
rm -f "$XDG_CONFIG_HOME/talos/vault-dir"
bash "$KIT/install.sh" --agent-dir "$A" --no-chronos --with-vault "$V" --add-to-existing --dry-run >/dev/null 2>&1
[ ! -e "$XDG_CONFIG_HOME/talos/vault-dir" ] && ok "a dry run does not write the vault record" || no "dry run wrote vault-dir"

fresh_home h3g; A="$HOME/agent"
mkdir -p "$HOME/work/gl"; ( cd "$HOME/work" && git init -q gl && git -C gl remote add origin https://gitlab.com/someone/x.git )
out="$(bash "$KIT/install.sh" --agent-dir "$A" --no-chronos --with-vault "$HOME/work/gl/vault" --dry-run 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && <<<"$out" grep -q 'git work tree'; } && ok "a vault inside a git work tree with ANY remote is refused (not only GitHub)" || no "gitlab-remote work tree accepted (rc=$rc)" "$(printf '%s' "$out" | tail -2)"

fresh_home h3h
CL="$(git -C "$KIT" rev-parse --show-toplevel 2>/dev/null)"; SW="$(dirname "$CL")/$(basename "$CL" | tr 'A-Za-z' 'a-zA-Z')"
if [ -n "$CL" ] && [ -d "$SW" ] && [ "$SW" != "$CL" ] && [ "$(uname -s)" = Darwin ]; then
  out="$(bash "$KIT/install.sh" --agent-dir "$HOME/agent" --no-chronos --with-vault "$SW/zz-vault" --dry-run 2>&1)"; rc=$?
  [ "$rc" != 0 ] && ok "a vault under the clone is refused even when its path differs only in letter case (macOS)" || no "case-swapped clone path accepted" "$(printf '%s' "$out" | tail -2)"
else echo "  skip case-insensitive clone check (needs a git clone on a case-insensitive macOS volume)"; fi

fresh_home h3i
out="$(bash "$KIT/install.sh" --agent-dir "$HOME/no/such/parent/agent" --no-chronos --dry-run --parent-will-exist 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ ! -e "$HOME/no" ]; } && ok "--dry-run --parent-will-exist accepts a parent folder that does not exist yet, and creates nothing" || no "dry run refused a missing parent (rc=$rc)" "$(printf '%s' "$out" | tail -2)"
bash "$KIT/install.sh" --agent-dir "$HOME/no/such/parent/agent" --no-chronos --parent-will-exist >/dev/null 2>&1 && no "--parent-will-exist let a REAL install go ahead" || ok "--parent-will-exist does nothing outside --dry-run: a real install still refuses a missing parent"

fresh_home h3j
out="$(bash "$KIT/uninstall.sh" --agent-dir --yes 2>&1)"; rc=$?
{ [ "$rc" = 2 ] && <<<"$out" grep -q 'needs a value'; } && ok "uninstall.sh refuses a flag as the value of --agent-dir" || no "uninstall took --yes as a folder (rc=$rc)" "$(printf '%s' "$out" | tail -2)"
}

part_owners_chronos(){
# ---- 3e. the owner's own Chronos is left alone by a DIRECT kit call too (no root installer in front of it; launchctl may be asked, never told)
for CASE in handmade otherpath; do
  fresh_home "h3e$CASE"; A="$HOME/agent"
  bash "$KIT/install.sh" --agent-dir "$A" --no-chronos >/dev/null 2>&1 || no "(setup) 3e $CASE agent install failed"
  mkdir -p "$HOME/.config/chronos" "$HOME/.config/talos"
  printf '{"workspace": "/somewhere/else", "notify": ""}\n' > "$CHRONOS_CONFIG"
  printf '[{"id": "mine", "enabled": true}]\n' > "$HOME/.config/chronos/jobs.json"
  if [ "$CASE" = otherpath ]; then mkdir -p "$HOME/mychronos"; printf '%s\n' "$HOME/mychronos" > "$HOME/.config/talos/chronos-dir"; fi
  b_cfg="$(cat "$CHRONOS_CONFIG")"; b_jobs="$(cat "$HOME/.config/chronos/jobs.json")"; b_rec="$(cat "$HOME/.config/talos/chronos-dir" 2>/dev/null || echo none)"
  out="$(bash "$KIT/install.sh" --agent-dir "$A" --add-to-existing 2>&1)"; rc=$?
  a_rec="$(cat "$HOME/.config/talos/chronos-dir" 2>/dev/null || echo none)"
  { [ "$rc" = 0 ] && [ "$(cat "$CHRONOS_CONFIG")" = "$b_cfg" ] && [ "$(cat "$HOME/.config/chronos/jobs.json")" = "$b_jobs" ] && [ "$a_rec" = "$b_rec" ] \
    && ! grep -q 'chronos-session-start' "$A/.claude/settings.json" && ! grep -Eqsv '^launchctl print(-disabled)? ' "$SB/launchctl.calls"; } \
    && ok "a direct kit call over a Chronos of the owner's ($CASE): no jobs, no hook, no move, config and record as they were" || no "a direct kit call changed the owner's Chronos ($CASE, rc=$rc)" "$(printf '%s' "$out" | tail -4)"
  { <<<"$out" grep -q 'left alone' && <<<"$out" grep -q -- '--reinstall-chronos'; } && ok "...and says it left it alone and how to opt in ($CASE)" || no "no 'left alone' / --reinstall-chronos hint ($CASE)" "$(printf '%s' "$out" | tail -4)"
  out="$(bash "$KIT/install.sh" --agent-dir "$A" --add-to-existing --set-chronos-workspace 2>&1)"; rc=$?
  { [ "$rc" = 2 ] && <<<"$out" grep -q -- '--reinstall-chronos' && [ "$(cat "$CHRONOS_CONFIG")" = "$b_cfg" ]; } \
    && ok "a Chronos-only flag over it exits 2 with the same hint ($CASE)" || no "--set-chronos-workspace over the owner's Chronos was not refused (rc=$rc)" "$(printf '%s' "$out" | tail -3)"
done
# the root installer and the kit decide whose Chronos it is with ONE function (kit/scripts/install-chronos-scope.sh); pin its cases
. "$KIT/scripts/install-chronos-scope.sh"
fresh_home h3f; mkdir -p "$HOME/talos-a/kit" "$HOME/talos-a/apps/chronos" "$HOME/own"; : > "$HOME/talos-a/kit/install.sh"
B="$HOME/talos-b/apps/chronos"; V="$HOME/.local/share/talos/chronos"
r=""; for rec in "" "$B" "$V" "$HOME/talos-a/apps/chronos" "$HOME/gone/apps/chronos" "$HOME/own" "$HOME/own/apps/chronos"; do
  if chronos_record_is_ours "$rec" "$B" "$V"; then r="$r Y"; else r="$r N"; fi
done
[ "$r" = " N Y Y Y N N N" ] && ok "chronos_record_is_ours: empty no; bundled, old clone and another Talos checkout (its kit there) yes; a gone folder and any other folder no" || no "chronos_record_is_ours gave '$r'"
if [ "$SHIPPED" = 1 ]; then
  grep -q 'install-chronos-scope.sh' "$KIT/install.sh" && ok "kit/install.sh uses kit/scripts/install-chronos-scope.sh" || no "kit/install.sh does not use the shared rule"
  skip "the root install.sh uses the shared rule too (there is no root install.sh beside a shipped kit)"
else
  grep -q 'install-chronos-scope.sh' "$KIT/install.sh" && grep -q 'install-chronos-scope.sh' "$KIT/../install.sh" \
    && ok "install.sh and kit/install.sh both use kit/scripts/install-chronos-scope.sh" || no "one of the installers does not use the shared rule"
fi

# ---- 3g. the guard fails closed: a kit without the shared rule next to it leaves an existing Chronos alone
fresh_home h3g; A="$HOME/agent"
bash "$KIT/install.sh" --agent-dir "$A" --no-chronos >/dev/null 2>&1 || no "(setup) 3g agent install failed"
# (a shipped kit's scripts/ is a link into the release, and the rule file removed below must be the copy's own: talos_copy_kit makes
# that one link a real folder and copies every other link as a link, so a link out of the folder is never followed)
mkdir -p "$SB/repo2"; talos_copy_kit "$KIT" "$SB/repo2/kit"
[ "$SHIPPED" = 1 ] || { mkdir -p "$SB/repo2/apps"; cp -R "$KIT/../apps/chronos" "$SB/repo2/apps/chronos"; }   # a shipped kit has no apps/chronos beside it
rm -f "$SB/repo2/kit/scripts/install-chronos-scope.sh"   # no kit/scripts/install-chronos-scope.sh there
mkdir -p "$HOME/.config/chronos"; printf '{"workspace": "/somewhere/else", "notify": ""}\n' > "$CHRONOS_CONFIG"
printf '[{"id": "mine", "enabled": true}]\n' > "$HOME/.config/chronos/jobs.json"; b_jobs="$(cat "$HOME/.config/chronos/jobs.json")"
out="$(bash "$SB/repo2/kit/install.sh" --agent-dir "$A" --add-to-existing 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(cat "$HOME/.config/chronos/jobs.json")" = "$b_jobs" ] && ! grep -q 'chronos-session-start' "$A/.claude/settings.json" && <<<"$out" grep -q 'left alone'; } \
  && ok "without the shared rule beside it the kit fails closed: an existing Chronos is left alone" || no "the kit touched a Chronos with no scope rule to ask (rc=$rc)" "$(printf '%s' "$out" | tail -3)"

# ---- 3h. a move from a checkout under Desktop repoints the hook that points at the runtime COPY launchd ran
if [ "$SHIPPED" = 1 ]; then skip "a move from a Desktop checkout to this clone's apps/chronos (a shipped kit has no apps/chronos to move to)"
elif [ "$(uname -s)" = Linux ]; then skip "a move from a Desktop checkout (macOS only: on Linux Chronos always runs from ~/.local/share/chronos, so the hook already points at the right copy)"
else
fresh_home h3h; A="$HOME/agent"
bash "$KIT/install.sh" --agent-dir "$A" --no-chronos >/dev/null 2>&1 || no "(setup) 3h agent install failed"
RT="$HOME/.local/share/chronos"; mkdir -p "$RT/hooks" "$HOME/Desktop/old-talos/kit" "$HOME/Desktop/old-talos/apps/chronos" "$HOME/.config/chronos" "$HOME/.config/talos"
printf 'print("{}")\n' > "$RT/hooks/chronos-session-start.py"; : > "$HOME/Desktop/old-talos/kit/install.sh"
printf '{"workspace": "%s", "notify": ""}\n' "$A" > "$CHRONOS_CONFIG"; printf '%s\n' "$HOME/Desktop/old-talos/apps/chronos" > "$HOME/.config/talos/chronos-dir"
python3 "$KIT/scripts/talos-jobs.py" hook-add --agent-dir "$A" --chronos-dir "$RT" >/dev/null 2>&1
out="$(bash "$KIT/install.sh" --agent-dir "$A" --add-to-existing --no-load 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && grep -q "$(cd "$KIT/.." && pwd)/apps/chronos/hooks" "$A/.claude/settings.json" && ! grep -q "$RT/hooks" "$A/.claude/settings.json"; } \
  && ok "a hook that points at the runtime copy of a Desktop checkout is repointed on the move" || no "the hook at the old runtime copy was not repointed (rc=$rc)" "$(printf '%s' "$out" | tail -3)"
fi
}

part_refusals(){
# ---- 4. other refusals
fresh_home h3
mkdir -p "$HOME/full"; echo x > "$HOME/full/mine.txt"
bash "$KIT/install.sh" --agent-dir "$HOME/full" --no-chronos >/dev/null 2>&1 && no "installed into a non-empty folder" || ok "refuses a non-empty folder"
bash "$KIT/install.sh" --agent-dir "$KIT/inside" --no-chronos >/dev/null 2>&1 && no "installed inside the kit" || ok "refuses an agent folder inside the kit"
bash "$KIT/install.sh" --agent-dir "$HOME/Google Drive/agent" --no-chronos >/dev/null 2>&1 && no "installed into a Google Drive path" || ok "refuses a cloud-synced path"
mkdir -p "$HOME/Documents"
bash "$KIT/install.sh" --agent-dir "$HOME/Documents/agent" --chronos-path "$STUB" --no-load >/dev/null 2>&1 && no "installed into ~/Documents with Chronos on" || ok "refuses ~/Documents when Chronos is on (macOS privacy rules)"
out="$(bash "$KIT/install.sh" --agent-dir "$HOME/Documents/agent" --no-chronos 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ -e "$HOME/Documents/agent/BOOTSTRAP.md" ]; } && ok "allows ~/Documents with --no-chronos" || no "--no-chronos in ~/Documents failed"
{ <<<"$out" grep -q 'WARNING: this folder is inside a macOS-protected folder' && <<<"$out" grep -q 'would like to access files in your Desktop folder' && <<<"$out" grep -q '~/agent'; } \
  && ok "an agent folder inside ~/Documents WARNS about the macOS access prompt and recommends ~/agent" || no "no protected-folder warning" "$(printf '%s' "$out" | grep -i -A2 warning)"
for pf in Desktop Downloads; do
  mkdir -p "$HOME/$pf"; fresh_h="$HOME/$pf/agent-$pf"
  out="$(bash "$KIT/install.sh" --agent-dir "$fresh_h" --chronos-path "$STUB" --no-load --allow-protected-folder 2>&1)"; rc=$?
  { [ "$rc" = 0 ] && <<<"$out" grep -q 'WARNING: this folder is inside a macOS-protected folder'; } && ok "--allow-protected-folder under ~/$pf installs and WARNS" || no "no warning under ~/$pf (rc=$rc)"
done
out="$(bash "$KIT/install.sh" --agent-dir "$HOME/Documents/dry-agent" --no-chronos --dry-run 2>&1)"
<<<"$out" grep -q 'WARNING: this folder is inside a macOS-protected folder' && ok "--dry-run shows the protected-folder warning too" || no "dry-run hides the protected-folder warning"
out="$(bash "$KIT/install.sh" --agent-dir "$HOME/agent-ok" --no-chronos 2>&1)"
<<<"$out" grep -qi 'macOS-protected' && no "a normal folder got the protected-folder warning" || ok "no protected-folder warning for a folder outside Desktop, Documents and Downloads"
bash "$KIT/install.sh" --agent-dir "$HOME/x" --notify carrier-pigeon >/dev/null 2>&1 && no "accepted --notify carrier-pigeon" || ok "rejects an unknown --notify"

# ---- 5. --no-chronos installs the agent and nothing else
fresh_home h4
bash "$KIT/install.sh" --agent-dir "$HOME/agent" --no-chronos >/dev/null 2>&1; rc=$?
{ [ "$rc" = 0 ] && [ -e "$HOME/agent/BOOTSTRAP.md" ] && [ ! -e "$HOME/.config" ] && [ ! -e "$HOME/.chronos" ] && [ ! -e "$TALOS_VENDOR_DIR/chronos" ] \
  && [ -e "$TALOS_VENDOR_DIR/kit/current/talos-kit/.claude-plugin/plugin.json" ]; } \
  && ok "--no-chronos: agent installed with its plugin release, no Chronos config, no jobs, no clone" || no "--no-chronos left Chronos traces, lacks the release, or failed (rc=$rc)"
}

part_bundled(){
# ---- 6. Chronos comes from this repository (apps/chronos): nothing is cloned, and the old clone flags are gone
fresh_home h5
if [ "$SHIPPED" = 1 ]; then
  skip "with no --chronos-path the kit uses this repository's apps/chronos (a shipped kit has none beside it; the shipped-form cases follow)"
else
out="$(bash "$KIT/install.sh" --agent-dir "$HOME/agent" --no-load 2>&1)"; rc=$?
rec="$(cat "${XDG_CONFIG_HOME:-$HOME/.config}/talos/chronos-dir" 2>/dev/null)"
{ [ "$rc" = 0 ] && [ "$rec" = "$(cd "$KIT/.." && pwd)/apps/chronos" ] && [ ! -e "$TALOS_VENDOR_DIR/chronos" ] && ! <<<"$out" grep -qiE 'cloning|git clone'; } \
  && ok "with no --chronos-path the kit uses this repository's apps/chronos and clones nothing" || no "the bundled Chronos was not used (rc=$rc record=$rec)" "$(printf '%s' "$out" | tail -4)"
fi
if [ "$SHIPPED" = 1 ]; then
  # the shipped form: whose Chronos it is is decided first; then Talos's own complete folder is used in place; otherwise one plain message, before anything is written
  fresh_home h5c
  out="$(bash "$KIT/install.sh" --agent-dir "$HOME/agent" --no-load 2>&1)"; rc=$?
  { [ "$rc" = 1 ] && <<<"$out" grep -q 'no Chronos beside it' && <<<"$out" grep -q -- '--no-chronos' && <<<"$out" grep -q 'Nothing was changed' \
    && [ ! -e "$HOME/agent" ] && [ ! -e "$HOME/.config" ] && [ ! -e "$TALOS_VENDOR_DIR" ]; } \
    && ok "a shipped kit with no Chronos to use stops with one plain message and writes and copies nothing" || no "no-Chronos shipped kit did not stop cleanly (rc=$rc)" "$(printf '%s' "$out" | tail -3)"
  fresh_home h5g; A="$HOME/agent"
  mkdir -p "$HOME/gone-clone/kit" "$HOME/.config/chronos" "$HOME/.config/talos"; : > "$HOME/gone-clone/kit/install.sh"
  printf '{"workspace": "%s", "notify": ""}\n' "$A" > "$CHRONOS_CONFIG"; printf '%s\n' "$HOME/gone-clone/apps/chronos" > "$HOME/.config/talos/chronos-dir"
  b_cfg="$(cat "$CHRONOS_CONFIG")"
  out="$(bash "$KIT/install.sh" --agent-dir "$A" --no-load 2>&1)"; rc=$?
  { [ "$rc" = 1 ] && <<<"$out" grep -q 'no Chronos beside it' && [ ! -e "$A" ] && [ "$(cat "$CHRONOS_CONFIG")" = "$b_cfg" ] && [ ! -e "$SB/launchctl.calls" ]; } \
    && ok "...so does Talos's own Chronos whose recorded folder is gone: never a move to a folder that is not there" || no "a gone recorded folder was not refused cleanly (rc=$rc)" "$(printf '%s' "$out" | tail -3)"
  fresh_home h5b; A="$HOME/agent"
  bash "$KIT/install.sh" --agent-dir "$A" --no-chronos >/dev/null 2>&1 || no "(setup) h5b agent install failed"
  mkdir -p "$HOME/clone-x/kit" "$HOME/clone-x/apps" "$HOME/.config/chronos" "$HOME/.config/talos"; : > "$HOME/clone-x/kit/install.sh"; talos_fake_chronos "$HOME/clone-x/apps/chronos"
  # (on Linux an installed Chronos runs from its copy in ~/.local/share/chronos, which its installer made when it ran before)
  [ "$(uname -s)" != Linux ] || { mkdir -p "$HOME/.local/share"; cp -R "$HOME/clone-x/apps/chronos" "$HOME/.local/share/chronos"; }
  printf '{"workspace": "%s", "notify": ""}\n' "$A" > "$CHRONOS_CONFIG"; printf '%s\n' "$HOME/clone-x/apps/chronos" > "$HOME/.config/talos/chronos-dir"
  # (on a Mac a complete Chronos has its timer's file too: without it the installer puts the timer back, which is another case)
  [ "$(uname -s)" != Darwin ] || : > "$CHRONOS_LAUNCHAGENTS_DIR/io.github.chronos.tick.plist"
  out="$(bash "$KIT/install.sh" --agent-dir "$A" --add-to-existing 2>&1)"; rc=$?
  b_jobs="$(cat "$HOME/.config/chronos/jobs.json" 2>/dev/null)"; b_set="$(cat "$A/.claude/settings.json")"
  out2="$(bash "$KIT/install.sh" --agent-dir "$A" --add-to-existing 2>&1)"; rc2=$?
  { [ "$rc" = 0 ] && [ "$rc2" = 0 ] && [ "$(cat "$HOME/.config/talos/chronos-dir")" = "$HOME/clone-x/apps/chronos" ] && [ ! -e "$HOME/.chronos/fake-install.log" ] \
    && <<<"$b_jobs" grep -q 'talos-' && [ "$(cat "$HOME/.config/chronos/jobs.json")" = "$b_jobs" ] && [ "$(cat "$A/.claude/settings.json")" = "$b_set" ] \
    && [ "$(grep -c 'chronos-session-start' "$A/.claude/settings.json")" = 1 ] && [ ! -e "$SB/launchctl.calls" ]; } \
    && ok "Talos's own Chronos with its folder complete is used where it is: no move, jobs and hook added once and the same on a rerun" || no "own complete Chronos not used in place (rc=$rc/$rc2)" "$(printf '%s' "$out" | tail -4)"
fi
fresh_home h7
for gone in --chronos-repo --chronos-ref; do
  bash "$KIT/install.sh" --agent-dir "$HOME/agent" "$gone" x --no-load --dry-run >/dev/null 2>&1; rc=$?
  [ "$rc" = 2 ] && ok "$gone is gone (Chronos is no longer cloned): refused as an unknown option" || no "$gone was accepted (rc=$rc)"
done

# ---- 4b. a nonexistent parent folder is a hard error, never the filesystem root (A3)
fresh_home h3b
out="$(bash "$KIT/install.sh" --agent-dir "$HOME/no/such/parent/agent" --no-chronos 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && [ ! -e "$HOME/no" ] && [ ! -e /agent ] && <<<"$out" grep -q 'parent folder'; } \
  && ok "a missing parent folder is refused with a clear message and creates nothing" || no "missing parent not handled (rc=$rc)" "$(printf '%s' "$out" | tail -2)"

# ---- 5b. the kit's test fixtures are not copied into the agent folder (A9)
fresh_home h4b
bash "$KIT/install.sh" --agent-dir "$HOME/agent" --no-chronos >/dev/null 2>&1
{ [ ! -e "$HOME/agent/scripts/fixtures" ] && [ -e "$HOME/agent/scripts/verify-install.sh" ]; } \
  && ok "scripts/fixtures (a fake Chronos installer) is not copied into the agent folder" || no "fixtures leaked into the agent folder"

# ---- 5c. an existing Chronos with a DIFFERENT workspace is warned about, and --set-chronos-workspace fixes it (A7)
fresh_home h4c; mkdir -p "$HOME/.config/chronos" "$HOME/other-ws"
printf '{\n "workspace": "%s",\n "jobs_file": "~/.config/chronos/jobs.json",\n "jobs_dir": "~/.config/chronos/jobs",\n "notify": ""\n}\n' "$HOME/other-ws" > "$CHRONOS_CONFIG"
echo "[]" > "$HOME/.config/chronos/jobs.json"; chmod 600 "$CHRONOS_CONFIG"
out="$(bash "$KIT/install.sh" --agent-dir "$HOME/agent" --chronos-path "$STUB" --no-load 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && <<<"$out" grep -q 'WARNING: Chronos.s workspace' && grep -q "other-ws" "$CHRONOS_CONFIG"; } \
  && ok "a different Chronos workspace is warned about and left alone by default" || no "workspace mismatch not warned (rc=$rc)" "$(printf '%s' "$out" | grep -i workspace | head -2)"
fresh_home h4d; mkdir -p "$HOME/.config/chronos" "$HOME/other-ws"
printf '{\n "workspace": "%s",\n "jobs_file": "~/.config/chronos/jobs.json",\n "jobs_dir": "~/.config/chronos/jobs",\n "notify": ""\n}\n' "$HOME/other-ws" > "$CHRONOS_CONFIG"
echo "[]" > "$HOME/.config/chronos/jobs.json"; chmod 600 "$CHRONOS_CONFIG"
out="$(bash "$KIT/install.sh" --agent-dir "$HOME/agent" --chronos-path "$STUB" --no-load --set-chronos-workspace 2>&1)"; rc=$?
mode="$(stat -c %a "$CHRONOS_CONFIG" 2>/dev/null || stat -f %Lp "$CHRONOS_CONFIG")"
python3 -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1]))["workspace"]==sys.argv[2] else 1)' "$CHRONOS_CONFIG" "$HOME/agent" \
  && [ "$mode" = 600 ] && [ "$rc" = 0 ] && ok "--set-chronos-workspace repoints it atomically and keeps the file mode" || no "--set-chronos-workspace failed (rc=$rc mode=$mode)"
}

part_memory(){
# ---- 6b. --with-memory-search: the dry-run prints the plan and creates nothing; with no Python 3.10+ the install still succeeds (C3)
fresh_home h6b
out="$(bash "$KIT/install.sh" --agent-dir "$HOME/agent" --chronos-path "$STUB" --with-memory-search --embed-model small --dry-run 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && <<<"$out" grep -q 'bge-small-en-v1.5' && <<<"$out" grep -q 'fastembed==' && <<<"$out" grep -q 'talos-memory-index' \
  && [ ! -e "$HOME/agent" ] && [ ! -e "$HOME/.local" ] && [ ! -e "$HOME/.config" ]; } \
  && ok "--with-memory-search --dry-run prints the venv, pinned packages, model, index and job, and creates nothing" || no "memory-search dry-run wrong (rc=$rc)" "$(printf '%s' "$out" | tail -8)"
bash "$KIT/install.sh" --agent-dir "$HOME/agent" --with-memory-search --embed-model huge --dry-run >/dev/null 2>&1 && no "accepted --embed-model huge" || ok "rejects an unknown --embed-model"
# --reranker-auto (the root installer's default): the reranker step, skipped with one line under 3 GiB; --with-reranker beats it
fresh_home h6c
out="$(TALOS_MEM_BYTES=$((8*1024*1024*1024)) bash "$KIT/install.sh" --agent-dir "$HOME/agent" --no-chronos --with-memory-search --reranker-auto --dry-run 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && <<<"$out" grep -q 'Reranker model' && <<<"$out" grep -q 'Dry run: nothing was downloaded' && [ ! -e "$HOME/agent" ] && [ ! -e "$HOME/.local" ]; }   && ok "--reranker-auto --dry-run shows the reranker step and creates nothing" || no "reranker-auto dry-run wrong (rc=$rc)" "$(printf '%s' "$out" | tail -6)"
out="$(TALOS_MEM_BYTES=$((2*1024*1024*1024)) bash "$KIT/install.sh" --agent-dir "$HOME/agent" --no-chronos --with-memory-search --reranker-auto --dry-run 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && <<<"$out" grep -q 'would be skipped' && ! <<<"$out" grep -q 'Dry run: nothing was downloaded'; }   && ok "--reranker-auto --dry-run on 2 GiB says the reranker would be skipped" || no "reranker-auto 2 GiB dry-run wrong (rc=$rc)" "$(printf '%s' "$out" | tail -6)"
out="$(TALOS_MEM_BYTES=$((2*1024*1024*1024)) bash "$KIT/install.sh" --agent-dir "$HOME/agent" --no-chronos --with-memory-search --reranker-auto --with-reranker --dry-run 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && <<<"$out" grep -q 'Dry run: nothing was downloaded' && ! <<<"$out" grep -q 'would be skipped'; }   && ok "--with-reranker --reranker-auto together behave as --with-reranker (explicit wins)" || no "explicit did not win (rc=$rc)" "$(printf '%s' "$out" | tail -6)"
# A system python3 of 3.10+ in /usr/bin (most Linux) cannot be hidden from the installer, so the fallback cannot be reached there
if /usr/bin/python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
  echo "skip no-python fallback: /usr/bin/python3 is 3.10 or newer"
else
  fresh_home h6c
  out="$(PATH="$HOME/bin:/usr/bin:/bin" bash "$KIT/install.sh" --agent-dir "$HOME/agent" --chronos-path "$STUB" --no-load --with-memory-search 2>&1)"; rc=$?
  { [ "$rc" = 0 ] && <<<"$out" grep -q 'NONE FOUND' && <<<"$out" grep -q 'NOT enabled' && [ -e "$HOME/agent/BOOTSTRAP.md" ] && [ ! -e "$HOME/.local/share/talos/venv" ] \
    && <<<"$out" grep -q 'brew install uv && bash .*scripts/memory/setup.sh' && <<<"$out" grep -q 'astral.sh/uv/install.sh'; } \
    && ok "with no Python 3.10+ (and no uv) the install still succeeds, says so, and builds no venv" || no "no-python fallback wrong (rc=$rc)" "$(printf '%s' "$out" | tail -6)"
fi

# ---- 6c2. Python discovery sees a newer python3.14 (Homebrew's current default) and a plain python3 that is 3.10+
fresh_home h6c2; mkdir -p "$HOME/pybin"
# The wrapper must point at a REAL 3.10+ interpreter. Under the system python3 (3.9) `command -v python3` is not one, so look for any 3.10+ and skip when the machine has none.
_py10=""; for _c in python3.14 python3.13 python3.12 python3.11 python3.10 python3; do
  # type -P, not command -v: the sourced _talos_py.sh defines a python3() function, which command -v names instead of a file
  _p="$(type -P "$_c" 2>/dev/null || true)"; [ -n "$_p" ] || continue
  "$_p" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null && { _py10="$_p"; break; }
done
# The check needs python3.14 to be the ONLY 3.10+ on its PATH, and that PATH keeps /usr/bin and /bin for the tools setup.sh
# runs. A system whose /usr/bin already has a 3.10+ (most Linux) would rightly be found first, so it proves nothing there.
_sys10=""; for _p in /usr/bin/python3* /bin/python3*; do
  case "$_p" in *-config) continue ;; esac
  [ -x "$_p" ] && "$_p" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null && { _sys10="$_p"; break; }
done
if [ -n "$_sys10" ]; then
  echo "  skip setup.sh python3.14 discovery ($_sys10 is already a Python 3.10+, so python3.14 cannot be the only one on PATH)"
elif [ -n "$_py10" ]; then
  printf '#!/bin/bash\nexec %s "$@"\n' "$_py10" > "$HOME/pybin/python3.14"; chmod +x "$HOME/pybin/python3.14"
  out="$(PATH="$HOME/pybin:/usr/bin:/bin" bash "$KIT/scripts/memory/setup.sh" --dry-run 2>&1)"
  <<<"$out" grep -q "python:  *$HOME/pybin/python3.14" && ok "setup.sh finds a python3.14 when it is the only 3.10+ on PATH" || no "python3.14 not found" "$(printf '%s' "$out" | grep python:)"
else
  echo "  skip setup.sh python3.14 discovery (no Python 3.10+ on this machine to wrap)"
fi

# ---- 6d. --with-vault: a private vault, validated first, never inside the agent or on synced storage (S2)
fresh_home h6d
out="$(bash "$KIT/install.sh" --agent-dir "$HOME/agent" --no-chronos --with-vault "$HOME/private-vault" --dry-run 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && <<<"$out" grep -q 'private-vault' && [ ! -e "$HOME/private-vault" ] && [ ! -e "$HOME/agent" ]; } && ok "--with-vault --dry-run prints the plan and creates nothing" || no "vault dry-run wrong (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
out="$(bash "$KIT/install.sh" --agent-dir "$HOME/agent" --no-chronos --with-vault "$HOME/private-vault" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ -f "$HOME/private-vault/CLAUDE.md" ] && [ -f "$HOME/private-vault/_guard-terms.txt" ] && [ ! -e "$HOME/private-vault/_guard-terms.txt.example" ] \
  && [ "$(cat "$XDG_CONFIG_HOME/talos/vault-dir")" = "$HOME/private-vault" ] && <<<"$out" grep -q '## Personal vault'; } \
  && ok "--with-vault copies the vault template, records its path, and prints the block to add to CLAUDE.md" || no "vault install wrong (rc=$rc)" "$(printf '%s' "$out" | tail -5)"
mode="$(stat -c %a "$HOME/private-vault" 2>/dev/null || stat -f %Lp "$HOME/private-vault")"; [ "$mode" = 700 ] && ok "the vault folder is mode 700" || no "vault mode is $mode"
grep -v '^#' "$HOME/private-vault/_guard-terms.txt" | grep -q '[a-z]' && no "the shipped guard-terms file contains terms" || ok "the vault's guard-terms file ships with comments only, no terms"
fresh_home h6e
bash "$KIT/install.sh" --agent-dir "$HOME/agent" --no-chronos --with-vault "$HOME/agent/vault" >/dev/null 2>&1 && no "vault allowed inside the agent folder" || ok "--with-vault inside the agent folder is refused"
bash "$KIT/install.sh" --agent-dir "$HOME/agent2" --no-chronos --with-vault "$HOME/Google Drive/vault" >/dev/null 2>&1 && no "vault allowed on synced storage" || ok "--with-vault on synced storage is refused"
mkdir -p "$HOME/occupied"; echo x > "$HOME/occupied/f"; bash "$KIT/install.sh" --agent-dir "$HOME/agent3" --no-chronos --with-vault "$HOME/occupied" >/dev/null 2>&1 && no "vault allowed into a non-empty folder" || ok "--with-vault into a non-empty folder is refused"
[ ! -e "$HOME/agent2" ] && [ ! -e "$HOME/agent3" ] && ok "a refused vault leaves no half-installed agent behind" || no "agent folder created despite a refused vault"
mkdir -p "$HOME/Documents"; bash "$KIT/install.sh" --agent-dir "$HOME/agent4" --no-chronos --with-vault "$HOME/Documents/vault" >/dev/null 2>&1 && no "vault allowed under ~/Documents" || ok "--with-vault under ~/Documents (iCloud may sync it) is refused"
}

part_uv(){
# ---- 6c1. memory/setup.sh on a Mac with no Python 3.10+ fetches a pinned uv into a Talos-owned folder (no network here: a fake curl,
#      or a tarball the test hands in, which setup.sh takes only from inside the test sandbox)
# The fake uv: `venv` makes a fake venv whose `python -m pip` works only if --seed was passed; `pip` and everything else
# is logged and fails, so a run stops right after the step under test.
if /usr/bin/python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
  echo "skip uv fetch: /usr/bin/python3 is 3.10 or newer"
  SKIPS=$((SKIPS + 1))
else
  uvfetch_home(){ # $1 = name; $2 = uname -s answer; a fake curl, uname and sysctl first on PATH, and no uv anywhere
    fresh_home "$1"; export FAKE_UNAME_S="$2" FAKE_UNAME_M=arm64 FAKE_SYSCTL=1 FAKE_CURL_RC=0 FAKE_TARBALL="$SB/uv-fake.tar.gz"; rm -rf "${SB:?}/tmp"; mkdir -p "$SB/tmp"
    printf '#!/bin/bash\necho "curl $*" >> "%s/curl.calls"\n[ "$FAKE_CURL_RC" = 0 ] || exit "$FAKE_CURL_RC"\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && { cp "$FAKE_TARBALL" "$2"; exit 0; }; shift; done\nexit 2\n' "$HOME" > "$HOME/bin/curl"
    printf '#!/bin/bash\ncase "$1" in -s) echo "$FAKE_UNAME_S" ;; -m) echo "$FAKE_UNAME_M" ;; *) exec /usr/bin/uname "$@" ;; esac\n' > "$HOME/bin/uname"
    printf '#!/bin/bash\n[ "$2" = hw.optional.arm64 ] && { echo "$FAKE_SYSCTL"; exit 0; }\nexec /usr/sbin/sysctl "$@"\n' > "$HOME/bin/sysctl"
    chmod +x "$HOME/bin/curl" "$HOME/bin/uname" "$HOME/bin/sysctl"
  }
  uvfetch_env(){ PATH="$HOME/bin:/usr/bin:/bin" TMPDIR="$SB/tmp" env -u TALOS_MEMSEARCH_NO_UV_FETCH "$@"; }
  uvfetch_run(){ uvfetch_env "$@" bash "$KIT/scripts/memory/setup.sh" --agent-dir "$KIT" --no-index --no-job 2>&1; }
  UVD=".local/share/talos/uv/0.13.8"
  mkdir -p "$SB/uvpack/uv-aarch64-apple-darwin"
  cat > "$SB/uvpack/uv-aarch64-apple-darwin/uv" <<'FAKEUV'
#!/bin/bash
echo "uv $*" >> "$HOME/uv.calls"
case "$1" in
  --version) echo "uv 0.13.8 (3d97a6aad 2026-11-12 aarch64-apple-darwin)"; exit 0 ;;  # the real uv's format
  venv) seed=0; for a in "$@"; do [ "$a" = --seed ] && seed=1; last="$a"; done
        mkdir -p "$last/bin"; [ "$seed" = 1 ] && : > "$last/.seeded"
        printf '#!/bin/bash\ncase "$1 $2" in "-m pip") [ -f "$(dirname "$0")/../.seeded" ] && exit 0; echo "No module named pip" >&2; exit 1 ;; esac\nexit 0\n' > "$last/bin/python"
        chmod +x "$last/bin/python"; exit 0 ;;
esac
exit 1
FAKEUV
  cp "$SB/uvpack/uv-aarch64-apple-darwin/uv" "$SB/uvpack/uv-aarch64-apple-darwin/uvx"
  ( cd "$SB/uvpack" && tar -czf "$SB/uv-fake.tar.gz" uv-aarch64-apple-darwin )
  GOODSUM="$(shasum -a 256 "$SB/uv-fake.tar.gz" | awk '{print $1}')"
  OVR=(TALOS_UV_TEST_TARBALL="$SB/uv-fake.tar.gz" TALOS_UV_TEST_SHA256="$GOODSUM")
  tmpclean(){ [ -z "$(ls -A "$SB/tmp")" ]; }
  # the two pinned checksums are read out of setup.sh and compared with the published values (a typo fails here)
  pin_a="$(grep -o 'aarch64-apple-darwin.tar.gz; sum=[0-9a-f]*' "$KIT/scripts/memory/setup.sh" | sed 's/.*sum=//')"
  pin_x="$(grep -o 'x86_64-apple-darwin.tar.gz; sum=[0-9a-f]*' "$KIT/scripts/memory/setup.sh" | sed 's/.*sum=//')"
  { [ "$pin_a" = 6b71028a6b904f2ae3340ef52e595512de807d06c0a20eaef2f692581b246558 ] && [ "$pin_x" = a04c2ffeac28b2003a2c13caf538ab425fcd7def3e4a41571f4a8fb370a66af3 ]; } \
    && ok "the pinned uv 0.13.8 checksums in setup.sh equal the published ones" || no "pinned checksums differ" "aarch64=$pin_a x86_64=$pin_x"
  # a) the fetch works: uv and uvx land in the Talos-owned folder (never ~/.local/bin, never PATH), venv made with --seed
  uvfetch_home h6c3a Darwin
  out="$(uvfetch_run "${OVR[@]}")"; rc=$?
  { [ -x "$HOME/$UVD/uv" ] && [ -x "$HOME/$UVD/uvx" ] && [ ! -e "$HOME/.local/bin" ] && <<<"$out" grep -q "uv 0.13.8 fetched into $HOME/$UVD" && <<<"$out" grep -q 'about 30 MB' \
    && grep -q '^uv venv --quiet --seed' "$HOME/uv.calls" && [ ! -e "$HOME/curl.calls" ] && tmpclean && [ "$rc" = 1 ]; } \
    && ok "no Python 3.10+ on a Mac: setup.sh fetches uv into its own folder, calls it by full path, makes the venv with --seed" || no "uv fetch wrong (rc=$rc)" "$(printf '%s' "$out" | tail -5)"
  # b) a checksum that differs: nothing kept, no temp folder, the Python 3.10 message, exit 3
  uvfetch_home h6c3b Darwin
  out="$(uvfetch_run TALOS_UV_TEST_TARBALL="$SB/uv-fake.tar.gz" TALOS_UV_TEST_SHA256=0000000000000000000000000000000000000000000000000000000000000000)"; rc=$?
  { [ "$rc" = 3 ] && [ ! -e "$HOME/.local" ] && tmpclean && <<<"$out" grep -q 'did not match its published checksum: not used' && <<<"$out" grep -q 'Semantic search needs Python 3.10 or newer' && <<<"$out" grep -q 'brew install uv'; } \
    && ok "a uv with the wrong checksum is not kept (no uv, no folder, no temp): the mismatch line, the Python 3.10 message, exit 3" || no "checksum mismatch handled wrong (rc=$rc)" "$(printf '%s' "$out" | tail -6)"
  # c) the download fails (a blocked network): the real path, curl asked for the pinned https URL with the protocol limits
  uvfetch_home h6c3c Darwin; export FAKE_CURL_RC=7
  out="$(uvfetch_run)"; rc=$?
  { [ "$rc" = 3 ] && [ ! -e "$HOME/.local" ] && tmpclean && <<<"$out" grep -q 'could not download uv (network?)' && <<<"$out" grep -q 'Semantic search needs Python 3.10 or newer' \
    && grep -q "proto =https --proto-redir =https --connect-timeout 20 --max-time 180 .*https://github.com/astral-sh/uv/releases/download/0.13.8/uv-aarch64-apple-darwin.tar.gz" "$HOME/curl.calls"; } \
    && ok "a failed uv download says so, then the Python 3.10 message, exit 3, no temp folder; curl is https-only with timeouts" || no "download failure handled wrong (rc=$rc)" "$(printf '%s' "$out" | tail -6)"
  # d) off a Mac nothing is fetched
  uvfetch_home h6c3d Linux
  out="$(uvfetch_run "${OVR[@]}")"; rc=$?
  { [ "$rc" = 3 ] && [ ! -e "$HOME/curl.calls" ] && [ ! -e "$HOME/.local" ] && <<<"$out" grep -q 'Semantic search needs Python 3.10 or newer'; } \
    && ok "off a Mac (Linux) no uv is fetched: exit 3 as before" || no "Linux fetched or exit changed (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
  # e) the switch and the flag turn the fetch off on a Mac
  uvfetch_home h6c3e Darwin
  out="$(uvfetch_run "${OVR[@]}" TALOS_MEMSEARCH_NO_UV_FETCH=1)"; rc=$?
  { [ "$rc" = 3 ] && [ ! -e "$HOME/curl.calls" ] && [ ! -e "$HOME/.local" ]; } && ok "TALOS_MEMSEARCH_NO_UV_FETCH=1 on a Mac: no fetch, exit 3" || no "env switch ignored (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
  out="$(uvfetch_env "${OVR[@]}" bash "$KIT/scripts/memory/setup.sh" --agent-dir "$KIT" --no-uv-fetch 2>&1)"; rc=$?
  { [ "$rc" = 3 ] && [ ! -e "$HOME/.local" ]; } && ok "--no-uv-fetch on a Mac: no fetch, exit 3" || no "--no-uv-fetch ignored (rc=$rc)"
  # f) a user's own ~/.local/bin/uv is neither used nor touched (it is not on PATH here); the Talos-owned one is fetched
  uvfetch_home h6c3f Darwin; mkdir -p "$HOME/.local/bin"; printf '#!/bin/bash\necho "mine $*" >> "$HOME/uv.calls"\nexit 1\n' > "$HOME/.local/bin/uv"; chmod +x "$HOME/.local/bin/uv"
  before="$(cksum < "$HOME/.local/bin/uv")"
  out="$(uvfetch_run "${OVR[@]}")"; rc=$?
  { [ "$(cksum < "$HOME/.local/bin/uv")" = "$before" ] && [ -x "$HOME/$UVD/uv" ] && ! grep -q '^mine' "$HOME/uv.calls"; } \
    && ok "a uv in ~/.local/bin is left alone and not trusted: setup.sh fetches its own" || no "~/.local/bin/uv used or changed (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
  # g) a Talos-owned uv that is broken (its version check fails) is replaced; a good one is used with no download
  uvfetch_home h6c3g Darwin; mkdir -p "$HOME/$UVD"; printf '#!/bin/bash\nexit 1\n' > "$HOME/$UVD/uv"; chmod +x "$HOME/$UVD/uv"
  out="$(uvfetch_run "${OVR[@]}")"; rc=$?
  { case "$("$HOME/$UVD/uv" --version)" in "uv 0.13.8 "*) true ;; *) false ;; esac && <<<"$out" grep -q 'fetched into'; } && ok "a broken Talos-owned uv is removed and fetched again" || no "broken uv kept (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
  rm -rf "${HOME:?}/.local/share/talos/venv"   # so this run builds the venv again, with the uv already there
  out="$(uvfetch_run "${OVR[@]}")"; rc=$?
  { ! <<<"$out" grep -q 'fetched into' && [ ! -e "$HOME/curl.calls" ] && [ "$(grep -c '^uv venv' "$HOME/uv.calls")" = 2 ]; } && ok "a good Talos-owned uv is used as is (no second fetch)" || no "good uv refetched (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
  # h) --dry-run: no download, the plan says what it would do
  uvfetch_home h6c3h Darwin
  out="$(uvfetch_env bash "$KIT/scripts/memory/setup.sh" --agent-dir "$KIT" --dry-run 2>&1)"; rc=$?
  { [ "$rc" = 0 ] && [ ! -e "$HOME/curl.calls" ] && [ ! -e "$HOME/.local" ] && <<<"$out" grep -q "would fetch uv 0.13.8 into $HOME/$UVD"; } \
    && ok "--dry-run says it would fetch uv 0.13.8 and downloads nothing" || no "dry-run fetch plan wrong (rc=$rc)" "$(printf '%s' "$out" | grep python:)"
  # i) the test override is honoured ONLY inside the sandbox: with no sandbox variable, or a tarball outside it, the real
  #    download runs, and the pinned sum rejects the fake
  uvfetch_home h6c3i Darwin
  out="$(uvfetch_run "${OVR[@]}" TALOS_TEST_SANDBOX=)"; rc=$?
  { [ "$rc" = 3 ] && [ ! -e "$HOME/.local" ] && tmpclean && [ -e "$HOME/curl.calls" ] && <<<"$out" grep -q 'did not match its published checksum'; } \
    && ok "the test tarball is ignored without the sandbox variable: the real download runs and its pinned sum rejects the fake" || no "override honoured outside a sandbox (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
  OUTSIDE="$(mktemp -d)"; cp "$SB/uv-fake.tar.gz" "$OUTSIDE/"
  uvfetch_home h6c3j Darwin
  out="$(uvfetch_run TALOS_UV_TEST_TARBALL="$OUTSIDE/uv-fake.tar.gz" TALOS_UV_TEST_SHA256="$GOODSUM")"; rc=$?
  { [ "$rc" = 3 ] && [ ! -e "$HOME/.local" ] && [ -e "$HOME/curl.calls" ]; } && ok "a test tarball outside the sandbox is ignored" || no "outside tarball honoured (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
  # a link inside the sandbox pointing at that outside tarball, and a sandbox folder that does not exist, are ignored too
  ln -s "$OUTSIDE/uv-fake.tar.gz" "$SB/uv-link.tar.gz"
  uvfetch_home h6c3j2 Darwin
  out="$(uvfetch_run TALOS_UV_TEST_TARBALL="$SB/uv-link.tar.gz" TALOS_UV_TEST_SHA256="$GOODSUM")"; rc=$?
  { [ "$rc" = 3 ] && [ -e "$HOME/curl.calls" ]; } && ok "a test tarball that is a link (to outside the sandbox) is ignored" || no "linked tarball honoured (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
  rm -f "$SB/uv-link.tar.gz"
  uvfetch_home h6c3j3 Darwin
  out="$(uvfetch_run TALOS_UV_TEST_TARBALL="$OUTSIDE/uv-fake.tar.gz" TALOS_UV_TEST_SHA256="$GOODSUM" TALOS_TEST_SANDBOX=/nonexistent-talos-sandbox)"; rc=$?
  { [ "$rc" = 3 ] && [ -e "$HOME/curl.calls" ]; } && ok "a sandbox folder that does not exist widens nothing: the tarball is ignored" || no "missing sandbox widened the override (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
  rm -rf "${OUTSIDE:?}"
  uvfetch_home h6c3k Darwin
  out="$(uvfetch_run)"; rc=$?
  { [ "$rc" = 3 ] && [ ! -e "$HOME/.local" ] && tmpclean && <<<"$out" grep -q 'did not match its published checksum'; } \
    && ok "with no override the pinned sum rejects a fake tarball" || no "fake tarball accepted with no override (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
  # j) the architecture: x86_64 asks for the x86_64 asset; Rosetta (x86_64 shell on Apple silicon) asks for the native one
  uvfetch_home h6c3l Darwin; export FAKE_CURL_RC=7 FAKE_UNAME_M=x86_64 FAKE_SYSCTL=0
  out="$(uvfetch_run)"; grep -q 'releases/download/0.13.8/uv-x86_64-apple-darwin.tar.gz' "$HOME/curl.calls" && ok "an Intel Mac asks for the x86_64 uv" || no "x86_64 URL not requested" "$(cat "$HOME/curl.calls" 2>/dev/null)"
  uvfetch_home h6c3m Darwin; export FAKE_CURL_RC=7 FAKE_UNAME_M=x86_64 FAKE_SYSCTL=1
  out="$(uvfetch_run)"; grep -q 'releases/download/0.13.8/uv-aarch64-apple-darwin.tar.gz' "$HOME/curl.calls" && ok "Rosetta (uname says x86_64, hw.optional.arm64 is 1) asks for the aarch64 uv" || no "Rosetta URL wrong" "$(cat "$HOME/curl.calls" 2>/dev/null)"
  # k) a tarball without uv, and one that is not a tarball: both are refused, nothing kept, no temp folder
  mkdir -p "$SB/uvpack2/uv-aarch64-apple-darwin"; cp "$SB/uvpack/uv-aarch64-apple-darwin/uvx" "$SB/uvpack2/uv-aarch64-apple-darwin/uvx"
  ( cd "$SB/uvpack2" && tar -czf "$SB/uv-nouv.tar.gz" uv-aarch64-apple-darwin ); printf 'not a tarball' > "$SB/uv-junk.tar.gz"
  for bad in uv-nouv uv-junk; do
    uvfetch_home "h6c3-$bad" Darwin; sum="$(shasum -a 256 "$SB/$bad.tar.gz" | awk '{print $1}')"
    out="$(uvfetch_run TALOS_UV_TEST_TARBALL="$SB/$bad.tar.gz" TALOS_UV_TEST_SHA256="$sum")"; rc=$?
    { [ "$rc" = 3 ] && [ ! -e "$HOME/.local" ] && tmpclean && <<<"$out" grep -q 'could not be unpacked: not used'; } \
      && ok "$bad: a tarball that does not unpack to uv and uvx is refused (no uv, no folder, no temp), exit 3" || no "$bad accepted or left files (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
  done
  # l) --venv-only through the fetch path: the venv has pip (--seed), and voice/setup.sh then installs with the Talos-owned uv
  uvfetch_home h6c3n Darwin
  out="$(uvfetch_env "${OVR[@]}" bash "$KIT/scripts/memory/setup.sh" --agent-dir "$KIT" --venv-only 2>&1)"; rc=$?
  { [ "$rc" = 0 ] && "$HOME/.local/share/talos/venv/bin/python" -m pip install x; } \
    && ok "setup.sh --venv-only through the uv fetch makes a venv that has pip" || no "venv-only venv has no pip (rc=$rc)" "$(printf '%s' "$out" | tail -3)"
  uvfetch_home h6c3o Darwin
  out="$(cd "$KIT" && uvfetch_env "${OVR[@]}" bash scripts/voice/setup.sh --kokoro 2>&1)"; rc=$?
  { [ "$rc" = 1 ] && grep -q '^uv venv --quiet --seed' "$HOME/uv.calls" && grep -q "^uv pip install --quiet --python $HOME/.local/share/talos/venv/bin/python kokoro-onnx soundfile" "$HOME/uv.calls"; } \
    && ok "voice/setup.sh --kokoro on a stock Mac: the shared venv is built through the fetched uv and the packages go in with it" || no "voice kokoro path wrong (rc=$rc)" "$(printf '%s' "$out" | tail -4; cat "$HOME/uv.calls" 2>/dev/null)"
  unset FAKE_UNAME_S FAKE_UNAME_M FAKE_SYSCTL FAKE_CURL_RC FAKE_TARBALL
fi
}

part_pointer(){
# ---- 6f. --global-pointer: an opt-in block in ~/.claude/CLAUDE.md, removed again by uninstall, nothing else touched (S7)
fresh_home h6f; mkdir -p "$HOME/.claude"
printf '# My global rules\n\n- be brief\n' > "$HOME/.claude/CLAUDE.md"
bash "$KIT/install.sh" --agent-dir "$HOME/agent" --no-chronos >/dev/null 2>&1
grep -q 'TALOS-POINTER' "$HOME/.claude/CLAUDE.md" && no "a plain install edited the global CLAUDE.md (it must be opt-in)" || ok "without --global-pointer the global ~/.claude/CLAUDE.md is untouched"
fresh_home h6g; mkdir -p "$HOME/.claude"; printf '# My global rules\n\n- be brief\n' > "$HOME/.claude/CLAUDE.md"; cp "$HOME/.claude/CLAUDE.md" "$SB/global.orig"
out="$(bash "$KIT/install.sh" --agent-dir "$HOME/agent" --no-chronos --global-pointer --dry-run 2>&1)"
{ [ "$(cat "$HOME/.claude/CLAUDE.md")" = "$(cat "$SB/global.orig")" ] && <<<"$out" grep -q 'TALOS-POINTER:BEGIN'; } && ok "--global-pointer --dry-run shows the block and changes nothing" || no "global-pointer dry-run wrong"
bash "$KIT/install.sh" --agent-dir "$HOME/agent" --no-chronos --global-pointer >/dev/null 2>&1
{ grep -q "recall.py" "$HOME/.claude/CLAUDE.md" && grep -q "$HOME/agent" "$HOME/.claude/CLAUDE.md" && grep -q 'be brief' "$HOME/.claude/CLAUDE.md" && [ -f "$HOME/.claude/CLAUDE.md.bak-before-talos" ]; } \
  && ok "--global-pointer appends one marked block (agent path, recall command), keeps the user's lines, backs the file up first" || no "global block wrong"
python3 "$KIT/scripts/global-pointer.py" add --agent-dir "$HOME/agent" >/dev/null 2>&1
[ "$(grep -c 'TALOS-POINTER:BEGIN' "$HOME/.claude/CLAUDE.md")" = 1 ] && ok "adding it twice leaves exactly one block" || no "block duplicated"
bash "$HOME/agent/uninstall.sh" --agent-dir "$HOME/agent" >/dev/null 2>&1
{ [ "$(cat "$HOME/.claude/CLAUDE.md")" = "$(cat "$SB/global.orig")" ]; } && ok "uninstall removes exactly the block: the global file is byte-identical to before" || no "uninstall left the file different" "$(diff "$SB/global.orig" "$HOME/.claude/CLAUDE.md")"
printf '<!-- TALOS-POINTER:BEGIN -->\nhalf\n' > "$HOME/.claude/CLAUDE.md"; python3 "$KIT/scripts/global-pointer.py" add --agent-dir "$HOME/agent" >/dev/null 2>&1 && no "unbalanced markers were overwritten" || ok "unbalanced markers are refused and the file is left alone"
out="$(python3 "$KIT/scripts/global-pointer.py" remove 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && <<<"$out" grep -q 'nothing was removed' && grep -q 'half' "$HOME/.claude/CLAUDE.md"; } && ok "remove with a BEGIN marker but no END says so (exit 1) instead of claiming it removed a block" || no "false removal message (rc=$rc)" "$out"
# a symlinked global CLAUDE.md (a dotfiles repo) stays a symlink; the real file is what changes
mkdir -p "$HOME/dotfiles"; printf '# dotfiles global\n' > "$HOME/dotfiles/CLAUDE.md"; rm -f "$HOME/.claude/CLAUDE.md"; ln -s "$HOME/dotfiles/CLAUDE.md" "$HOME/.claude/CLAUDE.md"
python3 "$KIT/scripts/global-pointer.py" add --agent-dir "$HOME/agent" >/dev/null 2>&1
{ [ -L "$HOME/.claude/CLAUDE.md" ] && grep -q 'TALOS-POINTER:BEGIN' "$HOME/dotfiles/CLAUDE.md"; } && ok "a symlinked ~/.claude/CLAUDE.md stays a symlink and the real file gets the block" || no "symlink replaced by a regular file"
python3 "$KIT/scripts/global-pointer.py" remove >/dev/null 2>&1
{ [ -L "$HOME/.claude/CLAUDE.md" ] && [ "$(cat "$HOME/dotfiles/CLAUDE.md")" = "# dotfiles global" ]; } && ok "remove through a symlink restores the real file and keeps the link" || no "symlink or content wrong after remove" "$(cat "$HOME/dotfiles/CLAUDE.md")"

# ---- 7. uninstall removes what install added, and not the agent
fresh_home h8; A="$HOME/agent"
bash "$KIT/install.sh" --agent-dir "$A" --chronos-path "$STUB" --no-load --notify macos >/dev/null 2>&1
[ "$(cat "$XDG_CONFIG_HOME/talos/agent-dir" 2>/dev/null)" = "$A" ] && ok "install records the agent folder for uninstall" || no "agent-dir not recorded"
# no --agent-dir on purpose: uninstall must find the agent folder from what install recorded (A4)
uout="$(bash "$A/uninstall.sh" 2>&1)"
{ <<<"$uout" grep -q 'The one change inside it: the Chronos hook entry was removed from' && ! <<<"$uout" grep -q 'was not touched'; } \
  && ok "uninstall names the one edit it made inside the agent folder instead of claiming it was not touched" || no "uninstall message is false" "$(printf '%s' "$uout" | tail -3)"
python3 -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1]))["notify"]=="" else 1)' "$CHRONOS_CONFIG" \
  && ok "uninstall clears Chronos's notify when it pointed into ~/.config/talos (no dangling wrapper)" || no "Chronos notify still points at the deleted wrapper"
ids="$(python3 -c 'import json,sys; print(",".join(j["id"] for j in json.load(open(sys.argv[1]))))' "$HOME/.config/chronos/jobs.json")"
{ [ -z "$ids" ] && [ ! -d "$HOME/.config/chronos/jobs/talos-morning-brief" ]; } && ok "uninstall unregisters the Talos jobs" || no "jobs left after uninstall: $ids"
{ [ ! -e "$XDG_CONFIG_HOME/talos" ] && ! grep -q 'chronos-session-start.py' "$A/.claude/settings.json"; } && ok "uninstall removes ~/.config/talos and the session hook" || no "uninstall left config or hook"
{ [ -e "$A/BOOTSTRAP.md" ] && [ -e "$A/wiki/README.md" ]; } && ok "uninstall leaves the agent folder alone" || no "uninstall touched the agent folder"

fresh_home h8b; A="$HOME/agent"
bash "$KIT/install.sh" --agent-dir "$A" --chronos-path "$STUB" --no-load --no-session-hook >/dev/null 2>&1
uout="$(bash "$A/uninstall.sh" 2>&1)"
<<<"$uout" grep -q 'Your agent folder .* was not touched' && ok "when uninstall edited nothing in the agent folder it says it was not touched" || no "wrong message when nothing was edited" "$(printf '%s' "$uout" | tail -2)"
}

part_uninstall(){
# ---- 7b. uninstall deletes ONLY the names the kit writes in ~/.config/talos; everything else survives (K0, R1-2)
# Feed the answer through a real terminal. The pty queues input until uninstall reads it.
pty(){ local typed="$1"; shift
  python3 "$KIT/scripts/fixtures/tty-run.py" --timeout 60 --send "$typed" -- "$@"; }
plant(){ # the user's own entries, which the kit never wrote
  T="$XDG_CONFIG_HOME/talos"
  mkdir -p "$T/app" "$T/secrets" "$T/browser/profile/Default" "$T/voice" "$T/mystery-dir"
  echo '{}' > "$T/app/state.json"; echo 'rules: []' > "$T/action-rules.yaml"; echo '{"name":"Example"}' > "$T/brand.json"
  echo 'example-not-a-real-token' > "$T/secrets/api.txt"; echo cookie > "$T/browser/profile/Default/Cookies"
  echo wav > "$T/voice/me.wav"; echo keep > "$T/mystery-dir/x"; echo keep > "$T/notes.txt"
  echo '{"chat_id": 1}' > "$T/telegram.json"; echo 'TOKEN=example' > "$T/notify.env"  # both are legacy files from older kit versions
}
survivors(){ local bad=""; for f in secrets/api.txt browser/profile/Default/Cookies voice/me.wav mystery-dir/x notes.txt; do [ -f "$XDG_CONFIG_HOME/talos/$f" ] || bad="$bad $f"; done; printf '%s' "$bad"; }
fresh_home h8c; A="$HOME/agent"
bash "$KIT/install.sh" --agent-dir "$A" --chronos-path "$STUB" --no-load --notify macos >/dev/null 2>&1
plant
uout="$(bash "$A/uninstall.sh" 2>&1)"
{ [ -z "$(survivors)" ] && [ -f "$XDG_CONFIG_HOME/talos/app/state.json" ] && [ -f "$XDG_CONFIG_HOME/talos/action-rules.yaml" ] && [ -f "$XDG_CONFIG_HOME/talos/brand.json" ]; } \
  && ok "plain uninstall keeps secrets/, browser/, voice/, unknown entries, app/, action-rules.yaml and brand.json" || no "uninstall deleted something that is not the kit's: missing:$(survivors)" "$(ls -R "$XDG_CONFIG_HOME/talos" 2>&1 | head)"
{ [ ! -e "$XDG_CONFIG_HOME/talos/agent-dir" ] && [ ! -e "$XDG_CONFIG_HOME/talos/chronos-dir" ] && [ ! -e "$XDG_CONFIG_HOME/talos/notify" ] && [ ! -e "$XDG_CONFIG_HOME/talos/telegram.json" ] && [ ! -e "$XDG_CONFIG_HOME/talos/notify.env" ]; } \
  && ok "plain uninstall still removes the kit's own files (agent-dir, chronos-dir, notify/, telegram.json, notify.env)" || no "kit files left behind" "$(ls "$XDG_CONFIG_HOME/talos")"
{ <<<"$uout" grep -q 'kept secrets (not the kit.s)' && <<<"$uout" grep -q 'kept browser (not the kit.s)' && <<<"$uout" grep -q 'kept voice (not the kit.s)' && <<<"$uout" grep -q 'kept app (the Talos app'; } \
  && ok "uninstall lists what it kept: 'kept <name> (not the kit's)' and the app's data" || no "kept entries not listed" "$(printf '%s' "$uout" | grep -i kept)"
# --purge-app on a pty with the right word: the app's data goes, unknown entries still stay and are listed
fresh_home h8d; A="$HOME/agent"
bash "$KIT/install.sh" --agent-dir "$A" --chronos-path "$STUB" --no-load --notify macos >/dev/null 2>&1
plant
uout="$(pty purge-app bash "$A/uninstall.sh" --purge-app 2>&1)"; rc=$?
[ "$rc" = 0 ] || no "--purge-app with purge-app exited $rc (expected 0)" "$uout"
{ [ -z "$(survivors)" ] && [ ! -e "$XDG_CONFIG_HOME/talos/app" ] && [ ! -e "$XDG_CONFIG_HOME/talos/action-rules.yaml" ] && [ ! -e "$XDG_CONFIG_HOME/talos/brand.json" ]; } \
  && ok "--purge-app (typed on a pty) removes the app's data but never secrets/, browser/, voice/ or unknown entries" || no "--purge-app deleted unknown entries or kept the app data: missing:$(survivors)" "$(printf '%s' "$uout" | tail -8)"
<<<"$uout" grep -q 'kept secrets (not the kit.s)' && ok "--purge-app lists the unknown entries it left, for the user to delete by hand" || no "--purge-app did not list kept entries" "$(printf '%s' "$uout" | tail -8)"

# a WRONG answer to the --purge-app question changes nothing at all: jobs, hook, pointer, notify, files (R1-1)
fresh_home h8e; A="$HOME/agent"; mkdir -p "$HOME/.claude"; printf '# global\n' > "$HOME/.claude/CLAUDE.md"
bash "$KIT/install.sh" --agent-dir "$A" --chronos-path "$STUB" --no-load --notify macos --global-pointer >/dev/null 2>&1
plant
snap(){ (cd "$HOME" && find . -path ./bin -prune -o -type f -print0 | sort -z | xargs -0 cksum; find . -path ./bin -prune -o -type l -print) 2>/dev/null; }
snap > "$SB/before.snap"; notify_before="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["notify"])' "$CHRONOS_CONFIG")"
jobs_before="$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))))' "$HOME/.config/chronos/jobs.json")"
uout="$(pty wrong-word bash "$A/uninstall.sh" --purge-app 2>&1)"; rc=$?
[ "$rc" = 1 ] || no "--purge-app with wrong-word exited $rc (expected 1)" "$uout"
snap > "$SB/after.snap"
notify_after="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["notify"])' "$CHRONOS_CONFIG")"
jobs_after="$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))))' "$HOME/.config/chronos/jobs.json")"
{ [ -n "$notify_before" ] && [ "$notify_before" = "$notify_after" ]; } && ok "a wrong --purge-app answer leaves Chronos's notify setting alone" || no "notify changed: '$notify_before' -> '$notify_after'"
{ [ "$jobs_before" -gt 0 ] && [ "$jobs_before" = "$jobs_after" ]; } && ok "a wrong --purge-app answer leaves the registered jobs alone ($jobs_after)" || no "jobs changed: $jobs_before -> $jobs_after"
grep -q 'chronos-session-start.py' "$A/.claude/settings.json" && grep -q 'TALOS-POINTER' "$HOME/.claude/CLAUDE.md" && ok "a wrong answer leaves the session hook and the global pointer in place" || no "hook or pointer removed on a wrong answer"
cmp -s "$SB/before.snap" "$SB/after.snap" && <<<"$uout" grep -q 'aborted; nothing removed' && ok "a wrong answer on a pty changes nothing on disk and says so" || no "files changed or no abort message" "$(diff "$SB/before.snap" "$SB/after.snap" | head -5)"

# the TTY guard itself: the RIGHT word piped in must still be refused (R1-3). Without the guard line, the same pipe purges.
fresh_home h8f; A="$HOME/agent"
bash "$KIT/install.sh" --agent-dir "$A" --chronos-path "$STUB" --no-load >/dev/null 2>&1
plant
yes purge-app | bash "$A/uninstall.sh" --purge-app --yes >/dev/null 2>&1; rc=$?
{ [ "$rc" != 0 ] && [ -f "$XDG_CONFIG_HOME/talos/app/state.json" ] && [ -f "$XDG_CONFIG_HOME/talos/agent-dir" ]; } && ok "--purge-app with the right word piped in (no terminal) is refused and removes nothing" || no "--purge-app accepted piped input (rc=$rc)"
# beside the real one, so its scripts/ are found: an uninstall whose steps fail removes nothing, which would hide the purge
grep -v 'needs a real terminal' "$A/uninstall.sh" > "$A/unguarded-uninstall.sh"
{ ! cmp -s "$A/uninstall.sh" "$A/unguarded-uninstall.sh"; } || no "mutation harness is broken: the guard line was not found"
yes purge-app | bash "$A/unguarded-uninstall.sh" --purge-app --yes --agent-dir "$A" >/dev/null 2>&1
rm -f "$A/unguarded-uninstall.sh"
[ ! -e "$XDG_CONFIG_HOME/talos/app" ] && ok "[mutation] with the guard line removed the piped word purges the app, so the test above really proves the guard" || no "[mutation] the guard test cannot fail: piped input did not purge even without the guard"
# --purge-app asks launchd whether a Talos login job runs, and the installer whether the owner turned the tick off (print and print-disabled,
# which only read); nothing here is loaded, so nothing may be changed
{ [ -s "$SB/launchctl.calls" ] && ! grep -Eqv '^launchctl print(-disabled)? ' "$SB/launchctl.calls"; } && ok "--purge-app with no Talos login job only asks launchctl, and changes nothing there" || no "launchctl was not asked, or was asked to change something" "$(cat "$SB/launchctl.calls" 2>&1)"
rm -f "$SB/launchctl.calls"
}

part_memory_gone(){
# ---- 7c. --remove-memory-search removes what memory search put there, and keeps what the voice setup shares
fresh_home h7c; DT="$HOME/.local/share/talos"
mkdir -p "$DT/venv/bin" "$DT/models/fastembed" "$DT/models/bge-reranker-v2-m3-int8" "$DT/models/kokoro" "$DT/models/diarization"
: > "$DT/venv/.talos-memory-ok"; : > "$DT/models/ggml-base.en.bin"; : > "$DT/models/kokoro/kokoro-v1.0.onnx"; : > "$DT/models/fastembed/m.onnx"; : > "$DT/models/diarization/d.onnx"
uout="$(bash "$KIT/uninstall.sh" --remove-memory-search --agent-dir "$HOME/none" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ ! -e "$DT/models/fastembed" ] && [ ! -e "$DT/models/bge-reranker-v2-m3-int8" ]; } && ok "remove-memory-search removes the search model and the reranker" || no "search models left (rc=$rc)" "$uout"
{ [ -f "$DT/models/kokoro/kokoro-v1.0.onnx" ] && [ -f "$DT/models/ggml-base.en.bin" ] && [ -f "$DT/models/diarization/d.onnx" ]; } && ok "...and keeps the voice models (Kokoro, whisper, diarization)" || no "voice models were deleted" "$(find "$DT" | sort)"
{ [ -d "$DT/venv" ] && [ ! -e "$DT/venv/.talos-memory-ok" ]; } && ok "...and keeps the shared venv the Kokoro voice uses, with the search marker taken off" || no "the shared venv was deleted or still says search is installed" "$(find "$DT" -maxdepth 2 | sort)"
<<<"$uout" grep -qi "voice" && ok "...and says why the venv stays" || no "no word about the venv that stayed" "$uout"
fresh_home h7d; DT="$HOME/.local/share/talos"
mkdir -p "$DT/venv/bin" "$DT/models/fastembed"; : > "$DT/venv/.talos-memory-ok"; : > "$DT/models/fastembed/m.onnx"
uout="$(bash "$KIT/uninstall.sh" --remove-memory-search --agent-dir "$HOME/none" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ ! -e "$DT/venv" ] && [ ! -e "$DT/models" ]; } && ok "with no voice setup, remove-memory-search removes the venv and the models folder as before" || no "search-only install not fully removed (rc=$rc)" "$(find "$DT" | sort)"

fresh_home h7e; DT="$HOME/.local/share/talos"
mkdir -p "$DT/venv/lib/python3.12/site-packages/youtube_transcript_api" "$DT/models/fastembed"; : > "$DT/venv/.talos-memory-ok"
uout="$(bash "$KIT/uninstall.sh" --remove-memory-search --agent-dir "$HOME/none" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ -d "$DT/venv/lib/python3.12/site-packages/youtube_transcript_api" ] && [ ! -e "$DT/venv/.talos-memory-ok" ]; } && ok "the shared venv also stays when yt-fetch's package is in it" || no "the venv yt-fetch uses was deleted (rc=$rc)" "$uout"
<<<"$uout" grep -q "yt-fetch" && ok "...and the line says the voice or yt-fetch uses it" || no "no word about yt-fetch" "$uout"

# ---- 8. the REAL Chronos, if you point at one (still a fake HOME; --no-load; launchctl tripwire)
if [ -n "${TALOS_TEST_CHRONOS:-}" ] && [ -f "$TALOS_TEST_CHRONOS/install.sh" ]; then
  fresh_home h9; A="$HOME/agent"
  out="$(bash "$KIT/install.sh" --agent-dir "$A" --chronos-path "$TALOS_TEST_CHRONOS" --no-load --notify macos 2>&1)"; rc=$?
  [ "$rc" = 0 ] && ok "[real Chronos] install.sh exits 0" || no "[real Chronos] install.sh exited $rc" "$(printf '%s' "$out" | tail -5)"
  { <<<"$out" grep -q '   chronos: chronos [0-9.]* installed:' && ! <<<"$out" grep -q 'empty jobs.json'; } \
    && ok "[real Chronos] its installer output is one labelled line in the middle of the Talos install" || no "[real Chronos] output not quiet" "$(printf '%s' "$out" | grep -i chronos | head -5)"
  c="$(python3 "$TALOS_TEST_CHRONOS/bin/chronos" list 2>&1)"; <<<"$c" grep -q 'talos-memory-index' && ok "[real Chronos] the index command job shows in chronos list" || no "[real Chronos] index job missing" "$c"
  labels="$(grep -ho '<string>[a-z.]*chronos[a-z.]*</string>' "$HOME"/Library/LaunchAgents/*.plist 2>/dev/null | sort -u | tr '\n' ' ')"
  ls "$HOME"/Library/LaunchAgents/*.plist >/dev/null 2>&1 && ok "[real Chronos] plists were written into the FAKE LaunchAgents folder only" || no "[real Chronos] no plists rendered"
  ls "$HOME"/Library/LaunchAgents/ | grep -qi 'talos.*plist' && no "[real Chronos] a Talos launchd agent exists; Talos must add none" || ok "[real Chronos] Talos added no launchd agent of its own"
  [ ! -e "$SB/launchctl.calls" ] && ok "[real Chronos] launchctl was never called" || no "[real Chronos] launchctl WAS called" "$(cat "$SB/launchctl.calls")"
  c="$(python3 "$TALOS_TEST_CHRONOS/bin/chronos" list 2>&1)"
  <<<"$c" grep -q 'talos-morning-brief' && ok "[real Chronos] 'chronos list' shows the Talos jobs" || no "[real Chronos] list does not show Talos jobs" "$c"
  python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if d["workspace"]==sys.argv[2] else 1)' "$CHRONOS_CONFIG" "$A" && ok "[real Chronos] workspace in its config is the agent folder" || no "[real Chronos] workspace not set to the agent folder"
else
  echo "  skip real-Chronos install (set TALOS_TEST_CHRONOS=/path/to/chronos to run it)"
fi
}

PARTS="fresh variants aside add vault owners_chronos refusals bundled memory uv pointer uninstall memory_gone"
J="${TALOS_TEST_JOBS:-$(( $(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 6) / 3 ))}"; [ "$J" -ge 2 ] || J=2; [ "$J" -le 6 ] || J=6
for p in $PARTS; do
  while [ "$(jobs -rp | wc -l)" -ge "$J" ]; do sleep 0.1; done
  ( SB="$SB/$p"; mkdir "$SB"; PASS=0; FAIL=0; SKIPS=0; "part_$p"; echo "part done $PASS $FAIL $SKIPS" ) > "$SB/$p.log" 2>&1 &
done
wait
for p in $PARTS; do
  grep -v '^part done ' "$SB/$p.log"
  read -r a b c <<< "$(sed -n 's/^part done //p' "$SB/$p.log")"
  [ -n "${c:-}" ] || { no "part $p ended early" "$(tail -3 "$SB/$p.log")"; continue; }
  [ $((a + b + c)) -gt 0 ] || no "part $p checked nothing"
  PASS=$((PASS + a)); FAIL=$((FAIL + b)); SKIPS=$((SKIPS + c))
done
export HOME="$REALHOME"
echo "  install: PASS $PASS FAIL $FAIL SKIP $SKIPS"
[ "$FAIL" -eq 0 ]
