# named-launcher.sh: the small file "Talos" that launchd starts the scheduler through (install.sh and refresh-live.sh source this).
#
# macOS shows the first program of a login item by its file name: "bash" for the tick and for its page. So both start through a file
# named "Talos" that hands its arguments to bash. It sits beside the plists: outside the checkout, so an older version put back still
# finds it, and where no agent may write. A new file each time would bring macOS's notice again: it is written only when it differs.
# launchd cannot fall back by itself when that file is gone. The Talos app's bridge notices it (apps/bridge/src/schedules/
# scheduler-copy.ts, starterGone) and runs refresh-live.sh, and the installer then makes it again, or starts bash directly.
# macOS bash 3.2 safe.

CHRONOS_NAMED="${CHRONOS_LAUNCHAGENTS_DIR:-$HOME/Library/LaunchAgents}/Talos"

# 0 when the file is exactly what is written here: a plain file, not a link, that can be run.
# The text is also in apps/bridge/src/schedules/scheduler-copy.ts (STARTER): change both.
chronos_named_ok() {
  local n="$CHRONOS_NAMED"
  [ -f "$n" ] && [ ! -L "$n" ] && [ -x "$n" ] && printf '%s\n' '#!/bin/bash' \
    '# Starts the Talos scheduler, so that macOS shows it as "Talos" (written by the Chronos installer).' \
    'exec /bin/bash "$@"' | cmp -s - "$n"
}

# 0 when the file is there (made now if need be) and can be run
chronos_named_launcher() {
  local n="$CHRONOS_NAMED"
  if ! chronos_named_ok; then
    if [ -d "$n" ]; then echo "$n is a folder" >&2; return 1; fi
    rm -f "$n.new" && printf '%s\n' '#!/bin/bash' \
      '# Starts the Talos scheduler, so that macOS shows it as "Talos" (written by the Chronos installer).' \
      'exec /bin/bash "$@"' > "$n.new" && chmod 755 "$n.new" && mv -f "$n.new" "$n" || return 1
  fi
  "$n" -c :
}

# chronos_entry_ours PLIST LABEL PYTHON DIR...: 0 only when the whole entry, read as data, is what an installer wrote on this machine for
# a scheduler in one of the DIRs. Every key and value counts; one more, one less, another value or a file that can't be read means
# somebody made it their own, and it is not to be rewritten, reloaded or unloaded. What is accepted is every template that has shipped
# (launchd/*.plist.tmpl): change a template and the one before stays listed here.
chronos_entry_ours() {
  local plist="$1" label="$2" py="$3"
  shift 3
  [ -n "$py" ] || return 1
  "$py" - "$plist" "$label" "$py" "$CHRONOS_NAMED" "$@" 2>/dev/null <<'PYEOF'
import os, plistlib, shutil, sys

path, label, py, named = sys.argv[1:5]
dirs = {os.path.realpath(d) for d in sys.argv[5:] if d}


def same(a, b):   # 1, 1.0 and true are equal to Python and are not the same entry
    if type(a) is not type(b):
        return False
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(same(a[k], b[k]) for k in a)
    if isinstance(a, list):
        return len(a) == len(b) and all(map(same, a, b))
    return a == b


if os.path.islink(path) or not os.path.isfile(path):
    sys.exit(1)
with open(path, "rb") as f:
    have = plistlib.load(f)
kind = label.rsplit(".", 1)[-1]
tail = {"tick": "/bin/chronos-tick.sh", "ui": "/ui/server.py"}[kind]
args = have["ProgramArguments"]
first, script = args[0], args[-1]
run = script[: -len(tail)]
if first not in ("/bin/bash", named) or not script.endswith(tail) or os.path.realpath(run) not in dirs:
    sys.exit(1)
home = os.environ["HOME"]
logs = home + "/.chronos/logs/"
env = {"CHRONOS_CONFIG": os.environ.get("CHRONOS_CONFIG") or home + "/.config/chronos/config.json"}
want = {"Label": label, "EnvironmentVariables": env, "RunAtLoad": True, "AbandonProcessGroup": True, "ProcessType": "Background"}
if kind == "tick":
    want.update(ProgramArguments=[first, script], StartInterval=300,
                StandardOutPath=logs + "launchd.out", StandardErrorPath=logs + "launchd.err")
    wants = [want]   # as first shipped, with bash
    for app in ("", os.environ.get("TALOS_PYTHON", "")):   # since the tick was given the app's python
        wants.append(dict(want, EnvironmentVariables=dict(env, TALOS_PYTHON=app)))
    if first == named:
        wants = wants[1:]
    wants += [dict(w, ThrottleInterval=1) for w in wants[-2:]]   # since the bridge asks for a look at a job's time
else:
    pythons = (py, os.environ.get("TALOS_PYTHON"), "/usr/bin/python3", shutil.which("python3"))
    want.update(WorkingDirectory=run + "/ui", KeepAlive=True, ThrottleInterval=10,
                StandardOutPath=logs + "ui.out", StandardErrorPath=logs + "ui.err")
    wants = [dict(want, ProgramArguments=[first, "-c", 'exec "$0" "$1"', p, script]) for p in pythons if p]
sys.exit(0 if any(same(have, w) for w in wants) else 1)
PYEOF
}

# chronos_starts_wrong TICKFILE PYTHON DIR...: 0 when launchd starts the tick through that file and it is not right, or still through
# bash although the file can be made, and the entry is ours as a whole (chronos_entry_ours). 2 when it would be, but the entry was
# changed: it is left as it is (a wrong file it names is still put back). 1 when there is nothing to do.
chronos_starts_wrong() {
  local tick="$1" py="$2" through=""
  shift 2
  if grep -qF "<string>$CHRONOS_NAMED</string>" "$tick" 2>/dev/null; then
    through=named
    chronos_named_ok && "$CHRONOS_NAMED" -c : 2>/dev/null && return 1
  else
    grep -qF '<string>/bin/bash</string>' "$tick" 2>/dev/null || return 1
  fi
  if ! chronos_entry_ours "$tick" io.github.chronos.tick "$py" "$@"; then
    [ -z "$through" ] || chronos_named_launcher
    return 2
  fi
  [ -n "$through" ] || chronos_named_launcher
}
