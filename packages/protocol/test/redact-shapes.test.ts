// Every shape of a secret that must not reach a log, a report or another agent.
import { describe, expect, it } from 'vitest'
import {
  type BugReportBodyT,
  bugWebhookUrlOk,
  checkConfigPatch,
  redactReport,
  stripDeviceHidden,
} from '../src/index.ts'
import { redact } from '../src/redact.ts'
import { redactForPeer } from '../src/redact-peer.ts'

describe('redact base64 escaped slash', () => {
  // #2080: a bare base64 secret whose slash is written escaped (JSON's \/, a URL's %2F) was not cut: the run stopped at the \ or %.
  // Seeded samples (same every run); no secret-shaped value is written here, all are built at run time.
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
  const pieces = (s: string): string[] => s.split(/[/+=]/).filter((p) => p.length >= 6)
  /** 30-byte base64 with a slash, mixed classes, whose slash-free pieces are not all path-like (the rule leaves those, by design). */
  const samples = (seed: number, count: number): string[] => {
    const r = rng(seed)
    const out: string[] = []
    while (out.length < count) {
      const s = Buffer.from(Array.from({ length: 30 }, () => Math.floor(r() * 256))).toString('base64')
      if (s.includes('/') && !s.startsWith('/') && /[A-Z]/.test(s) && /[a-z]/.test(s) && /[0-9]/.test(s)) out.push(s)
    }
    return out
  }
  const SAMPLES = samples(2080, 300)
  const left = (s: string, out: string) => pieces(s).filter((p) => out.includes(p))

  describe('a bare base64 secret with an escaped slash is cut', () => {
    for (const [name, esc, wrap] of [
      ['JSON-escaped', (s: string) => s.replaceAll('/', '\\/'), (v: string) => `{"key":"${v}"}`],
      ['JSON-escaped, bare in a string', (s: string) => s.replaceAll('/', '\\/'), (v: string) => `out: "${v}" done`],
      ['percent-encoded', (s: string) => s.replaceAll('/', '%2F'), (v: string) => `value "${v}" next`],
      [
        'encodeURIComponent (+ is %2B, / is %2F), bare',
        (s: string) => encodeURIComponent(s),
        (v: string) => `value "${v}" next`,
      ],
      [
        'encodeURIComponent as a query value',
        (s: string) => encodeURIComponent(s),
        (v: string) => `https://h.example/p?v=${v}`,
      ],
      ['percent-encoded lower case', (s: string) => s.replaceAll('/', '%2f'), (v: string) => `value ${v} next`],
    ] as const) {
      it(`${name}: no piece of 6+ characters is left (all but the by-design path-like ones)`, () => {
        let kept = 0
        for (const s of SAMPLES) {
          const out = redact(wrap(esc(s)))
          if (left(s, out).length) kept++
          expect(redactForPeer(wrap(esc(s))).text).not.toBe(wrap(esc(s)))
        }
        expect(kept).toBeLessThanOrEqual(2) // the plain rule keeps about 0.1% of values whose every piece reads as a name
      })
    }
  })
})

