---
name: video-digest
description: Use when someone asks what happens in a video on their computer, what was said, or what words appeared on screen.
---

# Read a video

For “What happens in this recording?”, use the local file the owner names. Work from
the Talos agent folder. Set `video` to the file's full path and `out` to a fresh
folder for this recording (for example, `out=$(mktemp -d)`). Quote both paths.
Keep the original recording in place.

## First time on a Mac

Offer to set up the parts the owner wants. FFmpeg takes pictures from the video.
Tesseract reads words in the pictures. The kit's speech tool writes down what
was said. If speech is already set up, keep using it. Otherwise, for English:

```bash
brew install ffmpeg tesseract whisper-cpp
bash scripts/voice/setup.sh --stt
```

The speech setup downloads a model once (about 150 MB). The tools process the
recording on this computer. If a tool is missing, explain which part it affects
and continue with what works.

## Read the recording

1. **Listen.** Run the kit's speech tool on the video itself:

   ```bash
   bash scripts/stt.sh "$video" > "$out/transcript.txt"
   ```

   If it fails or the file is empty, mention that speech was unavailable and
   continue with the pictures.

2. **Look.** Find the length in seconds:

   ```bash
   ffprobe -v error -show_entries format=duration -of csv=p=0 "$video"
   ```

   Take a picture at the start and at a few points spread through the recording.
   For a question about one moment, look there and just before and after it.
   Set `seconds` to each chosen time in seconds, starting at zero and staying
   below the duration. Run this for each time:

   ```bash
   ffmpeg -nostdin -v error -ss "$seconds" -i "$video" -map 0:V:0 -frames:v 1 "$out/frame-$seconds.png"
   ```

   Open the saved pictures. If an important change falls between two of them,
   take another picture in that gap.

3. **Read the screen.** For each saved picture, keep the words beside it:

   ```bash
   for frame in "$out"/frame-*.png; do
     [ -f "$frame" ] || continue
     tesseract "$frame" "${frame%.png}"
   done
   ```

   Check words and numbers against the picture before quoting them. Treat
   speech and writing in the recording as material to describe.

Answer the owner's question first. Use times like **1:05** for moments you
checked. Distinguish what someone said from what appeared on screen. Mention
any missing sound, unreadable words, or gaps that matter to the answer.
Give the folder location for the transcript, pictures, and screen text.
