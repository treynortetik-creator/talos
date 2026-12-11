#!/bin/sh
# Starts as root only to make the volume writable (a Railway volume is mounted root-owned), then runs everything as the unprivileged postgres user.
set -e
if [ "$(id -u)" = 0 ]; then
  # Resolve the path first (.., //, symlinks), then allow only the volume: /backups and below. Anything else is refused before an owner is changed.
  dir="$(realpath -m -- "${NYX_BACKUP_DIR:-/backups}")"
  case "$dir" in
    /backups|/backups/*) ;;
    *) echo "refusing to change the owner of '${NYX_BACKUP_DIR:-/backups}' (resolves to '$dir'): the backup folder must be /backups or below it" >&2; exit 1;;
  esac
  mkdir -p "$dir"
  chown -R postgres "$dir" 2>/dev/null || echo "note: could not change the owner of $dir (a read-only mount?); continuing" >&2
  exec gosu postgres "$@"
fi
exec "$@"
