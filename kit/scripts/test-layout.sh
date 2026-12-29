#!/usr/bin/env bash
export PYTHONDONTWRITEBYTECODE=1
set -uo pipefail
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
PASS=0; FAIL=0
ok(){ PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
no(){ FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "${2:0:700}"; }

SB="$(mktemp -d)" || exit 2
case "$SB" in /*/*) ;; *) echo "suspicious temp dir '$SB'" >&2; exit 2 ;; esac
trap 'rm -rf "$SB"' EXIT
export HOME="$SB/home" XDG_STATE_HOME="$SB/state" XDG_CONFIG_HOME="$SB/cfg" XDG_DATA_HOME="$SB/data" TALOS_APP_HOME="$SB/app"
talos_test_sandbox "$SB"
mkdir -p "$HOME"
unset CLAUDE_PROJECT_DIR CHRONOS_RUN TALOS_UNATTENDED TALOS_SESSION_ROLE TALOS_TIMELINE_GUARD_OFF CHRONOS_CONFIG

SEP='<!-- TIMELINE:APPEND-ONLY -->'
FM() { printf -- '---\ntitle: %s\ntype: %s\ncreated: 2026-01-01\nupdated: 2026-01-01\nstatus: living\n---\n# %s\n' "$1" "$2" "$1"; }

mkagent() {
  local A="$1" L="$2" W f
  rm -rf "$A"; mkdir -p "$A/hooks" "$A/scripts/memory" "$A/scripts/dream" "$A/templates" "$A/memory" "$A/.learnings"
  cp "$KIT"/hooks/*.py "$A/hooks/"
  for f in _agent_root.py _talos_layout.py wiki-search.sh recall.py weekly-wiki-check.sh wiki-lint.py deep-dive-select.py onboarding-state.py weekly-snapshot.sh verify-install.sh wiki-gazetteer.py wiki-index.py _notepriv.py; do
    [ -f "$KIT/scripts/$f" ] && cp "$KIT/scripts/$f" "$A/scripts/"
  done
  cp "$KIT"/scripts/memory/*.py "$A/scripts/memory/"; cp "$KIT"/scripts/dream/*.py "$A/scripts/dream/"
  cp "$KIT/templates/_onboarding-progress.md.tmpl" "$A/templates/"
  printf 'version=1.2.0-cli\n' > "$A/.talos-version"
  if [ "$L" = 2 ]; then printf 'layout=2\n' >> "$A/.talos-version"; W="$A/memory/wiki"; else W="$A/wiki"; fi
  mkdir -p "$W"
  if [ "${3:-}" = kitwiki ]; then cp -R "$KIT/wiki/." "$W/"; return; fi
  mkdir -p "$W/people" "$W/concepts"
  { FM "Quillfeather Ames" person; printf 'Owner of this agent. See [[dana-ruiz]] and [[fleet-vehicles]].\n'; } > "$W/me.md"
  { FM "Dana Ruiz" person; printf 'Dana leads vendor procurement. See [[quillfeather-ames]].\n'; } > "$W/people/dana-ruiz.md"
  { FM "Fleet vehicles" concept; printf 'The delivery van needed brake pads. See [[dana-ruiz]].\n'; } > "$W/concepts/fleet-vehicles.md"
  { FM "Zorptastic widgets" concept; printf 'The zorptastic widget line ships in March. See [[fleet-vehicles]].\n'; } > "$W/concepts/zorptastic-widgets.md"
  { FM "Quarterly budget" concept; printf 'The budget review happens each quarter. See [[dana-ruiz]].\n'; } > "$W/concepts/quarterly-budget.md"
  { FM "Team offsite" concept; printf 'A planning retreat. See [[quarterly-budget]]. Also [[nowhere-here]].\n'; } > "$W/concepts/team-offsite.md"
  { printf '# Changelog\n\n| Date | What changed |\n|---|---|\n'; for i in 16 15 14 13 12 11 10 9 8 7 6 5 4 3 2 1; do printf '| 2026-01-%02d | **note %s** a row long enough to count toward the size floor |\n' "$i" "$i"; done; } > "$W/_changelog.md"
  { printf '# Onboarding progress\n\n| Wave | What | State | Date |\n|---|---|---|---|\n'; for i in 1 2 3 4 5 6 7 8; do printf '| %s | wave %s | done | 2026-01-01 |\n' "$i" "$i"; done; printf '\n### Wave 1 — done 2026-01-01\nName: Ada\n'; } > "$W/_onboarding-progress.md"
  printf -- '# 2026-03-02\nSigned off the vendor renewal.\n' > "$A/memory/2026-03-02.md"
}
for L in 1 2; do
  A="$SB/agent$L"; if [ "$L" = 2 ]; then WREL="memory/wiki"; else WREL="wiki"; fi
  echo "== layout $L (wiki at $WREL/)"
  A="$SB/agent$L"; mkagent "$A" "$L"
  # wiki-search.sh finds a note that is only in this layout's wiki
  out="$(cd "$A" && bash scripts/wiki-search.sh zorptastic 2>&1)"; rc=$?
  { [ "$rc" = 0 ] && <<<"$out" grep -q '1 note(s) matched' && <<<"$out" grep -q "^  $WREL/concepts/zorptastic-widgets.md\$"; } \
    && ok "layout $L: wiki-search.sh finds the note under $WREL/" || no "layout $L: wiki-search.sh" "rc=$rc $out"

  # recall.py: the lexical arm lists the note; and the positive control (the H1 of the wiki's me.md) is read from this wiki
  out="$(cd "$A" && python3 scripts/recall.py "zorptastic" 2>&1)"
  <<<"$out" grep -q "$WREL/concepts/zorptastic-widgets.md" && ok "layout $L: recall.py lists the note" || no "layout $L: recall.py did not list the note" "$out"
  out="$(cd "$A" && python3 scripts/recall.py "qqqzzznothere" 2>&1)"
  <<<"$out" grep -q 'positive control "quillfeather" matched' && ok "layout $L: recall.py's positive control comes from $WREL/me.md" || no "layout $L: recall.py's positive control is not me.md's H1" "$out"

  # the append-only guard protects this wiki's changelog against a shrinking overwrite
  CL="$A/$WREL/_changelog.md"
  out="$(python3 -c 'import json,sys; print(json.dumps({"tool_name":"Write","tool_input":{"file_path":sys.argv[1],"content":"# Changelog\n"}}))' "$CL" | ( cd "$A" && python3 hooks/append-only-guard.py 2>&1 ))"
  <<<"$out" grep -q '"ask"' && ok "layout $L: append-only-guard protects $WREL/_changelog.md" || no "layout $L: append-only-guard let a shrinking write to the changelog through" "$out"

  # the timeline guard judges a note under this wiki
  BADNOTE="$(printf -- '---\ntitle: N\n---\n# N\n[[a]] [[b]]\n%s\n- **2026-09-23** | this transcript | @me -- Coached Pat\nwhile she deleted the classes. Confidence: high\n' "$SEP")"
  out="$(python3 -c 'import json,sys; print(json.dumps({"tool_name":"Write","tool_input":{"file_path":sys.argv[1],"content":sys.argv[2]}}))' "$A/$WREL/people/new.md" "$BADNOTE" | ( cd "$A" && python3 hooks/timeline-guard.py 2>&1 ))"
  <<<"$out" grep -q '"deny"' && ok "layout $L: timeline-guard denies a bad entry in a note under $WREL/" || no "layout $L: timeline-guard let a bad entry through" "$out"

  # dream/collect.py gathers the notes of this wiki
  out="$(cd "$SB" && python3 "$A/scripts/dream/collect.py" --no-recall --date 2026-11-01 2>&1)"; rc=$?
  n="$(python3 - "$A" <<'PY' 2>&1
import json, sys
d = json.load(open(sys.argv[1] + "/memory/dream/2026-11-01/collect.json"))
print(" ".join(sorted(p for p in (n["path"] for n in d.get("notes", [])) if "zorptastic" in p)) or "none")
PY
)"
  { [ "$rc" = 0 ] && [ "$n" = "$WREL/concepts/zorptastic-widgets.md" ]; } && ok "layout $L: dream/collect.py sees the notes of $WREL/" || no "layout $L: dream/collect.py did not gather $WREL/concepts/zorptastic-widgets.md" "rc=$rc notes=$n $out"

done
echo "== layout=3: the guards keep guarding"
B="$SB/bad3"; mkagent "$B" 1; printf 'version=1.2.0-cli\nlayout=3\n' > "$B/.talos-version"
mkdir -p "$B/wiki/people" "$B/memory/wiki/people"
python3 -c 'print("log line of some length\n" * 150)' > "$B/memory/2026-01-01.md"
for w in wiki memory/wiki; do cp "$SB/agent1/wiki/_changelog.md" "$B/$w/_changelog.md"; done
WRITE() { python3 -c 'import json,sys; print(json.dumps({"tool_name":"Write","tool_input":{"file_path":sys.argv[1],"content":sys.argv[2]}}))' "$@"; }
for f in memory/2026-01-01.md wiki/_changelog.md memory/wiki/_changelog.md; do
  out="$(WRITE "$B/$f" x | ( cd "$B" && python3 hooks/append-only-guard.py 2>&1 ))"
  <<<"$out" grep -q '"ask"' && ok "layout=3: append-only-guard still asks before shrinking $f (live session)" || no "layout=3: append-only-guard let a shrinking write to $f through (live session)" "$out"
  out="$(WRITE "$B/$f" x | ( cd "$B" && CHRONOS_RUN=1 python3 hooks/append-only-guard.py 2>&1 ))"
  <<<"$out" grep -q 'would SHRINK' && <<<"$out" grep -q '"deny"' && ok "layout=3: append-only-guard refuses to shrink $f (unattended, for the right reason)" || no "layout=3: append-only-guard did not refuse $f for the shrink (unattended)" "$out"
done
BADNOTE="$(printf -- '---\ntitle: N\n---\n# N\n[[a]] [[b]]\n%s\n- **2026-09-23** | this transcript | @me -- Coached Pat\nwhile she deleted the classes. Confidence: high\n' "$SEP")"
out="$(WRITE "$B/notes.txt" "hello" | ( cd "$B" && CHRONOS_RUN=1 python3 hooks/timeline-guard.py 2>&1 ))"
[ "$(printf '%s' "$out" | tr -d '[:space:]')" = '{}' ] && ok "layout=3: timeline-guard allows a write outside both wiki folders (notes.txt)" || no "layout=3: timeline-guard did not allow notes.txt" "$out"
for f in wiki/people/new.md memory/wiki/people/new.md; do
  out="$(WRITE "$B/$f" "$BADNOTE" | ( cd "$B" && CHRONOS_RUN=1 python3 hooks/timeline-guard.py 2>&1 ))"
  <<<"$out" grep -q 'ONE physical line' && <<<"$out" grep -q '"deny"' && ok "layout=3: timeline-guard denies the bad entry under $f" || no "layout=3: timeline-guard let a bad entry under $f through" "$out"
done
echo "layout: PASS $PASS FAIL $FAIL"
[ "$FAIL" = 0 ]
