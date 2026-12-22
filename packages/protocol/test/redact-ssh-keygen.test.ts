// #2019: the ssh-keygen -N / -P rule. Principle under test: reading quotes or separators may only ever prevent an over-cut when it is
// certain; when unsure the value is cut. So nothing the old two-regex rule cut may print, and a second command stays readable.
import { describe, expect, it } from 'vitest'
import { redact } from '../src/redact.ts'

const gone = (input: string, ...values: string[]) => {
  const out = redact(input)
  for (const v of values) expect(out, `${v} in: ${input}`).not.toContain(v)
  return out
}

describe('ssh-keygen: an unpaired quote never hides a passphrase', () => {
  it('an apostrophe in an earlier log line does not reach the next line', () => {
    gone("ssh-keygen: can't open k\n$ ssh-keygen -p -P oldAAA1 -N newBBB2", 'oldAAA1', 'newBBB2')
  })
  it('an apostrophe inside the same line, before the flag', () => {
    gone("ssh-keygen won't take -N pwAAA1", 'pwAAA1')
    gone("ssh-keygen -C Bob's -N pwAAA1 -C Al's", 'pwAAA1')
  })
  it('a backslash-escaped apostrophe is no quote', () => {
    gone("ssh-keygen -C Bob\\'s -N pwAAA1", 'pwAAA1')
  })
  it('an escaped quote inside a double-quoted value, then a second flag', () => {
    gone('ssh-keygen -N "aa\\"b cAAA" -P oldBBB2', 'oldBBB2', 'cAAA')
  })
  it('an unclosed quote before a separator and a flag', () => {
    gone('ssh-keygen -C "a; -N pwAAA1', 'pwAAA1')
    gone('ssh-keygen -C "a && -P pwAAA1', 'pwAAA1')
  })
  it('an unclosed quote as the value is cut to the end of the line', () => {
    gone('ssh-keygen -N "abcAAA def', 'abcAAA', 'def')
  })
})

describe('ssh-keygen: an empty JSON-escaped value', () => {
  it('-N \\"\\" does not hide the next flag from the rule', () => {
    const out = gone('{"cmd":"ssh-keygen -p -N \\"\\" -P oldAAA1 -f k"}', 'oldAAA1')
    expect(out).toContain('-N \\"\\"')
  })
  it('an empty plain value is kept, the next flag is cut', () => {
    const out = gone('ssh-keygen -p -N "" -P oldAAA1 -f k', 'oldAAA1')
    expect(out).toContain('-N ""')
    gone("ssh-keygen -p -N '' -P oldAAA1", 'oldAAA1')
  })
  it('a non-empty JSON-escaped value, spaces and an escaped quote inside', () => {
    gone('{"cmd":"ssh-keygen -N \\"my pass AAA1\\" -f k"}', 'my pass', 'AAA1')
    gone('{"cmd":"ssh-keygen -N \\"aa\\"b cAAA1\\" -P oldBBB2"}', 'cAAA1', 'oldBBB2')
  })
})

describe('ssh-keygen: a separator inside $( ) or backticks does not end the command', () => {
  it('a pipe inside $( )', () => {
    gone('ssh-keygen -C $(hostname | cut -d. -f1) -N pwAAA1', 'pwAAA1')
  })
  it('a semicolon inside $( )', () => {
    gone('ssh-keygen -C $(mktemp;true) -N pwAAA1', 'pwAAA1')
  })
  it('a pipe inside backticks', () => {
    gone('ssh-keygen -C `id|head -1` -N pwAAA1', 'pwAAA1')
  })
  it('an unbalanced $( trusts no separator after it', () => {
    gone('ssh-keygen -C $(echo a && true -N pwAAA1', 'pwAAA1')
  })
})

