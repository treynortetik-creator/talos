case ${TALOS_PYTHON:-} in /*/bin/*) export PATH="${TALOS_PYTHON%/*/*}/agent-bin:$PATH" ;; esac
