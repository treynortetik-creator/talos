#!/usr/bin/env python3
"""hands-free.py: while the user is driving, walking or working out, a long reply must be listenable.

WHY. "Send me audio for the next hour" is a preference an agent honours while it is thinking about it and drops when a
turn runs long, and the person finds out mid-run. The trigger is decidable (a mode file with an expiry), the
discharge is observable (did the reply carry audio, yes or no) and the correct action is constant (attach
audio), which is exactly when a hook fits better than a rule.

ROLES (argv[1]):
  on [minutes]   start or extend the window (default 60, at most 480). The agent runs this when the user asks.
  off            end it now
  status         print the minutes left (exit 0 while active, 1 when not)
  note           PostToolUse (the channel reply tools): record whether that reply carried audio: a file, or a `voice_text`
                 (the Talos app speaks it) unless the tool answered that it made no sound
  check          Stop: while the window is open, block a turn whose chat replies were substantive text with no audio

Only replies of MIN_CHARS or more are required to be audio: a four-second clip saying "on it" is worse than reading
it.

THE OTHER HALF (1.2): audio ALWAYS goes out with the full text, never a caption. A listener who cannot look at the
screen right now still wants to read it later, or skim it at a red light, and an audio-only message cannot be searched,
copied or quoted. So `note` also counts the text that travelled with the audio in the same turn, and `check` blocks ONCE
when audio went out with fewer than MIN_TEXT_WITH_AUDIO characters of text, telling the agent to send the narration text
as chat messages (about 1,500 characters each) before finishing.

Needs a chat channel (the Talos app or iMessage) and scripts/tts.sh to make the audio. Blocks at most twice for
text-only replies, once for caption-only audio, then gives up. FAILS OPEN, ALWAYS. Kill switch: hands-free.off
"""
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import _talos_common as C  # noqa: E402

KILL_NAME = "hands-free.off"
DEFAULT_MIN = 60
MIN_CHARS = 320
MIN_TEXT_WITH_AUDIO = 200       # audio must travel with at least this much text (the full narration, not a caption)
MAX_BLOCKS = 2
AUDIO_EXT = (".mp3", ".m4a", ".wav", ".ogg", ".opus", ".aiff")
REPLY_TOOLS = ("plugin_imessage_imessage__reply", "mcp__talos-app__reply")
VOICE_TOOL = "mcp__talos-app__reply"            # the one reply tool that turns `voice_text` into audio
NO_VOICE = "voice_text made no audio"           # its answer when no voice is set up (apps/bridge/src/tools/send.ts)


def mode_path():
    return os.path.join(C.state_dir(), "hands-free.json")


def debt_path():
    return os.path.join(C.state_dir(), "hands-free-debt.json")


def turn_path():
    """Per-turn record: did audio go out, and how much text went with it. Deleted by `check` at the end of every turn."""
    return os.path.join(C.state_dir(), "hands-free-turn.json")


def active():
    d = C.load_json(mode_path())
    if not d:
        return None
    if time.time() > float(d.get("until", 0)):
        C.drop(mode_path())
        return None
    return d


def role_on(argv):
    mins = DEFAULT_MIN
    if len(argv) > 2:
        try:
            mins = max(1, min(480, int(argv[2])))
        except ValueError:
            pass
    C.save_json(mode_path(), {"until": time.time() + mins * 60, "minutes": mins})
    print("hands-free ON for %d minutes: long chat replies must carry audio (`voice_text` in the Talos app, "
          "or scripts/tts.sh file out.m4a \"...\")." % mins)


