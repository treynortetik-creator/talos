#!/usr/bin/env bash
export PYTHONDONTWRITEBYTECODE=1
set -uo pipefail
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
T="$(mktemp -d)" || exit 2
case "$T" in /*/*) ;; *) echo "suspicious temp dir '$T'" >&2; exit 2 ;; esac
trap 'rm -rf "$T"' EXIT
export HOME="$T/home" XDG_CONFIG_HOME="$T/cfg" XDG_STATE_HOME="$T/state" XDG_DATA_HOME="$T/data" TMPDIR="$T"
talos_test_sandbox "$T"
mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$XDG_STATE_HOME" "$XDG_DATA_HOME"
unset TALOS_UNATTENDED CHRONOS_RUN
for name in dream dream_checks corrections dream_bytes dream_privacy; do
  python3 -W ignore "$KIT/scripts/dream/tests/test_$name.py" || exit 1
done
python3 -c "import yaml" 2>/dev/null || exit 0
mkdir -p "$T/noyaml"
printf 'raise ImportError\n' > "$T/noyaml/yaml.py"
PYTHONPATH="$T/noyaml" python3 -W ignore "$KIT/scripts/dream/tests/test_dream_privacy.py"