describe('ssh-keygen: another command after a separator keeps its flags (over-cut fix)', () => {
  it('scp -P and rsync -P survive an unrelated apostrophe in an earlier line', () => {
    const out = redact("I'm done: ssh-keygen -f k\nscp -P 2222 a b\nrsync -P src dst")
    expect(out).toContain('scp -P 2222 a b')
    expect(out).toContain('rsync -P src dst')
  })
  it('&&, ;, || and | end the command; the passphrase before them is cut', () => {
    for (const sep of ['&&', ';', '||', '|']) {
      const out = gone(`ssh-keygen -N pwAAA1 -f k ${sep} scp -P 2222 k.pub h:`, 'pwAAA1')
      expect(out, sep).toContain('scp -P 2222 k.pub h:')
    }
  })
  it('a second ssh-keygen after a separator is read again', () => {
    gone('ssh-keygen -f a && ssh-keygen -N pwAAA1 -f b ; ssh-keygen -P oldBBB2', 'pwAAA1', 'oldBBB2')
  })
  it('a separator inside a quoted value or comment is no separator', () => {
    gone('ssh-keygen -C "a && b" -N pwAAA1', 'pwAAA1')
    gone("ssh-keygen -N 'x ; y AAA1' -P oldBBB2", 'AAA1', 'oldBBB2')
  })
})

describe('ssh-keygen: flags are cut however many, and a quoted comment is no flag', () => {
  it('a third value is cut', () => {
    gone('ssh-keygen -N Aa1Bb2Cc -P Dd3Ee4Ff -N Gg5Hh6Ii', 'Aa1Bb2', 'Dd3Ee4', 'Gg5Hh6')
  })
  it('a flag-looking word inside a quoted comment does not hide the flags after it (cut when unsure)', () => {
    const out = gone('ssh-keygen -p -f k -C "ci -Prod" -P OldZq8rT2 -N NewZq8rT2', 'OldZq8rT2', 'NewZq8rT2')
    expect(out).toContain('-p -f k -C "ci -P')
    // the same words with a quote that never closes: the flag after it is still cut
    gone('ssh-keygen -C "ci -N a -N pwAAA1 -P "oldBBB2" -f k"', 'pwAAA1', 'oldBBB2')
  })
  it('a backslash-escaped space stays inside a bare value', () => {
    gone('ssh-keygen -N aa\\ bbAAA1 -f k', 'bbAAA1')
  })
})

describe('ssh-keygen: what the old rule cut stays cut', () => {
  it('a flag at the end of a line takes the value on the next line', () => {
    gone('ssh-keygen -N\n pwAAA1 -f k', 'pwAAA1')
    gone('ssh-keygen -f k -P \n"old pw BBB2"', 'BBB2')
  })
  it('a flag at the start of the next line belongs to the ssh-keygen line before it', () => {
    gone('ssh-keygen -f k \\\n-N pwAAA1', 'pwAAA1')
    gone('ssh-keygen -f k\n-P pwAAA1', 'pwAAA1')
  })
  it('a flag right after a separator is not a new command', () => {
    gone('ssh-keygen -f k ; -P pwAAA1', 'pwAAA1')
    gone('ssh-keygen -f k && -N pwAAA1', 'pwAAA1')
  })
  it('a quote that pairs with the wrong quote does not hide the flags it swallowed', () => {
    gone("ssh-keygen -N 'aa\\ bbAAA1 -C $(mktemp;true) -P \"cc\" && ssh-keygen -f b -P 'dddBBB2'", 'bbAAA1', 'dddBBB2')
    gone('ssh-keygen -C "unclosed -N AAA1 -P "x y" -N BBB2 -f k"', 'AAA1', 'BBB2')
    gone('ssh-keygen -P" \\"AAA1 BBB2\\" && ssh-keygen -f b -P "CCC3 DDD4" || true', 'AAA1', 'BBB2', 'CCC3', 'DDD4')
  })
  it('an already-hidden value is not hidden twice', () => {
    expect(redact('ssh-keygen -N [redacted] -f k')).toBe('ssh-keygen -N [redacted] -f k')
  })
})

