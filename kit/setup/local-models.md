# Suggested local models (all optional)

Talos works with none of these. Each one is a suggestion that makes one thing better (a nicer voice, a more accurate
transcript, smarter search), and each is installed only if you run its command or pass its flag. The exception is memory search:
the root `./install.sh` downloads its model and the reranker for a new agent (`--no-memory-search` skips both). Everything runs on your machine; no
audio or text leaves it.

## Summary

| Model | Role | RAM | Disk | Needs Apple Silicon | Required? |
|---|---|---|---|---|---|
| Parakeet TDT 0.6B v2 (parakeet-mlx) | speech-to-text, English | not measured | about 2.3 GB model cache (author's measurement) plus Python packages | yes | no |
| sherpa-onnx diarization | label who spoke | not measured | not measured (small next to Parakeet) | no (the transcription half needs it) | no |
| whisper.cpp base.en / small.en | speech-to-text fallback | not measured | about 150 MB / 490 MB model, plus the `whisper-cpp` program | no | no |
| Qwen3-TTS 1.7B via mlx-audio | voice cloning from your own clip | not measured | not measured; check the model page | yes | no |
| Kokoro-82M | neural text-to-speech | not measured | about 350 MB (325 MB model, 28 MB voices) | no | no |
| macOS `say` | text-to-speech, last resort | negligible | none, ships with macOS | no | no |
| bge-base / bge-small via fastembed + sqlite-vec | semantic memory search | not measured | about 210 MB / 67 MB model, shared venv about 160 MB | no | no |
| bge-reranker-v2-m3 (int8 ONNX) | optional re-sort of search results (`recall.py --rerank`) | about 1.7 GB of RAM, 15-40 s a query on 4 CPUs | about 571 MB | no | no |

## What you get with nothing installed

- **Voice out:** `bash scripts/tts.sh play "text"` and `file out.m4a "text"` use macOS `say`. Not pretty, fully working.
- **Voice in:** `bash scripts/stt.sh note.ogg` prints a message listing your two options and exits; nothing else breaks.
  Audio files can still be listened to by you.
- **Memory search:** `scripts/recall.py` uses plain text search (grep style). Fast, exact words only.
- **Speaker labels:** `scripts/stt-diarize/diarize_transcribe.sh` says which pieces are missing and how to add them.

Set the variables on this page in front of the command or in your shell profile, not in `.claude/settings.json`: with one of them there,
threads in the agent's folder don't start.

## Speech to text

Order tried by `scripts/stt.sh`: Parakeet if installed, then whisper.cpp. Force one with `TALOS_STT=parakeet|whisper`
(default `auto`). If Parakeet fails in auto mode, whisper.cpp is tried.

### Parakeet TDT 0.6B v2 (preferred when present)

- **What:** NVIDIA's English speech recognition model, run on the Mac GPU through `parakeet-mlx` (weights
  `mlx-community/parakeet-tdt-0.6b-v2`).
- **For:** audio recordings, meeting recordings, anything you want transcribed accurately. It also gives word timings, which
  the speaker-labelling extra needs.
- **Needs:** Apple Silicon, `ffmpeg`, Python 3.10+ (uv manages one for you). Model cache about 2.3 GB (author's
  measurement). RAM: not measured.
- **Intel Macs:** not supported. Use whisper.cpp.
- **Install (opt-in):** `bash scripts/voice/setup.sh --parakeet` (add `--dry-run` first). It builds a dedicated venv at
  `~/.local/share/talos/venv-stt` with `parakeet-mlx==0.5.3` (the version tested) and pre-fetches the model into
  `~/.local/share/talos/models/hf`. Nothing is installed system-wide.
- **Talos uses it:** `scripts/stt.sh <audio>` automatically.
- **Without it:** whisper.cpp, below.
- **Licence:** NVIDIA's model; the Hugging Face listing for the MLX conversion shows CC-BY-4.0 (checked 2026-10-28). Read the model card before use.

### whisper.cpp (fallback, works on Intel too)

- **What:** the C++ port of OpenAI Whisper. Models `base.en` (about 150 MB) and `small.en` (about 490 MB, better).
- **Install (opt-in):** `brew install whisper-cpp ffmpeg`, then `bash scripts/voice/setup.sh --stt` (or `--stt small.en`).
- **Talos uses it:** `scripts/stt.sh <audio> [model]`. It can silently drop words on a long file: for long recordings
  prefer Parakeet or split the file yourself.
- **Without it:** `stt.sh` prints the "no engine installed" message.
- **Licence:** MIT for whisper.cpp; check the model page for the weights.

