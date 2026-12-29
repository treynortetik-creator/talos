// Every shape of a secret that must not reach a log, a report or another agent.
import { describe, expect, it } from 'vitest'
import { bugWebhookUrlOk, checkConfigPatch, redactReport, stripDeviceHidden } from '../src/index.ts'
import { redact } from '../src/redact.ts'
import { redactForPeer } from '../src/redact-peer.ts'

it('escaped base64 cannot leak in a report or to another agent', () => {
  const value = Buffer.from(Array.from({ length: 30 }, (_, i) => (71 * i + 3) % 256)).toString('base64')
  for (const encoded of [value, value.replaceAll('/', '\\/'), encodeURIComponent(value)]) {
    const line = `out: "${encoded}" done`
    for (const text of [redact(line), redactForPeer(line).text]) {
      for (const part of value.split(/[/+=]/).filter((x) => x.length >= 6)) expect(text).not.toContain(part)
    }
  }
})

it('scrubs mixed credentials even in quoted headers and setup links', () => {
  const lines = [
    'Authorization: Digest CanaryA1',
    'TalosBridge CanaryB2',
    'Cookie: a=CanaryC3; b="CanaryD4"',
    'https://app.example.org/enroll#CanaryE5',
    'https://hooks.zapier.com/hooks/catch/1234/CanaryF6',
    `bot123456:CanaryG7${'a'.repeat(22)}`,
    `BRIDGE_PUBKEY=CanaryH8${'x'.repeat(15)}`,
    'PASSWORD=CanaryI9 other words',
    'https://user:CanaryJ1@example.org/path',
    'Bearer CanaryK2',
  ]
  const out = redact(lines.join('\n'))
  expect(out).not.toContain('Canary')
  expect(out).toContain('example.org')
})

it('reports hide home directories while keeping paths useful', () => {
  expect(
    redact('cat /home/alex/.cfg and /home/alex/app/log', { userHome: '/home/alex', appHome: '/home/alex/app' }),
  ).toBe('cat ~/.cfg and $TALOS_APP_HOME/log')
})

describe('redact escaped', () => {
  // made-up, 26 characters
  const BODY = 'Ab3dEf6hIj9kLm2nOp5q'

  describe('redact: a short prefixed token right after an escape or a letter', () => {
    it('cuts github_pat_ and gh*_ tokens after an escape', () => {
      expect(redact(`a\\tgithub_pat_${BODY}`)).not.toContain(BODY)
      expect(redact(`a\\nghp_${BODY}`)).not.toContain(BODY)
      expect(redact(`a%20xoxb-${BODY}`)).not.toContain(BODY)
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
  })
})

describe('redact log', () => {
  // #1812 R1-3: the bridge's logger redacts with `redact(text, { log: true })`: only the credential-shaped rules. The generic 32+ character
  // rule and the connection-id rule stay out, so ids, UUIDs, hashes and long names stay readable in bridge.log. Every other caller of
  // redact() gets the same bytes as before.
  const CONN = 'cn_0123456789abcdefghijAB'

  describe('redact with { log: true }', () => {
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

  describe('ssh-keygen: an empty JSON-escaped value', () => {
    it('a non-empty JSON-escaped value, spaces and an escaped quote inside', () => {
      gone('{"cmd":"ssh-keygen -N \\"my pass AAA1\\" -f k"}', 'my pass', 'AAA1')
      gone('{"cmd":"ssh-keygen -N \\"aa\\"b cAAA1\\" -P oldBBB2"}', 'cAAA1', 'oldBBB2')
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
})

it('a large report with repeated secret names cannot monopolize the relay', () => {
  const factor = Number(process.env.TALOS_TEST_TIME_FACTOR) || 1
  const report = `${'token.'.repeat(3500)}\n${'a://u:x@'.repeat(2500)}`
  const start = performance.now()
  redact(report)
  expect(performance.now() - start).toBeLessThan(300 * Math.max(1, factor))
})
