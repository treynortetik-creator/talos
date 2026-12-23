"""recall_rg.py: finding a real ripgrep for scripts/recall.py, and the once-a-day stamp its notes use. Standard library only (python 3.9).

find_rg() resolves the binary once per process and keeps the answer in _RG_CACHE (a list a test can seed with None for "no ripgrep").
once_a_day(path) says True the first time it is asked on a given day and stamps the file; it never raises.
"""
import os
import shutil
import time

RG_TIMEOUT = 20
_RG_CACHE = []          # [path-or-None] once resolved


def _in_claude_code_install(real):
    """True when a real path sits inside a Claude Code install: a folder named claude-code, a .claude folder, or
    node_modules/@anthropic-ai/. A user or folder that merely has 'claude' in its name is not."""
    parts = real.split(os.sep)
    return "claude-code" in parts or ".claude" in parts or any(
        a == "node_modules" and b == "@anthropic-ai" for a, b in zip(parts, parts[1:]))


def find_rg():
    """A real ripgrep binary or None. Order: $TALOS_RG (when set it is the only candidate, so a missing file there forces
    the fallback), PATH, /opt/homebrew/bin/rg, /usr/local/bin/rg. A binary bundled inside Claude Code is never used (its
    path changes with every update, and the PATH entry may be a shell function's target)."""
    if _RG_CACHE:
        return _RG_CACHE[0]
    env = os.environ.get("TALOS_RG")
    cands = [env] if env else [shutil.which("rg"), "/opt/homebrew/bin/rg", "/usr/local/bin/rg"]
    found = None
    for c in cands:
        if not c or not os.path.isfile(c) or not os.access(c, os.X_OK):
            continue
        if not env and _in_claude_code_install(os.path.realpath(c)):
            continue
        found = c
        break
    _RG_CACHE.append(found)
    return found


def once_a_day(path):
    """True when the day-stamp file at `path` is not today's, and stamps it. Fail-soft: a folder that cannot be read or
    written (read-only install) just means the line may print again, never an error."""
    today = time.strftime("%Y-%m-%d")
    try:
        with open(path) as fh:
            if fh.read().strip() == today:
                return False
    except OSError:
        pass
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as fh:
            fh.write(today + "\n")
    except OSError:
        pass
    return True
