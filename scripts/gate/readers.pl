# scripts/gate/readers.pl <whole folders>: which test files read which changed files, for every changed file in one pass over the
# tests (scripts/gate/plan.sh, scan_readers; 2026-12-23: a search per changed file took minutes on a large change). Each test file
# is read once. plan-check.cjs counts the same rules again with its own code: it shares nothing with this.
# stdin: NUL-terminated records, a tag, \037, a value. C: one changed file (numbered from 0 in the order given; a name listed twice
# has two numbers). P, L, V, B: a newline-separated list of test files: every test (P), the tests that list files (L), the *.test.ts
# under the Vitest roots (V) and under apps/bridge/test (B).
# stdout: "<kind>\t<number>\t<value>" lines, each list's tests in the list's order, then "ok":
#   N  a test of P that names the file: its path as a whole token (not inside a longer name), or its file name between a quote,
#      a backtick or a slash and a quote or a backtick
#   V, B  a .sh or .py file only: a test of V or of B that holds its file name anywhere
#   L  a kit/, .sh or .py file only: "<test>\037<folder>" for each test of L that quotes a folder of the file's, the deepest first; a
#      top-level folder counts only when it is one of <whole folders>
# Everything is bytes. A test that cannot be read ends the run with an error: the gate refuses, it never plans without it.
use strict;
use warnings;

binmode STDIN;
binmode STDOUT;
my %whole = map { $_ => 1 } split ' ', ($ARGV[0] // '');
my @changed;
my %list = map { $_ => [] } qw(P L V B);
{
    local $/ = "\0";
    while (defined(my $rec = <STDIN>)) {
        chomp $rec;
        my ($tag, $value) = split /\037/, $rec, 2;
        die "readers: a record that is not one\n" unless defined $value && ($tag eq 'C' || $list{$tag});
        if ($tag eq 'C') { push @changed, $value }
        else             { push @{ $list{$tag} }, grep { $_ ne '' } split /\n/, $value }
    }
}

# What each changed file asks for, and every literal text one of those rules needs a test to hold
my (@ask, %needle);
for my $f (@changed) {
    (my $base = $f) =~ s{\A.*/}{}s;
    my %a = (
        base => $base,
        path => qr/(?<![A-Za-z0-9_.-])\Q$f\E(?![A-Za-z0-9_-])/,
        name => qr/['"`\/]\Q$base\E['"`]/,
        sh   => scalar($f =~ /\.(?:sh|py)\z/),
        dirs => [],
    );
    $needle{$base} = 1;
    if ($a{sh} || $f =~ m{\Akit/}) {
        my $d = $f;
        while (index($d, '/') >= 0) {
            $d =~ s{/[^/]*\z}{};
            last if $d eq '';
            next if index($d, '/') < 0 && !$whole{$d};
            push @{ $a{dirs} }, [ $d, qr/['"]\Q$d\E\/?['"]/ ];
            $needle{$d} = 1;
        }
    }
    push @ask, \%a;
}

# One scan of a text finds every needle in it: at each position where any of them starts (a lookahead, so that overlapping ones are
# all seen), each needle length is looked up.
my @words   = grep { $_ ne '' } keys %needle;
my %lengths = map { length($_) => 1 } @words;
my @lengths = keys %lengths;
${^RE_TRIE_MAXBUF} = 1 << 24;
my $any = @words ? do { my $alt = join '|', map { quotemeta } @words; qr/(?=(?:$alt))/ } : undef;

my %seen;    # test => [its text, the needles in it]
sub look {
    my ($t) = @_;
    return @{ $seen{$t} } if $seen{$t};
    open my $h, '<:raw', $t or die "readers: cannot read $t: $!\n";
    my $text = '';
    while (1) {
        my $n = sysread $h, $text, 1 << 20, length $text;
        die "readers: cannot read $t: $!\n" unless defined $n;
        last unless $n;
    }
    close $h;
    my %has = ('' => 1);
    if ($any) {
        while ($text =~ /$any/g) {
            my $at = pos $text;
            for my $l (@lengths) {
                my $s = substr $text, $at, $l;
                $has{$s} = 1 if exists $needle{$s};
            }
        }
    }
    $seen{$t} = [ $text, \%has ];
    return ($text, \%has);
}

my %by_base;    # file name => the numbers of the changed files that have it
push @{ $by_base{ $ask[$_]{base} } }, $_ for 0 .. $#ask;
for my $t (@{ $list{P} }) {
    my ($text, $has) = look($t);
    for my $base (grep { $by_base{$_} } keys %$has) {
        for my $i (@{ $by_base{$base} }) {
            print "N\t$i\t$t\n" if $text =~ $ask[$i]{path} || $text =~ $ask[$i]{name};
        }
    }
}
for my $kind (qw(V B)) {
    for my $t (@{ $list{$kind} }) {
        my (undef, $has) = look($t);
        for my $base (grep { $by_base{$_} } keys %$has) {
            print "$kind\t$_\t$t\n" for grep { $ask[$_]{sh} } @{ $by_base{$base} };
        }
    }
}
for my $i (0 .. $#ask) {
    for my $dir (@{ $ask[$i]{dirs} }) {
        my ($d, $re) = @$dir;
        for my $t (@{ $list{L} }) {
            my ($text, $has) = look($t);
            print "L\t$i\t$t\037$d\n" if $has->{$d} && $text =~ $re;
        }
    }
}
print "ok\n";
close STDOUT or die "readers: the answer could not be written: $!\n";
