# shellcheck shell=bash
# The same tree is not tested twice: a test step that has a record of a complete green pass of exactly this tree runs only the files
# that are never carried over (scripts/gate/always-fresh.txt). The records are the ones rec_end writes (gate.sh, "the record CI may
# reuse"). Read by the touched, --fast and --direct gates only, and by none when anything is in doubt: then the step runs whole.
# Sourced by gate.sh, which owns rec_cache, rec_state, rec_fields, rec_factor, FULL, LIGHT and GS.
CARRY_AT=""
CARRY_MAX_AGE=86400
# the knobs that differ between any two runs and change no test (the same list as CI's, scripts/ci-local/jobs-check.sh)
CARRY_ENV_IGNORED="TALOS_MACHINE|TALOS_HELD_LOCKS|TALOS_HEAVY_SLOT|TALOS_TEST_TMUX_PREFIX|TALOS_SHARED_LOCK_HELD|TALOS_CI_SLOT_RUN|TALOS_CI_NESTED|TALOS_LIVE_FENCE_ACTIVE|TALOS_LIVE_FENCE_NO_LOCK|TALOS_TEST_JUNIT_DIR|TALOS_TEST_TIME_FACTOR|BUN_INSTALL|BUN_INSTALL_CACHE_DIR"

# never for --full, --light, the longer gate of --push --full, CI, the night run or the land broker; off by GATE_CARRY=0 or the
# cache's reuse-off file (CI's off switch too)
carry_allowed() {
  [ "$FULL" = 0 ] && [ "$LIGHT" = 0 ] && [ -z "${GATE_FULL:-}${CI:-}${CI_NIGHTLY:-}${GATE_TEST_WRAP:-}" ] &&
    [ "${GATE_CARRY:-1}" = 1 ] && [ ! -e "$(rec_cache)/reuse-off" ]
}
# carry_compared: of a record on stdin, the lines that must be the same: all but who wrote it and when, the time factor (compared as a
# number) and the knobs above
carry_compared() { grep -vE "^(sha|gate|at|time_factor)=|^env\.($CARRY_ENV_IGNORED)=" | LC_ALL=C sort; }
carry_val() { sed -n "s/^$1=//p" "$2"; }
# carry_hit <step> <cmd>: 0, with CARRY_AT (HH:MM), when a record matches in every field
carry_hit() {
  local id="$1" cmd="$2" st tree f at now want tf gtf
  CARRY_AT=""
  carry_allowed || return 1
  st="$(rec_state)" || return 1 # a dirty tree never reads a record
  tree="${st##* }"
  want="$(rec_fields "$id" "$cmd" "${st%% *}" "$tree" | carry_compared)"
  [ -n "$want" ] || return 1
  now="$(date +%s)"
  for f in "$(rec_cache)"/gate-results/*/"$id"; do
    # the gate's own file, as CI checks it (reuse_gate_step): no link, this user's, nobody else may write it, its folder or the
    # folder of folders; the record and its folder also made before this gate began (by ctime), so none a test of this run wrote
    perl -e 'sub ok { my ($p, $t, $before) = @_; my @s = lstat($p) or return 0; return 0 if -l _; return 0 if $t eq "d" ? !-d _ : !-f _;
        return 0 if $s[4] != $< || $s[2] & 022; return 0 if defined $before && $s[10] > $before; 1 }
      exit($ARGV[3] =~ /^[0-9]+$/ && ok($ARGV[0], "f", $ARGV[3]) && ok($ARGV[1], "d", $ARGV[3]) && ok($ARGV[2], "d") ? 0 : 1)' \
      "$f" "${f%/*}" "$(rec_cache)/gate-results" "${GATE_STARTED:-}" || continue
    [ "$(head -1 "$f")" = "talos-gate-result v1" ] && [ "$(tail -1 "$f")" = end ] || continue
    [ "$(carry_compared <"$f")" = "$want" ] || continue
    at="$(carry_val at "$f")"
    case "$at" in '' | *[!0-9]* | ???????????????*) continue ;; esac
    { [ $((now - 10#$at)) -ge -60 ] && [ $((now - 10#$at)) -le "$CARRY_MAX_AGE" ]; } || continue
    # a pass with longer test budgets than this run's proves less
    tf="$(rec_factor)" gtf="$(carry_val time_factor "$f")"
    awk -v g="$gtf" -v h="$tf" 'BEGIN { exit (g ~ /^[0-9]+(\.[0-9]+)?$/ && g + 0 >= 1 && g + 0 <= h + 0) ? 0 : 1 }' || continue
    CARRY_AT="$(perl -e 'my @t = localtime($ARGV[0]); printf "%02d:%02d", $t[2], $t[1]' "$((10#$at))")"
    return 0
  done
  return 1
}
# carry_drop <step>: every record of this step for this tree goes, whichever commit wrote it: a pass never outlives a later red
carry_drop() {
  local tree f
  tree="$(git rev-parse -q --verify 'HEAD^{tree}' 2>/dev/null)" || return 0
  for f in "$(rec_cache)"/gate-results/*/"$1"; do
    [ -f "$f" ] && grep -qx "tree=$tree" "$f" && rm -f "$f"
  done
  return 0
}
# carry_fresh <package folder>: CARRY_FRESH, its test files that are never carried over, relative to it, one a line. Fails (and the
# step runs whole) when the list or a test file cannot be read, or the answer is not whole.
CARRY_FRESH=""
carry_fresh() {
  local out
  out="$(perl - "$GS/gate/always-fresh.txt" docs/protected-paths.txt "$1" <<'PERL'
use strict;
use warnings;
use File::Find;
my ($list, $protected, $dir) = @ARGV;
my (@name, @text);
open(my $l, '<', $list) or die "$list: $!\n";
while (<$l>) { push @name, $1 if /^name\s+(\S+)\s*$/; push @text, $1 if /^text\s+(\S+)\s*$/ }
die "$list: no name or no text line\n" unless @name && @text;
# a test that names a protected source file (or folder) is fresh too
open(my $p, '<', $protected) or die "$protected: $!\n";
while (<$p>) {
  chomp; s{/+$}{};
  next if !/\S/ || /^#/ || /\.md$/;
  my @part = split m{/};
  push @text, quotemeta(/\.tsx?$/ || @part < 2 ? "/$part[-1]" : "$part[-2]/$part[-1]");
}
my $name = join '|', @name;
my $text = join '|', @text;
my @fresh;
find({ no_chdir => 1, wanted => sub {
  if (-d $_) { $File::Find::prune = 1 if m{/(node_modules|\.git)$}; return }
  return if -l $_;
  return unless /(\.test|_test|\.spec|_spec)\.(js|jsx|ts|tsx|mjs|cjs|mts|cts)$/;
  my $rel = substr($_, length($dir) + 1);
  open(my $f, '<', $_) or die "$_: $!\n";
  local $/;
  my $body = <$f> // '';
  push @fresh, $rel if $rel !~ m{^test/} || $rel =~ /$name/i || $body =~ /$text/i;
} }, $dir);
print "$_\n" for sort @fresh;
print "ok\n";
PERL
)" || return 1
  [ "${out##*$'\n'}" = ok ] || return 1
  CARRY_FRESH="${out%ok}"
}