describe('ssh-keygen: a separator inside brackets or quotes does not end the command (round 2)', () => {
  it.each([
    'ssh-keygen -y -f <(cat k | tr -d x) -P PWAAA1',
    'ssh-keygen -C $( (id;true) | head -1 ) -N PWAAA1',
    'ssh-keygen -C $(( (1+2) | 4 )) -N PWAAA1',
    'ssh-keygen -C ${X:-a ; b} -N PWAAA1',
    'ssh-keygen -C "$(echo a" ; "b)" -N PWAAA1',
    'ssh-keygen -C ${X:-a ; scp -P 22 x} -N PWAAA1',
  ])('%s', (line) => {
    gone(line, 'PWAAA1')
  })
})

describe('ssh-keygen: text after a separator is cut unless the next word is scp, sftp or rsync (round 2)', () => {
  it.each([
    'KG=ssh-keygen; $KG -t ed25519 -N PWAAA1 -f k',
    'alias kg=ssh-keygen; kg -N PWAAA1',
    'which ssh-keygen && sudo $_ -N PWAAA1 -f k',
    'ssh-keygen -f k -N "" && zip -P PWAAA1 k.zip k',
    'ssh-keygen -f k -N "" && mosquitto_pub -P PWAAA1 -t a',
    'ssh-keygen -f k -N "" && sqlcmd -P PWAAA1 -Q x',
    'ssh-keygen -C \u201cwork | laptop\u201d -N PWAAA1',
    'ssh-keygen is broken; I used -N PWAAA1',
    '| ssh-keygen | new key | -N PWAAA1 |',
  ])('%s', (line) => {
    gone(line, 'PWAAA1')
  })
  it('scp, sftp and rsync after a separator keep their own flags, with sudo or a path', () => {
    for (const tool of ['scp', 'sftp', 'rsync', 'sudo scp', '/usr/bin/scp', 'sudo /usr/bin/rsync'])
      expect(redact(`ssh-keygen -N pwAAA1 -f k && ${tool} -P 2222 a b`), tool).toBe(
        `ssh-keygen -N [redacted] -f k && ${tool} -P 2222 a b`,
      )
  })
})