describe('redact base64 slash', () => {
  // #2079: a bare base64 secret with a '/' in it was cut only in its own runs of 32 or more, so a short-run value came out whole and a
  // longer one kept its short ends. Two sides: (1) seeded pseudo-random base64 (same samples every run) must lose every piece; (2) a frozen corpus of paths,
  // URLs, shas and identifiers, and the owner's two messages of 2026-12-17, must come out exactly as before the rule (golden file
  // recorded from the code before it). No secret-shaped value is written in this file: all are built at run time.
  /** The pieces of a base64 value between its slashes and plus signs, the ones long enough to count as left behind. */
  const pieces = (s: string): string[] => s.split(/[/+=]/).filter((p) => p.length >= 6)
  const mixed = (s: string): boolean => /[A-Z]/.test(s) && /[a-z]/.test(s) && /[0-9]/.test(s)
  /** A small seeded generator (mulberry32): the same samples on every run, so no test can fail by chance. */
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
  const b64 = (r: () => number, n: number): string =>
    Buffer.from(Array.from({ length: n }, () => Math.floor(r() * 256))).toString('base64')
  /** Seeded base64 of `n` bytes that holds a slash and mixes the three classes (draws again until it does). */
  const withSlash = (r: () => number, n: number, pred: (s: string) => boolean = () => true): string => {
    for (let i = 0; i < 100_000; i++) {
      const s = b64(r, n)
      if (s.includes('/') && mixed(s) && pred(s)) return s
    }
    throw new Error('no sample')
  }
  const leftOf = (secret: string, out: string): string[] => pieces(secret).filter((p) => out.includes(p))

  describe('a bare base64 secret with a slash is cut whole', () => {
    it('bare in a sentence, quotes, JSON, a log line, after key= or token:, at a line start or end, before a comma or a period', () => {
      const r = rng(77)
      for (let k = 0; k < 25; k++) {
        const s = withSlash(r, 45 + k, (v) => !v.startsWith('/'))
        const wrappers = [
          s,
          `the value is ${s} and that is all`,
          `he said "${s}" twice`,
          `'${s}'`,
          `\`${s}\``,
          `{"data":"${s}","n":1}`,
          `2026-12-17T10:11:12Z INFO uploaded blob ${s} ok`,
          `(${s}), next`,
          `[${s}]`,
          `<${s}>`,
          `${s}.`,
          `${s}, and`,
          `${s}; and`,
          `see:${s}`,
          `key=${s}`,
          `value: ${s}`,
          `line one\n${s}\nline three`,
          `${s}\nend`,
          `start\n${s}`,
        ]
        for (const w of wrappers) expect(leftOf(s, redact(w)), w.replace(s, '<S>')).toEqual([])
        expect(redact(`the value is ${s} and that is all`)).toBe('the value is [redacted] and that is all')
        expect(redact(`{"data":"${s}","n":1}`)).toBe('{"data":"[redacted]","n":1}')
        expect(redact(`${s}.`)).toBe('[redacted].')
      }
    })
    it('the peer path cuts it too', () => {
      const s = withSlash(rng(105), 45)
      const got = redactForPeer(`here: ${s}`)
      expect(leftOf(s, got.text)).toEqual([])
      expect(got.cuts.length).toBe(1)
    })
  })

  describe('what looks like a path is not cut', () => {
    const plain = [
      'packages/protocol/src/Redact2/Rules3/CatchAll4Rule',
      '/opt/homebrew/Cellar/node/24.1.0/lib/node_modules/npm/Arborist2/Shrinkwrap3',
      'apps/desktop/Sources/TalosSupervisor/SuperviseAgentRunner2/Tests',
    ]
    it.each(plain)('%s', (p) => {
      expect(redact(p)).toBe(p)
      expect(redact(`open ${p} now`)).toBe(`open ${p} now`)
    })
  })
})

describe('redact escaped', () => {
  const GL = 'glp' + 'at-Ab3dEf6hIj9kLm2nOp5q' // made-up, 26 characters
  const BODY = 'Ab3dEf6hIj9kLm2nOp5q'

  describe('redact: a short prefixed token right after an escape or a letter', () => {
    it('cuts glpat- after a JSON-escaped newline', () => {
      expect(redact(`{"out":"cfg\\n${GL}"}`)).not.toContain(BODY)
    })
    it('cuts github_pat_ and gh*_ tokens after an escape', () => {
      expect(redact(`a\\tgithub_pat_${BODY}`)).not.toContain(BODY)
      expect(redact(`a\\nghp_${BODY}`)).not.toContain(BODY)
      expect(redact(`a%20xoxb-${BODY}`)).not.toContain(BODY)
    })
  })

  describe('redact: passphrase flags', () => {
    it('cuts --passphrase with a space or =', () => {
      const out = redact('gpg --batch --passphrase Zq8rT2vB6nM4kL1x -c f')
      expect(out).not.toContain('Zq8rT2')
      expect(out).toContain('-c f')
      expect(redact('gpg --passphrase=Zq8rT2vB6nM4kL1x')).not.toContain('Zq8rT2')
    })
    it('cuts ssh-keygen -N values, quoted or not', () => {
      expect(redact("ssh-keygen -t ed25519 -N 'Zq8rT2 vB6nM' -f k")).not.toContain('Zq8rT2')
      expect(redact('ssh-keygen -N Zq8rT2vB6nM -f k')).not.toContain('Zq8rT2')
      expect(redact("ssh-keygen -N '' -f k")).toBe("ssh-keygen -N '' -f k")
      // -p changes a passphrase: the old one (-P) and the new one (-N) are both secrets, in either order
      const both = redact('ssh-keygen -p -P OldZq8rT2 -N NewZq8rT2 -f k')
      expect(both).not.toContain('OldZq8rT2')
      expect(both).not.toContain('NewZq8rT2')
      expect(redact('ssh-keygen -p -N NewZq8rT2 -P OldZq8rT2 -f k')).not.toMatch(/Zq8rT2/)
    })
  })

  describe('redact: ssh-keygen passphrase rule follow-ups (#2019)', () => {
    it('cuts a third value, also past a quoted comment that holds a flag-looking word (R3-2)', () => {
      const out = redact('ssh-keygen -p -f k -C "ci -Prod" -P OldZq8rT2 -N NewZq8rT2')
      expect(out).not.toContain('OldZq8rT2')
      expect(out).not.toContain('NewZq8rT2')
      expect(out).toContain('-p -f k -C "ci -P') // the word in the comment may be cut too: that is an over-cut taken over a leak
      const three = redact('ssh-keygen -N Aa1Bb2Cc -P Dd3Ee4Ff -N Gg5Hh6Ii')
      expect(three).not.toMatch(/Aa1Bb2|Dd3Ee4|Gg5Hh6/)
    })
    it('cuts a JSON-escaped quoted value, spaces and all', () => {
      const p = redact('{"cmd":"ssh-keygen -p -f k -P \\"old pw Zq8\\" -N \\"new pw Yr9\\""}')
      expect(p).not.toMatch(/old pw|Zq8|new pw|Yr9/)
      expect(redact('ssh-keygen -N \\"my pass Zq8\\" -f k')).not.toMatch(/my pass|Zq8/)
    })
  })
})