def role_status():
    d = active()
    if not d:
        print("hands-free is off")
        sys.exit(1)
    print("hands-free ON, %d minutes left" % max(1, int((float(d["until"]) - time.time()) // 60)))


def role_note(data):
    if not active():
        return
    name = str(data.get("tool_name") or "")
    if not any(t in name for t in REPLY_TOOLS):
        return
    ti = data.get("tool_input") or {}
    text = str(ti.get("text") or "")
    files = ti.get("files") or []
    has_file = any(str(f).lower().endswith(AUDIO_EXT) for f in files if isinstance(f, (str, os.PathLike)))
    voice = str(ti.get("voice_text") or "").strip() if VOICE_TOOL in name else ""
    if NO_VOICE in json.dumps(data.get("tool_response"), default=str):
        voice = ""
    turn = C.load_json(turn_path()) or {}
    turn["audio"] = bool(turn.get("audio")) or has_file
    # a short spoken line may go with a short text; a longer one, like a file, needs its full text
    turn["full_text"] = bool(turn.get("full_text")) or has_file or len(voice) >= MIN_TEXT_WITH_AUDIO
    turn["text"] = int(turn.get("text", 0)) + len(text)
    turn["blocks"] = int(turn.get("blocks", 0))
    C.save_json(turn_path(), turn)
    debt = C.load_json(debt_path())
    if turn["audio"] or voice or turn["blocks"]:
        # a file meets the whole turn, its full text may follow; a spoken line meets its own reply and what came before,
        # and after `check` asked for its full text (blocks), that text too
        C.drop(debt_path())
    elif len(text) >= MIN_CHARS:
        # keep the block count: re-saving a fresh debt every call would reset it and defeat the give-up guard
        C.save_json(debt_path(), {"ts": time.time(), "blocks": int(debt.get("blocks", 0)), "chars": len(text)})


def role_check(data):
    turn = C.load_json(turn_path())
    if turn and active() and turn.get("full_text") and int(turn.get("text", 0)) < MIN_TEXT_WITH_AUDIO:
        if int(turn.get("blocks", 0)) >= 1:
            C.drop(turn_path())          # blocked once already: give up rather than trap the session
            return
        turn["blocks"] = 1
        C.save_json(turn_path(), turn)
        print(json.dumps({"decision": "block", "reason": (
            "HANDS-FREE: audio went out with only a caption (%d characters of text). The rule is audio WITH the full "
            "text, so it can be read later or skimmed: send the full narration text, word for word what the audio says, "
            "as chat message(s) now (split near 1,500 characters on paragraph breaks), then finish. This blocks once."
            % int(turn.get("text", 0)))}))
        return
    C.drop(turn_path())
    if not active():
        C.drop(debt_path())
        return
    d = C.load_json(debt_path())
    if not d:
        return
    if data.get("stop_hook_active") and int(d.get("blocks", 0)) > 0:
        C.drop(debt_path())
        return
    n = int(d.get("blocks", 0)) + 1
    if n > MAX_BLOCKS:
        C.drop(debt_path())
        return
    d["blocks"] = n
    C.save_json(debt_path(), d)
    print(json.dumps({"decision": "block", "reason": (
        "HANDS-FREE MODE is on: the user asked for listenable replies. Your last chat reply was %d characters of text "
        "with no audio attached. Write a short spoken version (what you would say out loud, not a raw read of the "
        "text). In the Talos app, give it as the reply tool's `voice_text` (up to 1,500 characters). If that made no "
        "audio, or on another channel, render it with `bash scripts/tts.sh file <name>.m4a \"<narration>\"`, and send it "
        "with the reply tool's "
        "`files` argument, THEN send the full narration text as chat message(s) too. This blocks at most once more, "
        "then gives up." % int(d.get("chars", 0)))}))


def main():
    role = sys.argv[1] if len(sys.argv) > 1 else ""
    if role == "off":
        C.drop(mode_path())
        C.drop(debt_path())
        C.drop(turn_path())
        print("hands-free off")
        return
    if role == "on":
        role_on(sys.argv)
        return
    if role == "status":
        role_status()
        return
    if C.killed(KILL_NAME):
        return
    data = C.read_stdin()
    {"note": role_note, "check": role_check}.get(role, lambda _: None)(data)


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception:
        pass            # fail open, always
