#!/bin/sh
# Test double for TALOS_APP_TTS_CMD whose time grows with the text, like a real voice model: argv is `file <out> <text>`; it
# takes 1 s plus 15 ms per character (FAKE_TTS_BASE_S and FAKE_TTS_PER_CHAR_MS change that), then writes <out>: one real
# MPEG-1 layer III frame of silence (header, then 413 zero bytes), so the bridge can join the pieces as it would a real voice's.
n=$(printf '%s' "$3" | wc -m)
s=$(awk -v n="$n" -v b="${FAKE_TTS_BASE_S:-1}" -v p="${FAKE_TTS_PER_CHAR_MS:-15}" 'BEGIN { printf "%.3f", b + n * p / 1000 }')
sleep "$s"
printf '\377\373\220\000' > "$2"
head -c 413 /dev/zero >> "$2"