describe('ssh-keygen: a later scp, sftp or rsync only keeps its own -P (round 3)', () => {
  it.each([
    // a command, a word or a table cell after the scp
    'KG=ssh-keygen; scp a h:; $KG -N PWAAA1 -f k',
    'alias kg=ssh-keygen; scp a h: ; kg -N PWAAA1',
    'which ssh-keygen; scp a h:; sudo $_ -N PWAAA1',
    'ssh-keygen -f k -N "" && scp k.pub h: && zip -P PWAAA1 k.zip k',
    'ssh-keygen -f k ; rsync -a k h: ; mosquitto_pub -P PWAAA1 -t a',
    'ssh-keygen; scp both fail; I used -N PWAAA1',
    '| ssh-keygen | scp | -N PWAAA1 |',
    // a separator that is no command end
    'ssh-keygen -C "$(echo a" ; scp "b)" -N PWAAA1',
    'ssh-keygen -C $(case x in x) id ; scp a b;; esac) -N PWAAA1',
    'ssh-keygen -C \u201cwork ; scp x\u201d -N PWAAA1',
    'ssh-keygen [old ; scp too] -N PWAAA1',
    'ssh-keygen <old ; scp too> -N PWAAA1',
    'ssh-keygen -f k # then ; scp it -N PWAAA1',
    'ssh-keygen -C } ; scp a -N PWAAA1',
    'ssh-keygen -f k | scp -N PWAAA1',
    'ssh-keygen -f a;scp -N PWAAA1',
    'ssh-keygen -N x&&scp -P PWAAA1',
    'ssh-keygen -f k -N && scp -P PWAAA1',
    `ssh-keygen -f k ;${' '.repeat(117)}scp-wrap -N PWAAA1`,
    // the same with -P, and with rsync
    'ssh-keygen -C \u201cwork ; scp x\u201d -P PWAAA1',
    'ssh-keygen -C \u201cwork ; rsync x\u201d -P PWAAA1',
    'ssh-keygen [old ; rsync too] -P PWAAA1',
    'ssh-keygen -f k ; rsync -a "x" -P PWAAA1',
    'ssh-keygen -f k ; rsync -PPWAAA1',
    // after rsync the value stays only where a destination follows it
    'ssh-keygen -C \u201cwork ; rsync\u201d -P PWAAA1 -f k',
    'ssh-keygen -C \u201cwork ; rsync -P PWAAA1',
    'ssh-keygen -f k ; rsync -P PWAAA1 -e ssh dst',
    'ssh-keygen -f k ; rsync -P PWAAA1 ; ls',
    'ssh-keygen -f k ; rsync -P "PWAAA1" dst',
    'ssh-keygen -f k ; rsync -N "" -P PWAAA1 dst',
    // another ssh-keygen, a substitution or an escaped newline inside the tool's arguments
    'ssh-keygen -f k ; rsync -a$(ssh-keygen -P PWAAA1 y)',
    'ssh-keygen -f k ; rsync -a,ssh-keygen -P PWAAA1 y',
    'ssh-keygen -f k ; rsync -a\\nssh-keygen -P PWAAA1 y',
    'ssh-keygen -f k ; rsync -a\\r\\nssh-keygen -P PWAAA1 y',
    'ssh-keygen -f k ; rsync -a\\t$KG -P PWAAA1 y',
    'ssh-keygen -f k ; rsync -a\\nzip -P PWAAA1 y',
    // what follows the rsync value is no word
    'ssh-keygen -f k ; rsync -P PWAAA1 \\\n -f k',
    'ssh-keygen -f k ; rsync -P PWAAA1 \\; ls',
    'ssh-keygen -f k ; rsync -P PWAAA1 \\| ls',
    'ssh-keygen [old ; rsync -P PWAAA1 ] -f k',
    'ssh-keygen -C \u201cwork ; rsync -P PWAAA1 \u201d -f k',
    'ssh-keygen -f k ; rsync -P PWAAA1 # c',
    'ssh-keygen -f k ; rsync -P PWAAA1 > log',
    'ssh-keygen -f k ; rsync -P PWAAA1 )',
    'ssh-keygen -f k ; rsync -P PWAAA1 }',
    'ssh-keygen -f k ; rsync -P PWAAA1 \u2013 x',
    'ssh-keygen -f k ; rsync -P PWAAA1 ""',
    'ssh-keygen -f k ; rsync -P PWAAA1 "-f" k',
    // a port that is only the start of the word, and an escaped or quoted separator after the tool
    'ssh-keygen -f k ; scp -P 2222PWAAA1',
    'ssh-keygen -f k ; rsync \\; -P PWAAA1',
    'ssh-keygen -f k ; rsync ";" -P PWAAA1',
    // a flag in front of the tool word is not skipped
    'ssh-keygen -f k ; -NPWAAA1/scp a',
    'ssh-keygen -f k ; sudo -NPWAAA1/scp a',
  ])('%s', (line) => {
    gone(line, 'PWAAA1')
  })
  it.each([
    'ssh-keygen -f k ; scp $(ssh-keygen -y -P 73519 -f k) h:',
    'ssh-keygen -f k ; scp `ssh-keygen -y -P 73519 -f k` h:',
    'ssh-keygen -f k ; scp a <(zip -P 73519 - k) h:',
    'ssh-keygen -f k ; scp a\\nssh-keygen -y -P 73519 -f k',
  ])('a digit-only passphrase: %s', (line) => {
    gone(line, '73519')
  })
  it('a real scp, sftp or rsync still keeps its flags, wherever it stands', () => {
    for (const cmd of [
      'scp -P 2222 k h:',
      'scp -q -P2222 k h:',
      'sftp -P 22 h',
      'rsync -P src dst',
      'rsync -a -v -P src dst',
      'rsync -P src "dst d"',
      'rsync -P src $DST',
      'sudo rsync -avz -P ./a/ u@h:/b',
    ])
      for (const line of [
        `ssh-keygen -f k && ${cmd}`,
        `ssh-keygen -f k ; ${cmd} ; ls`,
        `ssh-keygen -f k ; scp -P 22 a b && ${cmd}`,
      ])
        expect(redact(line)).toBe(line)
  })
})