describe('redact log', () => {
  // #1812 R1-3: the bridge's logger redacts with `redact(text, { log: true })`: only the credential-shaped rules. The generic 32+ character
  // rule and the connection-id rule stay out, so ids, UUIDs, hashes and long names stay readable in bridge.log. Every other caller of
  // redact() gets the same bytes as before.
  const CONN = 'cn_0123456789abcdefghijAB'
  const UUID = '123e4567-e89b-12d3-a456-426614174000'
  const SHA = 'a'.repeat(64)

  describe('redact with { log: true }', () => {
    it('leaves ids, UUIDs, hashes, long names and path segments readable', () => {
      for (const s of [
        `conn ${CONN} failed`,
        `id ${UUID} ok`,
        `sha ${SHA}`,
        `long thread name ${'x'.repeat(40)}`,
        `/home/alex/${'seg'.repeat(15)}/f`,
        'slack bot token not saved',
        `thread th_0123456789abcdef012345 closed`,
      ])
        expect(redact(s, { log: true }), s).toBe(s)
    })

    it('still cuts credentials', () => {
      const cases: Array<[string, string]> = [
        ['xox' + 'b-1234567890-abcd', 'xoxb'],
        ['failed xox' + 'p-1234567890-abcd twice', 'xoxp'],
        ['token=abc123def456', 'abc123def456'],
        ['Bearer abcdef', 'abcdef'],
        ['Authorization: Basic Zm9vOmJhcg==', 'Zm9vOmJhcg'],
        ['sk' + '-ant-abcdefgh12345', 'abcdefgh12345'],
        [`talos-link:h/${CONN}/${'A'.repeat(43)}`, 'AAAA'],
        ['https://u:pw@host/x', ':pw@'],
        ['client_secret: "correct horse"', 'horse'],
      ]
      for (const [s, gone] of cases) expect(redact(s, { log: true }), s).not.toContain(gone)
    })
  })
})

