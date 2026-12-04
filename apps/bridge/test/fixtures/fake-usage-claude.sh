#!/bin/sh
# A fake `claude` for the company-spend-meter tests (stream-json control requests on stdin). It never talks to anything. It records
# what it was given into $FAKE_DIR (argv NUL-separated, env, cwd, stdin, its pid, one line per call) and acts out $FAKE_DIR/mode:
#   ok        answer the initialize and the get_usage request with the line in $FAKE_DIR/stdout, then wait for stdin to close
#   child     as ok, but start a child that sleeps and keep running (the runner must kill both)
#   sleep     start a child that sleeps and wait for it, never answering (the timeout kills both)
#   huge      print far more than the output cap, then sleep
#   exit1     print an error and exit 1
#   silent    read the two requests and exit 0 with no answer
d="$FAKE_DIR"
echo "$$" > "$d/pid"
echo call >> "$d/calls"
: > "$d/argv"
for a in "$@"; do printf '%s\0' "$a" >> "$d/argv"; done
pwd -P > "$d/cwd"
env > "$d/env"
mode="$(cat "$d/mode")"
case "$mode" in
  sleep) sleep 60 & echo $! > "$d/child"; wait; exit 0 ;;
  huge) head -c 400000 /dev/zero | tr '\0' x; echo; sleep 60; exit 0 ;;
  exit1) echo oops >&2; exit 1 ;;
  silent) : > "$d/stdin"; read -r l1; read -r l2; printf '%s\n%s\n' "$l1" "$l2" > "$d/stdin"; exit 0 ;;
esac
: > "$d/stdin"
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$d/stdin"
  case "$line" in
    *'"initialize"'*) echo '{"type":"control_response","response":{"subtype":"success","request_id":"r0","response":{}}}' ;;
    *get_usage*)
      if [ "$mode" = child ]; then sleep 60 & echo $! > "$d/child"; fi
      cat "$d/stdout"
      echo
      if [ "$mode" = child ]; then wait; fi
      ;;
  esac
done
