#!/bin/sh
# Build-time only. Lets TEI itself download the pinned model into its own cache layout (so the image never needs the network again),
# waits until it is ready, stops it, and checks the weights file against the pinned sha256.
# Needs MODEL_ID, REVISION, WEIGHTS_FILE (the file TEI loads, relative to the snapshot) and WEIGHTS_SHA256 in the environment; HUGGINGFACE_HUB_CACHE says where the cache goes.
set -eu
: "${MODEL_ID:?}" "${REVISION:?}" "${WEIGHTS_FILE:?}" "${WEIGHTS_SHA256:?}" "${HUGGINGFACE_HUB_CACHE:?}"
mkdir -p "$HUGGINGFACE_HUB_CACHE"
PORT=8089 text-embeddings-router --json-output >/tmp/fetch.log 2>&1 &
pid=$!
i=0
until curl -fsS http://127.0.0.1:8089/health >/dev/null 2>&1; do
  i=$((i + 1))
  if ! kill -0 "$pid" 2>/dev/null || [ "$i" -gt 900 ]; then echo "model download failed:" >&2; tail -n 20 /tmp/fetch.log >&2; exit 1; fi
  sleep 1
done
kill "$pid"; wait "$pid" 2>/dev/null || true
snap="$HUGGINGFACE_HUB_CACHE/models--$(echo "$MODEL_ID" | sed 's#/#--#g')/snapshots/$REVISION"
[ -d "$snap" ] || { echo "no snapshot for revision $REVISION under $HUGGINGFACE_HUB_CACHE" >&2; exit 1; }
w="$snap/$WEIGHTS_FILE"
[ -e "$w" ] || { echo "no $WEIGHTS_FILE in the snapshot" >&2; ls -lR "$snap" >&2; exit 1; }
got="$(sha256sum "$w" | cut -d' ' -f1)"
[ "$got" = "$WEIGHTS_SHA256" ] || { echo "weights hash $got is not the pinned $WEIGHTS_SHA256" >&2; exit 1; }
rm -rf "$HUGGINGFACE_HUB_CACHE/.locks" /tmp/fetch.log
echo "weights ok: $MODEL_ID@$REVISION"
