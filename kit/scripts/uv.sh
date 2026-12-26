#!/bin/bash
# uv.sh UV ARGS...: run uv (a name on PATH or a full path). Every script of Talos that lets uv build something calls it through this file.
#
# Why: uv runs `git`, `python3` and `install_name_tool` (and a package built from source `cc`) from PATH. On a Mac without Apple's
# command line tools those are stubs that open the "install the developer tools?" window, also behind the setup. There, and only there,
# the folder uv-stand-ins goes first on the PATH of this one uv: the same names, each only says no, and uv does without them.
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/_talos_py.sh"
if talos_is_shim "${TALOS_TEST_SHIM_GIT:-/usr/bin/git}"; then
  export PATH="$HERE/uv-stand-ins:$PATH"
  # uv asks EVERY python3 on PATH, also the stub behind the stand-in: only its own Pythons then (uv takes one of these switches, not two)
  [ -n "${UV_MANAGED_PYTHON:-}${UV_NO_MANAGED_PYTHON:-}" ] || export UV_PYTHON_PREFERENCE="${UV_PYTHON_PREFERENCE:-only-managed}"
fi
exec "$@"
