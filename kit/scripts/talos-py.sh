#!/bin/bash
# talos-py.sh SCRIPT.py [ARGS...]: run a kit python script with the right python3 (TALOS_PYTHON, else the PATH's, never Apple's
# install-dialog stub on a Mac with no command line tools; see _talos_py.sh).
#
# WHY A LAUNCHER: a restricted scheduled job may run only the exact commands in its allowed_tools, and those used to name `python3`,
# which on such a Mac is the stub. The rule now names this one fixed file and the script it runs, so the rule never has to name an
# interpreter path that moves when the app updates, and the pick is made when the job runs. Read-only: it only starts python.
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/_talos_py.sh"
PY="$(talos_py)" || { echo "talos-py: no python3 is available (the Talos app provides one; open it to finish setup)" >&2; exit 127; }
exec "$PY" "$@"
