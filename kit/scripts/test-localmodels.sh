#!/usr/bin/env bash
# test-localmodels.sh -- the suggested local models: TTS fallback chain, STT chain, voice/setup.sh flags, diarize wrapper.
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
REALHOME="$HOME"; export HOME="$SB/home"; mkdir -p "$HOME"
talos_test_sandbox "$SB"
export XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share"
unset TALOS_TTS TALOS_TTS_ENGINE TALOS_STT TALOS_FORCE_ARCH HF_HOME
export TALOS_FORCE_ARCH=arm64 # the suite fakes MLX and the rest, so its default machine is an Apple Silicon Mac whatever runs it; Intel cases set x86_64
A="$SB/agent"; mkdir -p "$A/scripts/voice" "$A/scripts/stt-diarize"
cp "$KIT"/scripts/tts.sh "$KIT"/scripts/stt.sh "$A/scripts/"
cp "$KIT"/scripts/voice/* "$A/scripts/voice/"; cp "$KIT"/scripts/stt-diarize/* "$A/scripts/stt-diarize/"
cp -R "$KIT"/scripts/memory "$A/scripts/memory"
LOG="$SB/calls.log"; : > "$LOG"
FB="$SB/fakebin"; mkdir -p "$FB"
cat > "$FB/say" <<FAKE
#!/bin/bash
out=""; while [ \$# -gt 0 ]; do case "\$1" in -o) out="\$2"; shift 2 ;; -v) shift 2 ;; --) shift; txt="\$*"; break ;; *) txt="\$1"; shift ;; esac; done
echo "say: \$txt" >> "$LOG"; [ -n "\$out" ] && printf 'AIFFDATA' > "\$out"
FAKE
cat > "$FB/afplay" <<FAKE
#!/bin/bash
echo "afplay: \$1" >> "$LOG"
FAKE
cat > "$FB/ffmpeg" <<FAKE
#!/bin/bash
echo "ffmpeg: \$*" >> "$LOG"; printf 'CONVERTED' > "\${@: -1}"
FAKE
cat > "$FB/whisper-cli" <<FAKE
#!/bin/bash
echo "whisper: \$*" >> "$LOG"; echo "   whisper words"
FAKE
chmod +x "$FB"/*
# PATH without real say/whisper: keep only the system basics; our fakes first
export PATH="$FB:/usr/bin:/bin"
rm -f "$FB/uname"
D="$XDG_DATA_HOME/talos"; VD="$XDG_CONFIG_HOME/talos/voice"

T() { ( cd "$A" && bash scripts/tts.sh "$@" 2>&1 ); }
mk_qwen() { # fake venv-qwen python: handles -c and the qwen_tts.py call
  mkdir -p "$D/venv-qwen/bin"
  cat > "$D/venv-qwen/bin/python" <<FAKE
#!/bin/bash
if [ "\$1" = "-c" ]; then exit 0; fi
echo "qwen: \$*" >> "$LOG"; [ "\${QFAIL:-0}" = 1 ] && { echo "boom" >&2; exit 1; }
printf 'QWAV' > "\$2"
FAKE
  chmod +x "$D/venv-qwen/bin/python"
}
mk_kokoro() {
  mkdir -p "$D/venv/bin" "$D/models/kokoro"; : > "$D/models/kokoro/kokoro-v1.0.onnx"; : > "$D/models/kokoro/voices-v1.0.bin"
  cat > "$D/venv/bin/python" <<FAKE
#!/bin/bash
if [ "\$1" = "-c" ]; then exit 0; fi
echo "kokoro: \$*" >> "$LOG"; printf 'KWAV' > "\$2"
FAKE
  chmod +x "$D/venv/bin/python"
}
mk_ref() { mkdir -p "$VD"; printf 'RIFFfake' > "$VD/ref.wav"; printf 'fake words' > "$VD/ref.txt"; }
used() { grep -c "^$1:" "$LOG"; }

# ---------------- TTS chain
: > "$LOG"; out="$(T file "$SB/a.wav" "plain")"
{ [ "$(used say)" = 1 ] && [ "$(used qwen)" = 0 ] && [ "$(used kokoro)" = 0 ] && [ -z "$(printf '%s' "$out" | grep -i qwen)" ]; } && ok "tts: nothing installed -> say, and no noise about Qwen" || no "nothing-installed chain wrong" "$out"
mk_qwen; : > "$LOG"; out="$(T file "$SB/b.wav" "no clip")"
{ [ "$(used qwen)" = 0 ] && [ "$(used say)" = 1 ] && <<<"$out" grep -q 'no reference voice is set' && <<<"$out" grep -q 'skipping'; } && ok "tts: Qwen installed but no reference clip -> skipped with a one-line note, falls to say" || no "no-clip skip wrong" "$out"
mk_ref; : > "$LOG"; out="$(T file "$SB/c.wav" "with clip")"
{ [ "$(used qwen)" = 1 ] && [ "$(used say)" = 0 ] && grep -q 'qwen:.*qwen_tts.py .*with clip .*ref.wav .*ref.txt' "$LOG" && [ -s "$SB/c.wav" ]; } && ok "tts: Qwen + clip -> Qwen is preferred and gets the clip and transcript paths" || no "qwen not preferred" "$(cat "$LOG")"
mk_kokoro; : > "$LOG"; T file "$SB/d.wav" "both" >/dev/null
{ [ "$(used qwen)" = 1 ] && [ "$(used kokoro)" = 0 ]; } && ok "tts: with Qwen and Kokoro both ready, Qwen goes first" || no "order wrong" "$(cat "$LOG")"
: > "$LOG"; out="$(QFAIL=1 T file "$SB/e.wav" "qfail")"
{ [ "$(used kokoro)" = 1 ] && [ "$(used say)" = 0 ] && <<<"$out" grep -q 'Qwen3-TTS failed'; } && ok "tts: a failing Qwen falls through to Kokoro with a note" || no "qwen failure not handled" "$out"
rm -f "$VD/ref.wav"; : > "$LOG"; T file "$SB/f.wav" "kokoro next" >/dev/null 2>&1
{ [ "$(used qwen)" = 0 ] && [ "$(used kokoro)" = 1 ]; } && ok "tts: Qwen skipped (clip gone) -> Kokoro" || no "kokoro not next" "$(cat "$LOG")"
printf 'RIFFfake' > "$VD/ref.wav"; rm -rf "$D/venv"; : > "$LOG"; QFAIL=1 T file "$SB/g.wav" "say last" >/dev/null 2>&1
# ---------------- STT chain
printf 'fakeaudio' > "$SB/note.ogg"; S() { ( cd "$A" && bash scripts/stt.sh "$@" 2>&1 ); }
mk_pk() { # fake venv-stt python
  mkdir -p "$D/venv-stt/bin"
  cat > "$D/venv-stt/bin/python" <<FAKE
#!/bin/bash
if [ "\$1" = "-c" ]; then exit 0; fi
echo "parakeet: \$*" >> "$LOG"; [ "\${PFAIL:-0}" = 1 ] && { echo "pk boom" >&2; exit 1; }
echo "parakeet words"
FAKE
  chmod +x "$D/venv-stt/bin/python"
}
mv "$FB/whisper-cli" "$SB/whisper-cli.off"
out="$(S "$SB/note.ogg")"; rc=$?
{ [ "$rc" != 0 ] && <<<"$out" grep -q 'no speech-to-text engine installed' && <<<"$out" grep -q 'voice/setup.sh --parakeet' && <<<"$out" grep -q 'whisper-cpp'; } && ok "stt: nothing installed -> one clear message naming both options" || no "nothing-installed message wrong (rc=$rc)" "$out"
mk_pk; : > "$LOG"; out="$(S "$SB/note.ogg")"
{ [ "$out" = "parakeet words" ] && grep -q '^parakeet:.*parakeet_run.py .*--text' "$LOG"; } && ok "stt: Parakeet alone works and prints its transcript" || no "parakeet alone wrong" "$out"
mv "$SB/whisper-cli.off" "$FB/whisper-cli"; mkdir -p "$D/models"; printf m > "$D/models/ggml-base.en.bin"
: > "$LOG"; out="$(S "$SB/note.ogg")"
{ [ "$out" = "parakeet words" ] && ! grep -q '^whisper:' "$LOG"; } && ok "stt: Parakeet is preferred over whisper.cpp" || no "parakeet not preferred" "$out"
: > "$LOG"; out="$(PFAIL=1 S "$SB/note.ogg")"
{ <<<"$out" grep -q 'trying whisper.cpp' && <<<"$out" grep -q 'whisper words'; } && ok "stt: Parakeet failing falls back to whisper.cpp with a note" || no "fallback wrong" "$out"
: > "$LOG"; out="$(TALOS_STT=whisper S "$SB/note.ogg")"; { [ "$out" = "whisper words" ] && ! grep -q '^parakeet:' "$LOG"; } && ok "stt: TALOS_STT=whisper forces whisper.cpp" || no "force whisper failed" "$out"
out="$(PFAIL=1 TALOS_STT=parakeet S "$SB/note.ogg")"; [ "$?" != 0 ] && <<<"$out" grep -q 'Parakeet failed' && ok "stt: forced Parakeet that fails is an error" || no "forced parakeet failure swallowed" "$out"
rm -rf "$D/venv-stt"; out="$(TALOS_STT=parakeet S "$SB/note.ogg")"; [ "$?" != 0 ] && <<<"$out" grep -q 'setup.sh --parakeet' && ok "stt: forcing Parakeet when it is not installed names the install command" || no "forced parakeet hint missing" "$out"
out="$(TALOS_STT=nope S "$SB/note.ogg")"; [ "$?" = 2 ] && ok "stt: an unknown TALOS_STT value is refused (exit 2)" || no "bogus stt engine accepted" "$out"

# ---------------- voice/setup.sh flags
python3 - "$SB" <<'PY'
import json, sys
sb = sys.argv[1]
toks = lambda ws, t0: [{"t": (" " if i else " ") + w, "start": t0 + i * 0.5, "end": t0 + i * 0.5 + 0.4} for i, w in enumerate(ws)]
json.dump({"text": "", "sentences": [
    {"start": 0, "end": 2, "text": "", "tokens": toks(["hello", "there", "Dana"], 0.0)},
    {"start": 5, "end": 7, "text": "", "tokens": toks(["hi", "Sam", "good", "morning"], 5.0)}]}, open(sb + "/p.json", "w"))
json.dump([[0.0, 3.0, 0], [4.5, 8.0, 1]], open(sb + "/d.json", "w"))
PY
out="$(python3 "$A/scripts/stt-diarize/merge_speakers.py" "$SB/p.json" "$SB/d.json")"
want=$'[00:00:00] Speaker 1: hello there Dana\n[00:00:05] Speaker 2: hi Sam good morning'
[ "$out" = "$want" ] && ok "merge_speakers.py: words are assigned to Speaker 1 / Speaker 2 by overlap" || no "merge output wrong" "$out"
ls "$KIT"/scripts/stt-diarize | grep -qiE '\.(wav|npy|pt|onnx|m4a|mp3)$' && no "audio or model file in stt-diarize" || ok "no audio, voiceprint or model files are shipped"
export HOME="$REALHOME"
echo "  localmodels: PASS $PASS FAIL $FAIL"
[ "$FAIL" -eq 0 ]