describe('redact missed', () => {
  // Bug hunt (Fable, 2026-11-11), MEDIUM: redact() let these through into bug reports and the relay's bug webhook. Each case is
  // a secret that must go, beside ordinary text of the same shape that must stay (redaction that eats normal words makes a report
  // useless). Example values only.
  const gone = (line: string, ...secrets: string[]) => {
    const out = redact(line)
    for (const s of secrets) expect(out, `${JSON.stringify(line)} -> ${JSON.stringify(out)}`).not.toContain(s)
    expect(out).toContain('[redacted]')
    return out
  }

  describe('secrets redact() used to miss', () => {
    it('a password in a URL, keeping the user and the host', () => {
      const out = gone('fetch https://alex:hunter2pass@example.com/api failed', 'hunter2pass')
      expect(out).toContain('https://alex:[redacted]@example.com/api')
      gone('postgres://app:Sup3r-s3cret!@db.example.com:5432/talos', 'Sup3r-s3cret!')
    })

    it('every cookie in a Cookie header, not only the first', () => {
      gone('Cookie: sid=abc123short; csrf=def456short; theme=dark', 'abc123short', 'def456short')
      gone('cookie: __Host-talos=tok1short;__Host-talos_v=tok2short', 'tok1short', 'tok2short')
    })

    it('the credential after any auth scheme: Token, Digest, a made-up one', () => {
      gone('Authorization: Token abc123short', 'abc123short')
      gone('authorization: Digest username="alex", response="6629fae49393a05397450978507c4ef1"', '6629fae4')
      gone('{"Authorization":"Zapier-Key abc123short"}', 'abc123short')
    })

    it('a password with spaces, quoted or to the end of its line', () => {
      gone('password: "correct horse battery staple"', 'horse', 'battery staple')
      gone('{"db_password":"my secret pass","user":"alex"}', 'secret pass')
      gone('PASSWORD=correct horse battery staple', 'horse battery')
    })

    it('a Zapier hook address (its path is the secret)', () => {
      gone('webhook https://hooks.zapier.com/hooks/catch/1234567/abcdefg/ ok', '1234567/abcdefg')
    })

    it("AWS keys: the access key id, the secret by name, and the secret on the id's line", () => {
      gone('using AKI' + 'AIOSFODNN7EXAMPLE for s3', 'AKI' + 'AIOSFODNN7EXAMPLE')
      gone('session ASI' + 'AY34FZKBOKMUTVV7A', 'ASI' + 'AY34FZKBOKMUTVV7A')
      gone('aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'wJalrXUtnFEMI')
      gone(
        'AKI' + 'AIOSFODNN7EXAMPLE,wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        'AKI' + 'AIOSFODNN7EXAMPLE',
        'bPxRfiCY',
      )
    })
  })
})

describe('redact overreach', () => {
  // What redact() must leave alone (over-redaction makes a report useless) and a few one-line joins it must still catch.
  describe('a URL password that holds ? or #, and a port is not a password', () => {
    it.each([
      ['postgres://app:pa?ss9word@db/x', 'pa?ss9word'],
      ['redis://:pw#Q7wErTy12@cache', 'Q7wErTy12'],
      ['postgres://app:p@ssW0rd9@example.com/app', 'ssW0rd9'],
      ['redis://:Hunter2pass@example.com:6379/0', 'Hunter2pass'],
      ['postgres://app:2024#Q7wErTy12@example.com/app', 'Q7wErTy12'],
      ['postgres://app:1234?Q7wErTy12@example.com/x', 'Q7wErTy12'],
    ])('%s', (line, secret) => {
      expect(redact(line)).not.toContain(secret)
    })
  })

  describe('an AWS secret next to its key id, with a separator around it', () => {
    const SEC = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
    const KEY = 'AKI' + 'AIOSFODNN7EXAMPLE'
    it.each([`${KEY} ${SEC}=`, `${KEY} ${SEC} =`, `${SEC}:${KEY}`, `${SEC}: ${KEY}`, `${KEY}:${SEC}:us-east-1`])(
      '%s',
      (line) => {
        const out = redact(line)
        expect(out).not.toContain('wJalrXUtnFEMI')
        expect(out).not.toContain('AKIAIOSFODNN7')
      },
    )
    // the next shape on the line is not taken as the pair's value, leaving its own secret behind
    it.each([
      [`${KEY} ${SEC}= Authorization: Basic dXNlcjpwYXNzd29yZA`, 'dXNlcjpwYXNzd29yZA'],
      [`${KEY} ${SEC}: Cookie: sid=Q7wErTy12abc`, 'Q7wErTy12abc'],
      [`${KEY} ${SEC}= password: hunter2horse`, 'hunter2horse'],
      [`${KEY} ${SEC}= curl -u sk_${''}test_Q7wErTy12abc:`, 'Q7wErTy12abc'],
    ])('%s', (line, secret) => {
      const out = redact(line)
      expect(out).not.toContain('wJalrXUtnFEMI')
      expect(out).not.toContain(secret)
    })
  })

  describe('a second secret on the same line as an Authorization header or a Cookie', () => {
    it.each([
      [`Authorization: Basic Zm9vOmJhcg== token="top secret value"`, ['top secret', 'Zm9vOmJhcg']],
      [`Authorization: Basic abc, client_secret: 'Q7w "x" ErTy12'`, ['ErTy12', 'abc,']],
      [`Cookie: sid="Xy7hQ2kPz9"; theme=dark token='a b'`, ['Xy7hQ2kPz9', 'a b']],
      [`Cookie: sid=Xy7hQ2kPz9"stray; x=Ab3dE5fG7h`, ['Xy7hQ2kPz9', 'Ab3dE5fG7h']],
    ])('%s', (line, secrets) => {
      const out = redact(line)
      for (const s of secrets) expect(out).not.toContain(s)
    })
  })
})

describe('redact peer', () => {
  // A linked agent's connection id is a capability (it is in the inbox url), so a report or a log tail must not carry it.
  describe('linked-agent addresses in reports', () => {
    it('hides an inbox url path and a bare connection id', () => {
      const url = 'https://relay.example.com/hook/peer/cn_8fK2aBcDeFgHiJkLmNoPqR'
      const out = redact(`sending to ${url} failed`)
      expect(out).not.toContain('cn_8fK2aBcDeFgHiJkLmNoPqR')
      expect(out).toContain('https://relay.example.com/hook/peer/')
      const bare = redact('inbound for conn cn_8fK2aBcDeFgHiJkLmNoPqR dropped')
      expect(bare).not.toContain('cn_8fK2aBcDeFgHiJkLmNoPqR')
      expect(bare).toContain('conn')
      expect(redact('nothing here, just cn_short')).toBe('nothing here, just cn_short')
    })
  })

  describe('one-paste link codes', () => {
    const code = `talos-link:relay.example.com/cn_8fK2aBcDeFgHiJkLmNoPqR/${'A'.repeat(43)}`
    it('are hidden wherever redact runs, and in the text sealed into a push', async () => {
      const out = redact(`here is your code: ${code} Paste it.`)
      expect(out).toBe('here is your code: talos-link:[redacted] Paste it.')
      expect(redact(`"${code}"`)).toBe('"talos-link:[redacted]"')
      const { richContentFor } = await import('../src/push-rich.ts')
      const rich = richContentFor({ kind: 'reply', text: `code ${code}` })
      expect(rich.b).toBe('code talos-link:[redacted]')
    })
  })
})

describe('redact prefixed', () => {
  describe('redact: well-known token prefixes and passphrase names', () => {
    const cases: [string, string][] = [
      ['glpat', 'token glp' + 'at-Ab3dEf6hIj9kLm2nOp5q here'],
      ['ghp', 'x ghp_Ab3dEf6hIj9kLm2nOp5q y'],
      ['gho', 'x gho_Ab3dEf6hIj9kLm2nOp5q y'],
      ['ghs', 'x ghs_Ab3dEf6hIj9kLm2nOp5q y'],
      ['github_pat', 'x github_pat_Ab3dEf6hIj9kLm2nOp5q y'],
      ['xoxb', 'x xox' + 'b-123-Ab3dEf6 y'],
      ['xoxp', 'x xox' + 'p-Ab3dEf6hIj y'],
      ['AIza', 'x AIzaAb3dEf6hIj9kLm2nOp5q y'],
      ['sk-ant', 'x sk' + '-ant-Ab3dEf6hIj9kLm2nOp5q y'],
    ]
    for (const [name, input] of cases) {
      it(`cuts ${name}`, () => {
        const out = redact(input)
        expect(out).toContain('[redacted]')
        expect(out).not.toMatch(/Ab3dEf6/)
      })
    }
    it('cuts PASSPHRASE and *_PASSPHRASE values', () => {
      expect(redact('PASSPHRASE=Zq8rT2vB6nM4kL1x')).toBe('PASSPHRASE=[redacted]')
      expect(redact('GPG_PASSPHRASE: Zq8rT2vB6nM4kL1x')).not.toContain('Zq8rT2')
      expect(redact('?passphrase=Zq8rT2vB6nM4kL1x&a=1')).toBe('?passphrase=[redacted]&a=1')
    })
    it('a bare AWS secret key with no key id on its line is cut by shape (mixed case, digits and slashes, no path in it; #2079)', () => {
      const k = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
      expect(redact(`key ${k} end`)).toBe('key [redacted] end')
    })
  })
})

describe('redact ssh keygen', () => {
  // #2019: the ssh-keygen -N / -P rule. Principle under test: reading quotes or separators may only ever prevent an over-cut when it is
  // certain; when unsure the value is cut. So nothing the old two-regex rule cut may print, and a second command stays readable.
  const gone = (input: string, ...values: string[]) => {
    const out = redact(input)
    for (const v of values) expect(out, `${v} in: ${input}`).not.toContain(v)
    return out
  }

  describe('ssh-keygen: an unpaired quote never hides a passphrase', () => {
    it('an apostrophe in an earlier log line does not reach the next line', () => {
      gone("ssh-keygen: can't open k\n$ ssh-keygen -p -P oldAAA1 -N newBBB2", 'oldAAA1', 'newBBB2')
    })
    it('an escaped quote inside a double-quoted value, then a second flag', () => {
      gone('ssh-keygen -N "aa\\"b cAAA" -P oldBBB2', 'oldBBB2', 'cAAA')
    })

    it('an unclosed quote, and a space escaped with a backslash', () => {
      gone('ssh-keygen -N \\"my pass AAA1', 'my pass', 'AAA1')
      gone('ssh-keygen -N aaAA1\\ bbBB2 -f k', 'aaAA1', 'bbBB2')
    })
    it('an unclosed quote before a separator and a flag', () => {
      gone('ssh-keygen -C "a; -N pwAAA1', 'pwAAA1')
      gone('ssh-keygen -C "a && -P pwAAA1', 'pwAAA1')
    })

    it('&&, ;, || and | end the command; the passphrase before them is cut', () => {
      for (const sep of ['&&', ';', '||', '|']) {
        const out = gone(`ssh-keygen -N pwAAA1 -f k ${sep} scp -P 2222 k.pub h:`, 'pwAAA1')
        expect(out, sep).toContain('scp -P 2222 k.pub h:')
      }
    })

    it('-N \\"\\" does not hide the next flag from the rule', () => {
      const out = gone('{"cmd":"ssh-keygen -p -N \\"\\" -P oldAAA1 -f k"}', 'oldAAA1')
      expect(out).toContain('-N \\"\\"')
    })

    it('an empty plain value is kept, the next flag is cut', () => {
      const out = gone('ssh-keygen -p -N "" -P oldAAA1 -f k', 'oldAAA1')
      expect(out).toContain('-N ""')
      gone("ssh-keygen -p -N '' -P oldAAA1", 'oldAAA1')
    })
  })

  describe('ssh-keygen: an empty JSON-escaped value', () => {
    it('a non-empty JSON-escaped value, spaces and an escaped quote inside', () => {
      gone('{"cmd":"ssh-keygen -N \\"my pass AAA1\\" -f k"}', 'my pass', 'AAA1')
      gone('{"cmd":"ssh-keygen -N \\"aa\\"b cAAA1\\" -P oldBBB2"}', 'cAAA1', 'oldBBB2')
    })
  })

  describe('ssh-keygen: a separator inside $( ) or backticks does not end the command', () => {
    it('a pipe inside $( )', () => {
      gone('ssh-keygen -C $(hostname | cut -d. -f1) -N pwAAA1', 'pwAAA1')
    })
  })

  describe('ssh-keygen: what the old rule cut stays cut', () => {
    it('a flag at the end of a line takes the value on the next line', () => {
      gone('ssh-keygen -N\n pwAAA1 -f k', 'pwAAA1')
      gone('ssh-keygen -f k -P \n"old pw BBB2"', 'BBB2')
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

  describe('ssh-keygen: a later scp, sftp or rsync only keeps its own -P (round 3)', () => {
    it.each([
      'ssh-keygen -f k ; scp $(ssh-keygen -y -P 73519 -f k) h:',
      'ssh-keygen -f k ; scp `ssh-keygen -y -P 73519 -f k` h:',
      'ssh-keygen -f k ; scp a <(zip -P 73519 - k) h:',
      'ssh-keygen -f k ; scp a\\nssh-keygen -y -P 73519 -f k',
    ])('a digit-only passphrase: %s', (line) => {
      gone(line, '73519')
    })
  })
})

describe('bug webhook', () => {
  // The bug report webhook as an owner setting: one address rule for the app and the relay, the patch rules (the passkey step
  // every time), devices told only the host, and the report's text redacted before it leaves.
  describe('bugWebhookUrlOk', () => {
    it('refuses http, credentials, local names and private or special addresses, and junk', () => {
      for (const bad of [
        'http://hooks.example.com/x',
        'https://user:pass@example.com/x',
        'https://localhost/x',
        'https://localhost./x',
        'https://box.local/x',
        'https://svc.internal/x',
        'https://intranet/x',
        'https://127.0.0.1/x',
        'https://10.0.0.5/x',
        'https://192.168.1.1/x',
        'https://169.254.169.254/latest',
        'https://[::1]/x',
        'https://0x7f000001/x',
        'ftp://hooks.example.com/x',
        'not an address',
        '',
      ])
        expect(bugWebhookUrlOk(bad), bad).toBeNull()
    })
  })

  describe('checkConfigPatch: bug_webhook_url', () => {
    it('the derived host is never settable', () => {
      expect(checkConfigPatch({ bug_webhook_host: 'evil.example.com' })).toEqual({
        ok: false,
        path: 'bug_webhook_host',
      })
    })
  })

  describe('stripDeviceHidden', () => {
    it('drops the address and gives the host; a host a config file claims is replaced', () => {
      const out = stripDeviceHidden({
        rev: 1,
        bug_webhook_url: 'https://hooks.example.com/services/T/B/secret',
        bug_webhook_host: 'claimed.example.com',
      }) as Record<string, unknown>
      expect(out).not.toHaveProperty('bug_webhook_url')
      expect(out.bug_webhook_host).toBe('hooks.example.com')
      expect(JSON.stringify(out)).not.toContain('secret')
      const off = stripDeviceHidden({ rev: 1, bug_webhook_host: 'claimed.example.com' }) as Record<string, unknown>
      expect(off).not.toHaveProperty('bug_webhook_host')
    })
  })

  describe('the second look of 2026-11-11', () => {
    it('only the https ports, and names that live only inside a network, are refused', () => {
      for (const ok of ['https://hooks.example.com:443/x', 'https://hooks.example.com:8443/x'])
        expect(bugWebhookUrlOk(ok), ok).not.toBeNull()
      for (const bad of [
        'https://hooks.example.com:6379/x',
        'https://hooks.example.com:25/x',
        'https://1.1.1.1:22/x',
        'https://router.lan/x',
        'https://x.corp/x',
        'https://a.home.arpa/x',
        'https://wiki.intranet/x',
      ])
        expect(bugWebhookUrlOk(bad), bad).toBeNull()
    })
    it('a webhook address in a log or the notes is redacted, and signed-URL values too', () => {
      const out = JSON.stringify(
        redactReport({
          what_went_wrong: 'posted to https://hooks.slack.com' + '/services/T0AAA/B0BBB/abcdefghijklmnopqrstuvwx',
          versions: { app: '1', bridge: '1', relay: '1', claude_code: '1' },
          recent_errors: ['https://discord.com/api/webhooks/123/tok-en_value'],
          logs: 'GET https://bucket.example.com/f?X-Amz-Signature=deadbeef&x=1',
        }),
      )
      for (const leaked of ['abcdefghijklmnopqrstuvwx', 'tok-en_value', 'deadbeef'])
        expect(out, leaked).not.toContain(leaked)
    })
  })

  describe('redactReport', () => {
    it("runs `talos-app report`'s redaction over every text of the report", () => {
      const token = 'A'.repeat(40)
      const r: BugReportBodyT = {
        what_went_wrong: `it said Bearer ${token}`,
        expected: 'api_key=sk-live-123',
        versions: { app: '1', bridge: '1', relay: '1', claude_code: '1' },
        recent_errors: [`TELEGRAM 123456789:${'b'.repeat(35)}`],
        logs: `password: hunter2\nsetup link /enroll#${'c'.repeat(20)}`,
        messages: [{ role: 'you', text: `secret=${token}` }],
      }
      const out = JSON.stringify(redactReport(r))
      for (const leaked of [token, 'sk-live-123', 'hunter2', 'b'.repeat(35), 'c'.repeat(20)])
        expect(out, leaked).not.toContain(leaked)
      expect(redactReport(r).versions).toEqual(r.versions)
    })
  })
})