### Speaker labels: sherpa-onnx diarization (extra)

- **What:** works out who spoke when (pyannote segmentation 3.0 plus a small speaker-embedding model, run by
  `sherpa-onnx`), then merges that with Parakeet's word timings.
- **For:** meetings and interviews: `bash scripts/stt-diarize/diarize_transcribe.sh meeting.m4a 3` prints
  `[00:01:05] Speaker 2: ...` lines. Labels are by first appearance; rename them by hand.
- **Tell it the number of speakers when you know it.** Automatic counting can find
  far too many. About 5-10 minutes of CPU for 10 minutes of audio on an M1 laptop.
- **Needs:** `--parakeet` as well (Apple Silicon) for the transcript. `--diarize` alone installs only the speaker half,
  which has no Apple Silicon requirement.
- **Install (opt-in):** `bash scripts/voice/setup.sh --parakeet --diarize`. Adds `sherpa-onnx==1.13.8` and `soundfile` to the
  same `venv-stt`, and downloads two small models into `~/.local/share/talos/models/diarization`.
- **Without it:** the script lists what is missing and exits. `stt.sh` is unaffected.
- **Licence and consent:** read each model page. Recording and labelling people is a consent question as well as a
  technical one.

## Text to speech

Order tried by `scripts/tts.sh`: Qwen3-TTS, then Kokoro, then macOS `say`, skipping any that is not installed.
Choose with `TALOS_TTS=qwen|kokoro|say|auto` (default `auto`). A forced engine that is missing is an error; in auto mode
a failing engine falls through to the next. `play` and `file out.m4a "text"` work the same whichever engine speaks.

### Qwen3-TTS 1.7B, voice cloning (preferred when set up)

- **What:** Qwen's text-to-speech model, run through `mlx-audio` (model `mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit`;
  override with `TALOS_QWEN_MODEL`). It speaks in the voice of a short reference recording, so the voice stays the same
  from message to message.
- **Your voice, your responsibility:** Talos ships no voice files and no reference audio, and never will. You must supply
  your OWN reference clip, of a voice you have the right to clone (your own, or someone who agreed in writing). Cloning
  a voice without permission can be illegal and is unkind. Also read the model card's licence yourself before use.
- **Where the clip goes:** `${XDG_CONFIG_HOME:-~/.config}/talos/voice/ref.wav` (a short, clean, single-speaker recording)
  and `ref.txt` (exactly the words spoken in it). With no clip, Qwen is skipped with a one-line note on stderr.
- **Needs:** Apple Silicon (MLX), Python 3.10+. RAM and disk: not measured; check the model page.
- **Intel Macs:** not supported. Use Kokoro or `say`.
- **Install (opt-in):** `bash scripts/voice/setup.sh --qwen` (add `--dry-run` first). Dedicated venv at
  `~/.local/share/talos/venv-qwen`; model in `~/.local/share/talos/models/hf`. `mlx-audio` is not version-pinned.
- **Talos uses it:** `scripts/tts.sh` through `scripts/voice/qwen_tts.py`.
- **Without it:** Kokoro, then `say`.

### Kokoro-82M (the middle option)

- **What:** a small neural voice that runs through ONNX on any Mac. About 350 MB: the 325 MB model plus 28 MB of voices.
  Default voice `af_heart`; `TALOS_TTS_VOICE` picks another (`am_adam`, `am_michael`, `bf_emma`, `bm_george`...).
- **Speed:** about 7 seconds per clip on the author's 16 GB M1 laptop.
- **Needs:** Python 3.10+ (the shared Talos venv). Works on Intel Macs.
- **Install (opt-in):** `bash scripts/voice/setup.sh --kokoro`, or `./install.sh --with-voice`.
- **Without it:** `say`.
- **Licence:** check the model page.

### macOS `say` (last resort)

Ships with macOS; no setup. `TALOS_SAY_VOICE` picks a system voice.

## Semantic memory search

`bge-base-en-v1.5` or `bge-small-en-v1.5`, run by `fastembed`, and the bge-reranker-v2-m3 reranker: install, flags, costs and removal are in
[`memory-search.md`](memory-search.md). Licences: check the model pages (the reranker is the community export `onnx-community/bge-reranker-v2-m3-ONNX`).

## Removing things

Delete what you installed: `~/.local/share/talos/venv-qwen`, `venv-stt`, `models/hf`, `models/diarization`,
`models/kokoro`, `models/ggml-*.bin`, and your own `~/.config/talos/voice/` clip. Nothing else was changed.
Keep the shared `venv` if memory search uses it.
