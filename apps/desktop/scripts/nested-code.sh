#!/usr/bin/env bash
# nested-code.sh <Talos.app> [--python]: the paths of the Mach-O files inside the bundle that build-app.sh must sign before the app itself,
# one per line, deepest first (inside-out). The app's own executable (Contents/MacOS/Talos) is left out: the outer signature covers it.
# A file counts when `file -b -h` says "Mach-O" on its first line, so a universal binary is one path (its per-architecture lines do
# not add paths) and a name with a space or a colon survives, because each file is asked on its own, not parsed out of a joined list.
# --python limits the scan to the bundled interpreter and its libraries.
set -uo pipefail
APP="${1:-}"
[ -n "$APP" ] && [ -d "$APP/Contents" ] || { echo "nested-code: needs a .app folder with a Contents folder" >&2; exit 64; }
tree="$APP/Contents"
if [ "${2:-}" = --python ]; then tree="$tree/Resources/python"; fi
find "$tree" -type f ! -path "$APP/Contents/MacOS/Talos" -print0 | perl -0ne '
  use strict;
  chomp;
  open my $fh, "<", $_ or die "$_: $!\n";
  read($fh, my $magic, 4) // die "$_: $!\n";
  next unless unpack("H*", $magic) =~ /^(feedface|cefaedfe|feedfacf|cffaedfe|cafebabe|bebafeca|cafebabf|bfbafeca)$/;
  open my $file, "-|", "file", "-b", "-h", "--", $_ or die "file: $!\n";
  local $/;
  my $kind = <$file>;
  close $file or die "file failed for $_\n";
  next unless $kind =~ /^Mach-O/;
  die "nested-code: a program name contains a newline\n" if /\n/;
  print "$_\n";
' | awk -F/ '{print NF "\t" $0}' | sort -t "$(printf '\t')" -k1,1nr -k2,2 | cut -f2-
