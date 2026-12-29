#!/usr/bin/env bash
# Refuses a built app that carries the builder's paths: $HOME, "/Users/" (any case), or the checkout's absolute path, in ANY file of
# it (binaries, Info.plist, hooks, scripts): a file it cannot read fails the check, never passes it.
# Usage: path-leak-check.sh <app or folder or file> [checkout path]   exit 0 clean, 1 found, 2 a file or folder could not be read, 64 bad use.
# Reads raw bytes: `strings` skips the linker's debug-map names (the symbol table), which is where these paths sit.
# Prints a count and a file name only, never the matched text (it holds a user name).
set -uo pipefail
TARGET="${1:-}"; CHECKOUT="${2:-}"
[ -n "$TARGET" ] && [ -e "$TARGET" ] || { echo "path-leak-check: usage: path-leak-check.sh <app, folder or file> [checkout path]" >&2; exit 64; }
find "$TARGET" -type f -print0 | perl -0 -e '
use strict;
my ($target, @paths) = @ARGV;
@paths = map { lc } grep { length && $_ ne "/" } @paths;
my ($total, $first) = (0, "");
while (my $file = <STDIN>) {
  chomp $file;
  my $name = $file;
  $name =~ s{^\Q$target\E/}{};
  local $/;
  my $error = "path-leak-check: could not read $name; nothing is known clean\n";
  open my $fh, "<", $file or do { warn $error; exit 2 };
  local $! = 0;
  my $data = <$fh>;
  if ($!) { warn $error; exit 2 }
  $data =~ tr/A-Z/a-z/;
  my $n = () = $data =~ m{(^|[^a-z0-9_])/users/[a-z0-9._-]+/}g;
  for my $path (@paths) { $n += () = $data =~ /\Q$path\E/g }
  $first = $name if $n && !$total;
  $total += $n;
}
if ($total) {
  warn "path-leak-check: $total build path(s) of this Mac (a home folder or the checkout) are inside the built app, first in $first; it would leak the builder\x27s user name\n";
  exit 1;
}
' -- "$TARGET" "${HOME:-}" "$CHECKOUT"
status=("${PIPESTATUS[@]}")
if [ "${status[1]}" = 0 ] && [ "${status[0]}" != 0 ]; then exit 2; fi
exit "${status[1]}"
