#!/usr/bin/env python3
"""kokoro_tts.py: render text to a WAV with the Kokoro-82M ONNX model (local, on-device). Optional voice engine.

    ~/.local/share/talos/venv/bin/python scripts/voice/kokoro_tts.py out.wav "text to speak" [voice]
    ~/.local/share/talos/venv/bin/python scripts/voice/kokoro_tts.py --serve [voice]

Either form also takes `--models DIR` (where kokoro-v1.0.onnx and voices-v1.0.bin are; the app's own download uses it) and
`--voice NAME` (the same as the trailing voice argument), in any position.

`--serve` loads the model once and stays running (Talos read aloud, TALOS_APP_TTS_SERVE=1, through `tts.sh file --serve`):
it prints `ready`, then for each JSON line on stdin, {"id": "<id>", "out": "<file>", "text": "<words>"}, writes that file
(.wav or .aiff directly; .m4a with afconvert or ffmpeg; .mp3 with ffmpeg) and answers one line, `ok <id>` or
`error <id> <why>`. It ends when stdin closes.

Needs `kokoro-onnx` and `soundfile` in the shared Talos venv and the two model files in
~/.local/share/talos/models/kokoro/ (scripts/voice/setup.sh --kokoro installs all of it). scripts/tts.sh calls this
and falls back to macOS `say` if anything is missing. Default voice: af_heart (a US English voice); others include
af_bella, am_adam, am_michael, bf_emma, bm_george.
"""
import os
import sys


MODELS_OVERRIDE = None


def lang_for(voice):
    """Kokoro voice ids start with the accent: b* is British English (bf_emma, bm_george), the rest US."""
    return "en-gb" if str(voice).startswith("b") else "en-us"


def models_dir():
    if MODELS_OVERRIDE:
        return MODELS_OVERRIDE
    base = os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")
    return os.path.join(base, "talos", "models", "kokoro")


def load():
    from kokoro_onnx import Kokoro
    d = models_dir()
    return Kokoro(os.path.join(d, "kokoro-v1.0.onnx"), os.path.join(d, "voices-v1.0.bin"))


def convert(wav, out):
    """Turns the WAV Kokoro wrote into `out`'s format (the same tools tts.sh uses)."""
    import shutil
    import subprocess
    ext = out.rsplit(".", 1)[-1].lower()
    if ext == "m4a" and shutil.which("afconvert"):
        cmd = ["afconvert", "-f", "m4af", "-d", "aac", wav, out]
    elif ext in ("m4a", "mp3") and shutil.which("ffmpeg"):
        cmd = ["ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-i", wav, out]
    else:
        raise RuntimeError("no converter for ." + ext)
    subprocess.run(cmd, check=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def serve(voice):
    import json
    import tempfile
    import soundfile as sf
    k = load()
    print("ready", flush=True)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        rid = "-"
        try:
            req = json.loads(line)
            # the answer names the request it answers, so a stray line is never taken for it
            rid = "".join(str(req.get("id", "-")).split())[:64] or "-"
            out, text = str(req["out"]), str(req["text"])
            if not text.strip():
                raise ValueError("no text")
            samples, rate = k.create(text, voice=voice, speed=1.0, lang=lang_for(voice))
            ext = out.rsplit(".", 1)[-1].lower()
            if ext in ("wav", "aiff"):
                sf.write(out, samples, rate, format=ext.upper())
            else:
                with tempfile.TemporaryDirectory() as tmp:
                    wav = os.path.join(tmp, "out.wav")
                    sf.write(wav, samples, rate)
                    convert(wav, out)
            print("ok " + rid, flush=True)
        except Exception as e:  # one piece failed: say so and keep serving
            print("error " + rid + " " + (" ".join(str(e).split())[:200] or "failed"), flush=True)


def take_flag(args, name):
    """Removes `name VALUE` from args and returns VALUE (None when absent)."""
    if name in args:
        i = args.index(name)
        if i + 1 < len(args):
            value = args[i + 1]
            del args[i:i + 2]
            return value
    return None


def main():
    global MODELS_OVERRIDE
    args = sys.argv[1:]
    MODELS_OVERRIDE = take_flag(args, "--models")
    flag_voice = take_flag(args, "--voice")
    if args and args[0] == "--serve":
        serve(flag_voice or (args[1] if len(args) > 1 else "af_heart"))
        return
    if "--serve" in args:  # the app puts --serve last, after its own flags
        args.remove("--serve")
        serve(flag_voice or (args[0] if args else "af_heart"))
        return
    if len(args) < 2:
        sys.exit('usage: kokoro_tts.py out.wav "text" [voice]')
    out, text = args[0], args[1]
    voice = flag_voice or (args[2] if len(args) > 2 else "af_heart")
    import soundfile as sf
    k = load()
    samples, rate = k.create(text, voice=voice, speed=1.0, lang=lang_for(voice))
    sf.write(out, samples, rate)
    print(out)


if __name__ == "__main__":
    main()
