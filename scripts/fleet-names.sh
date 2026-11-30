#!/usr/bin/env bash
# The ONE definition of a name in refs/fleet/stop/<name> and of a ready branch's <name> (refs/heads/ready/<machine>/<name>). Sourced by
# scripts/pre-push.sh (the hook that lets stop refs through), scripts/land-broker.sh (which reads them) and scripts/fleet-stop.sh
# (which writes them): a copy of the rule in one place and a
# different one in another is how a ref gets pushed that nothing reads, or read that nothing should have let through.
#
#   . scripts/fleet-names.sh; fleet_name_ok "<name>"      0 when it is a name
#
# A name is 1-64 characters of letters, digits "." "_" "-", starting with a letter or digit, with no ".." and no ".lock" ending, and
# on one line: a newline is never part of a name (grep -x alone would match one line of two). "all" is a name too: it means everyone.
fleet_name_ok() {
  case "$1" in
    '' | *$'\n'* | *..* | *.lock) return 1 ;;
  esac
  printf '%s\n' "$1" | grep -Eqx '[A-Za-z0-9][A-Za-z0-9._-]{0,63}'
}