describe('ssh-keygen: blank lines between a flag and its value (round 2)', () => {
  it.each(['ssh-keygen -f k -N\n\nPWAAA1', 'ssh-keygen -f k -N\r\n\r\nPWAAA1', 'ssh-keygen -f k -P\n   \n\nPWAAA1'])(
    '%j',
    (line) => {
      gone(line, 'PWAAA1')
    },
  )
})

describe('ssh-keygen: a crafted report stays linear (round 2)', () => {
  // the closer sits at the far end, so every flag used to read the whole line again (61,000 characters took 7.4 s)
  const shapes: Record<string, (n: number) => string> = {
    'JSON-escaped pairs, closer at the end': (n) => `ssh-keygen ${'-N \\"a\\"b '.repeat(n / 11)}\\" `,
    'single-quoted pairs, closer at the end': (n) => `ssh-keygen ${"-N 'a'b ".repeat(n / 8)}' `,
    'double-quoted pairs, closer at the end': (n) => `ssh-keygen ${'-N "a"b '.repeat(n / 8)}" `,
    'the same shape as a report field': (n) => `{"logs":"ssh-keygen ${'-N \\"a\\"b '.repeat(n / 11)}\\" "}`,
  }
  for (const [name, make] of Object.entries(shapes))
    for (const n of [60000, 300000])
      it(`${name}, ${n} characters`, () => {
        const input = make(n)
        const t0 = performance.now()
        redact(input)
        // timing-ok: the time is the behaviour under test; linear code takes well under 0.3 s here, the old code took seconds to minutes
        expect(performance.now() - t0).toBeLessThan(2000)
      })
})

describe('ssh-keygen: the curl/wget -u rule (splitCommands) is unchanged', () => {
  it('still splits at separators and quotes', () => {
    expect(redact('curl -u bob:Zq8rT2vB6n https://h.example/x')).toBe('curl -u bob:[redacted] https://h.example/x')
    const out = redact("echo 'a; b'; curl -u bob:Zq8rT2vB6n https://h.example/x && ls -u keepme")
    expect(out).toContain('curl -u bob:[redacted]')
    expect(out).toContain('ls -u keepme')
  })
})

describe('ssh-keygen: stays linear on hostile input', () => {
  const N = 300000
  const shapes: Record<string, string> = {
    'unclosed double quotes': 'ssh-keygen -C "a '.repeat(N / 18),
    'unclosed single quotes': "ssh-keygen -C 'a ".repeat(N / 17),
    'nested $(': 'ssh-keygen $( '.repeat(N / 14),
    'many backslashes': `ssh-keygen -N ${'\\'.repeat(N)}`,
    'escaped quotes': `ssh-keygen -N ${'\\"'.repeat(N / 2)}`,
    'openers with no closer': 'ssh-keygen \\"b ; '.repeat(N / 18),
    separators: 'ssh-keygen -f k && '.repeat(N / 19),
    flags: 'ssh-keygen -N -N -P '.repeat(N / 20),
    backticks: 'ssh-keygen ` | '.repeat(N / 15),
    'scp after scp': `ssh-keygen${' ; scp -P 22 a'.repeat(N / 15)}`,
    'rsync with flags without end': `ssh-keygen ; rsync${' -P'.repeat(N / 3)}`,
    'separators with a long gap': `ssh-keygen${` ; sudo${' '.repeat(3000)}x`.repeat(N / 3008)}`,
    'a path that never ends in a tool': `ssh-keygen ; ${'a/'.repeat(N / 2)}`,
    'JSON-escaped value openers with no closer': 'ssh-keygen -N \\"b '.repeat(N / 19),
    'quoted value openers': 'ssh-keygen -N "b '.repeat(N / 16),
    'a flag at the end of every line': 'ssh-keygen -N\n'.repeat(N / 14),
    'a quote that swallows the flags after it': `ssh-keygen -N "${'-N "x '.repeat(N / 7)}`,
  }
  for (const [name, input] of Object.entries(shapes)) {
    it(name, () => {
      const t0 = performance.now()
      redact(input)
      // timing-ok: the time is the behaviour under test (no quadratic scan); 300,000 characters take well under 0.3 s here
      expect(performance.now() - t0).toBeLessThan(1500)
    })
  }
})
