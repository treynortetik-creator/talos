#!/usr/bin/env bash
# test-extras.sh -- the optional helper scripts: state-sweep, voice (tts/stt), md2html, yt-fetch.
set -uo pipefail
export PYTHONPATH= PYTHONDONTWRITEBYTECODE=1
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
PASS=0; FAIL=0
ok(){ PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
no(){ FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; }
SB="$(mktemp -d)" || exit 2
case "$SB" in /*/*) ;; *) echo "suspicious temp dir '$SB'" >&2; exit 2 ;; esac
trap 'rm -rf "$SB"' EXIT
REALHOME="$HOME"; export HOME="$SB/home"; mkdir -p "$HOME/bin"
talos_test_sandbox "$SB"
export XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share"
A="$SB/agent"; mkdir -p "$A/scripts" "$A/memory"
cp "$KIT"/scripts/*.py "$KIT"/scripts/*.sh "$A/scripts/" 2>/dev/null

# ================================================================ S3 state-sweep
cat > "$A/memory/STATE.md" <<'STATE'
# STATE

## ACTIVE FIVE (hard cap)

| # | Bet | Disposition | Kill-by |
|---|---|---|---|
| 1 | Launch the newsletter, shipped last week | done | 2026-10-01 |

## WAITING ON (someone else's move)
| What | Who | Open since |
|---|---|---|
| Budget approval | Dana | 2026-08-01 |

STATE
S() { ( cd "$A" && python3 scripts/state-sweep.py --today 2026-10-02 "$@" ); }
out="$(S)"
<<<"$out" grep -q 'close or evict' && <<<"$out" grep -q 'Launch the newsletter' && ok "state-sweep: a finished row in a live section is listed to close or evict" || no "finished row missed" "$out"
<<<"$out" grep -q 'Budget approval.*\[62d old\]' && ok "state-sweep: a row whose newest date is 62 days old is listed as stale" || no "stale row missed" "$out"
printf '# STATE\n\n## HARD DATES\n| What | Date |\n|---|---|\n| File the quarterly tax payment | 2026-09-28 |\n| Passport renewal appointment | 2026-10-04 |\n' > "$A/memory/STATE.md"
out="$(S)"; <<<"$out" head -1 | grep -q 'needs attention' && <<<"$out" grep -q 'overdue' && <<<"$out" grep -q 'tax payment.*\[4d overdue\]' && ok "state-sweep: a past hard date is listed as overdue and the headline says 'needs attention'" || no "overdue hard date missed" "$out"
before="$(shasum -a 256 "$A/memory/STATE.md")"; S >/dev/null; [ "$before" = "$(shasum -a 256 "$A/memory/STATE.md")" ] && ok "state-sweep never modifies STATE.md" || no "state-sweep modified STATE.md"
mkdir -p "$A/scripts/voice"; cp "$KIT"/scripts/voice/* "$A/scripts/voice/"
FB="$HOME/fakebin"; mkdir -p "$FB"
cat > "$FB/say" <<FAKE
#!/bin/bash
# fake macOS say: records the call, writes a small file where -o points
# like the real say: an argument starting with - is an OPTION unless it comes after --
out=""; while [ \$# -gt 0 ]; do case "\$1" in -o) out="\$2"; shift 2 ;; -v) shift 2 ;; --) shift; txt="\$*"; break ;; -*) echo "say: invalid option -- \$1" >&2; exit 1 ;; *) txt="\$1"; shift ;; esac; done
echo "say: \$txt" >> "$SB/audio.calls"; [ -n "\$out" ] && printf 'AIFFDATA' > "\$out"
FAKE
cat > "$FB/afconvert" <<FAKE
#!/bin/bash
echo "afconvert: \$*" >> "$SB/audio.calls"; printf 'M4ADATA' > "\${@: -1}"
FAKE
cat > "$FB/afplay" <<FAKE
#!/bin/bash
echo "afplay: \$1" >> "$SB/audio.calls"
FAKE
cat > "$FB/ffmpeg" <<FAKE
#!/bin/bash
echo "ffmpeg: \$*" >> "$SB/audio.calls"; printf 'CONVERTED' > "\${@: -1}"
FAKE
cat > "$FB/whisper-cli" <<FAKE
#!/bin/bash
echo "whisper: \$*" >> "$SB/audio.calls"; echo "   hello from the recording"
FAKE
chmod +x "$FB"/*
export PATH="$FB:$PATH"; : > "$SB/audio.calls"
T() { ( cd "$A" && bash scripts/tts.sh "$@" 2>&1 ); }
out="$(T file "$SB/o.m4a" "Good morning. Three things today.")"
{ [ -s "$SB/o.m4a" ] && grep -q 'say: Good morning. Three things today.' "$SB/audio.calls" && grep -q 'afconvert' "$SB/audio.calls"; } && ok "tts.sh file: with no extras installed it uses macOS say, then afconvert for .m4a" || no "tts.sh file m4a wrong" "$out"
: > "$SB/audio.calls"; out="$(T file "$SB/dash.wav" "-5 degrees today")"; { [ -s "$SB/dash.wav" ] && grep -q 'say: -5 degrees today' "$SB/audio.calls"; } && ok "tts.sh: text that starts with a dash is spoken, not parsed as an option" || no "dash text mishandled" "$out"
printf 'fakeaudio' > "$SB/note.ogg"
mkdir -p "$SB/tmpd"
mkdir -p "$XDG_DATA_HOME/talos/models"; printf 'm' > "$XDG_DATA_HOME/talos/models/ggml-base.en.bin"
out="$( cd "$A" && TMPDIR="$SB/tmpd" bash scripts/stt.sh "$SB/note.ogg" 2>&1 )"
{ [ "$out" = "hello from the recording" ] && grep -q 'ffmpeg:.*-ar 16000 -ac 1' "$SB/audio.calls"; } && ok "stt.sh: converts to 16 kHz mono, runs whisper, prints a trimmed transcript" || no "stt.sh output wrong" "$out"
[ -z "$(ls -A "$SB/tmpd")" ] && ok "stt.sh leaves no temp files behind" || no "stt.sh leaked temp files" "$(ls -A "$SB/tmpd")"
# ================================================================ S5 md2html
cat > "$SB/doc.md" <<'MD'
# Weekly brief <b>x</b>

Intro with **bold**, *italic*, `code <b>`, [a link](https://example.com) and [bad](javascript:alert(1)).

<script>alert(1)</script> <img src=x onerror=alert(1)>

MD
M() { ( cd "$A" && python3 scripts/md2html.py "$@" 2>&1 ); }
out="$(M "$SB/doc.md" -o "$SB/doc.html")"; [ "$out" = "$SB/doc.html" ] && [ -s "$SB/doc.html" ] && ok "md2html: writes one HTML file and prints its path" || no "md2html did not write the page" "$out"
H="$SB/doc.html"
{ ! grep -qi '<script' "$H" && ! grep -qi '<img src=x' "$H" && grep -q '&lt;script&gt;alert(1)&lt;/script&gt;' "$H"; } && ok "md2html: raw HTML in the source is escaped, never passed through" || no "raw html leaked into the page"
{ ! grep -q 'href="javascript' "$H" && grep -q 'href="https://example.com"' "$H"; } && ok "md2html: a javascript: link is dropped (its text kept); an https link survives" || no "link handling wrong"
mkdir -p "$SB/fakeyt/youtube_transcript_api"
cat > "$SB/fakeyt/youtube_transcript_api/__init__.py" <<'PY'
class YouTubeTranscriptApi:               # the 0.x interface: a static method returning dicts
    @staticmethod
    def get_transcript(vid, languages=None):
        if vid == "NOCAPTIONS1":
            raise RuntimeError("Subtitles are disabled for this video")
        return [{"text": "hello   there", "start": 0.0}, {"text": "general kenobi", "start": 65.4}, {"text": "late", "start": 3725.0}]
PY
Y() { ( cd "$A" && PYTHONPATH="$1" python3 scripts/yt-fetch.py "${@:2}" 2>&1 ); }
out="$(Y "$SB/fakeyt" "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=5s")"; [ "$out" = "hello there general kenobi late" ] && ok "yt-fetch: plain transcript, whitespace collapsed (0.x API)" || no "yt-fetch plain wrong" "$out"
out="$(Y "$SB/fakeyt" "NOCAPTIONS1")"; [ "$?" != 0 ] && <<<"$out" grep -q 'no transcript for NOCAPTIONS1: Subtitles are disabled' && ok "yt-fetch: a video with no captions fails with the library's own reason" || no "no-captions mishandled" "$out"

for name in apple_notes_pull gazetteer_removed_note gazetteer_long_word recall_current_text \
            owner_default_name brief_notes_large_wiki state_digest deep_dive_select gazetteer_bridge_owned \
            memory_reflex_recheck seed_quotecheck note_privacy note_privacy_paths note_privacy_flowforms note_privacy_oddforms \
            note_privacy_failclosed note_privacy_failclosed_{allowlist,lint,parse,round2,status}; do
  out="$(python3 -I "$KIT/scripts/tests/test_$name.py" 2>&1 </dev/null)" && ok "$name" || no "$name failed" "$out"
done
export HOME="$REALHOME"
echo "  extras: PASS $PASS FAIL $FAIL"
[ "$FAIL" -eq 0 ]
