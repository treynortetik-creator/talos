#!/bin/sh
# Start command prefix for the embed and rerank services (TEI). Railway's start command replaces the image's ENTRYPOINT, so it begins with this file.
# It refuses to run as root, takes TEI's API key from NYX_MODEL_KEY (32 or more bytes), picks the port and the listen address, runs the rest of the command,
# and keeps the key out of the log: TEI prints its whole start-up settings, API key included, so every line passes through a filter first (the key itself, and the whole api_key field whatever it holds).
set -eu
if [ "$(id -u)" = 0 ]; then echo "refusing to run as root: this image runs as an unprivileged user" >&2; exit 1; fi
key="${NYX_MODEL_KEY:-}"
if [ "$(printf %s "$key" | wc -c)" -lt 32 ]; then echo "NYX_MODEL_KEY must be set to at least 32 bytes" >&2; exit 1; fi
# Only letters, digits and . _ ~ + / = - : TEI prints a key with quotes, backslashes or control characters escaped, where no log filter would find it.
if [ "$(printf %s "$key" | tr -d 'A-Za-z0-9._~+/=-' | wc -c)" -ne 0 ]; then echo "NYX_MODEL_KEY may only hold letters, digits and . _ ~ + / = - (for example: openssl rand -hex 32)" >&2; exit 1; fi
export API_KEY="$key"
unset NYX_MODEL_KEY
export PORT="${PORT:-8080}"
# The weights are in the image. TEI still asks the model hub for optional files a model does not have; point it at a closed local port so nothing leaves the container.
export HF_HUB_OFFLINE=1 HF_ENDPOINT=http://127.0.0.1:1
# 0.0.0.0 by default; a legacy Railway environment (IPv6-only private network) sets NYX_MODEL_HOST=::
fifo="$(mktemp -u /tmp/tei-log.XXXXXX)"
mkfifo -m 600 "$fifo"
pat="$(printf %s "$key" | sed 's/[][\.*^$|/&]/\\&/g')"
sed -u -e "s|$pat|[key hidden]|g" -e 's/api_key: Some([^)]*)/api_key: Some([key hidden])/g' < "$fifo" &
filter=$!
"$@" --hostname "${NYX_MODEL_HOST:-0.0.0.0}" > "$fifo" 2>&1 &
svc=$!
trap 'kill -TERM "$svc" 2>/dev/null' TERM INT
code=0
while kill -0 "$svc" 2>/dev/null; do wait "$svc" || code=$?; done
wait "$filter" 2>/dev/null || true
rm -f "$fifo"
exit "$code"
