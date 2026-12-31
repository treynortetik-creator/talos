---
name: talos-hands-free
description: The user is driving, walking, working out or otherwise cannot look at a screen. Every substantial chat reply ships as audio WITH the full text until the window expires. Use when they say "hands free", "I'm driving", "going for a run", "send audio", "read it to me", or ask for audio for the next hour.
---

# Hands-free mode

**Trigger this when the user says** "hands free", "I'm driving", "heading to the gym", "send me audio", "read it to me",
or anything that clearly means they cannot read a screen for a while. If you are unsure, ask in one line; do not make
them remember to ask.

It needs a phone channel (the Talos app or iMessage) and a way to make audio (`scripts/tts.sh` works with macOS `say` and
nothing else installed; the better voices are optional, see `setup/local-models.md`).

## Driving: Talos's own Driving mode

Set `voice_notes.driving_until` with `config_propose`: now plus the time they need (2 hours if they don't say, 12 at most), as an ISO
time with offset. When the result says "Saved.", Talos makes audio for every reply, but the phone reads it aloud only once the Driving
screen is open there. Tell them before they set off: open the menu, tap the three dots, then **Driving screen**, and tap Play if it
asks. A link to it does not work. They have arrived, or say stop: set it to `null`. Use the window below instead when the result is a
card (they can't tap now), outside the Talos app, and in a thread's own session, which can't change this setting.

## Everything else: the window

```bash
python3 hooks/hands-free.py on 60       # minutes; default 60, at most 480
python3 hooks/hands-free.py status
python3 hooks/hands-free.py off
```

Confirm in one short line with the end time, then work normally.

## What the window does (the hook enforces both halves)

While it is on, `hooks/hands-free.py` blocks a turn from ending when:

1. **a substantial chat reply went out as text only** (320 characters or more). Shorter ones may stay text;
2. **audio went out with less than about 200 characters of text.** **Audio always travels with the full text**, not a caption:
   they will want to read, search or quote it later.

It blocks once or twice, then lets go. Kill switch: `hands-free.off` (state folder), `TALOS_HANDS_FREE_OFF=1`, or the Chronos
Control Room.

## How to produce the audio

1. Write an **ear-optimized narration**: conversational, answer first, no markdown, no URLs, no tables, no `[[wikilinks]]`,
   dashes turned into commas. **Never read a markdown file aloud verbatim**; a raw read is unlistenable.
2. In the Talos app, give it as `voice_text` with the reply (up to 1,500 characters), the full text as `text`, and you are
   done. If the reply says that made no audio, or on another channel, render it: `bash scripts/tts.sh file narration.m4a "<the narration>"` (or pipe a file in with `-` as the text).
3. Send that audio with the channel reply tool's `files` argument, **and send the full narration text** as chat message(s)
   with it: word for word what the audio says, split near 1,500 characters on paragraph breaks, plain text (chat
   clients show markdown as raw characters).
4. If a render matters, play it back through `scripts/stt.sh` once. A transcription that drops a sentence means "transcribe
   that segment again", not "the render failed".

## Judgment that stays yours

- **Batch.** One substantial clip beats three in five minutes.
- **Length.** Keep clips under about four minutes. Past that, split, or write a file for later and say so.
- **Urgency still wins.** Something genuinely time-critical goes out immediately, text first, audio after.
- **The window is a default, not a promise.** If they are clearly still busy, extend it rather than letting it lapse mid-
  conversation. If they start typing full replies again, ask whether to turn it off.

## Related

- `hooks/channel-debt.py`: the same pattern for replying on the channel at all
- `setup/local-models.md`: the optional voices
