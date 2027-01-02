---
name: talos-hands-free
description: Answers as audio while they can't look at a screen. Use for "hands free", "I'm driving", "going for a run", "send audio" or "read it to me".
---
# Driving
Set `voice_notes.driving_until` with `config_propose`: now plus the time they need (2 hours if they don't say, 12 at most), as a time with offset. After "Saved." Talos makes audio for every reply, but the phone reads it aloud only while the Driving screen is open. Tell them before they set off: open the menu, tap the three dots, then **Driving screen**, and tap Play if it asks. A link to it does not work. When they have arrived, set it to `null`.
If you get a card instead, or this is a thread's own session (it can't change this setting), or they aren't in the Talos app, use the way below.

# Everything else, like a walk
On: `python3 hooks/hands-free.py on 60` (minutes, up to 480). Off: `off`. Say until when it runs. If they are still busy when the time is up, extend it.

While it is on, every longer answer (320 characters or more) goes out as audio and as full text:
1. Write it for the ear: answer first, whole sentences, no links, tables or symbols.
2. In the Talos app, give it as `voice_text` (up to 1,500 characters) with the full answer as `text`.
3. If the reply says that made no audio, or in another app: `bash scripts/tts.sh file <file>.m4a "<text>"`, then send the audio with `files` and the same words as text.

Better one good clip than three small ones, at most four minutes. Something urgent goes out as text at once, the audio after it.
