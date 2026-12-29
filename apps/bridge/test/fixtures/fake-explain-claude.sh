#!/bin/sh
# Capture the security boundary of a single explainer call.
set -eu
printf '%s\0' "$@" > "$FAKE_DIR/argv"
env > "$FAKE_DIR/env"
cat > "$FAKE_DIR/stdin"
printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"result":"{}"}'
