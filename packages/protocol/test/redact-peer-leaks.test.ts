// The nine leak areas an earlier give-back design failed on: each must stay cut on the peer path with these rules. Token-shaped values are built at run time from pieces so no secret scanner sees a live credential in this file.
import { describe, expect, it } from 'vitest'
import { redact } from '../src/redact.ts'
import { redactForPeer } from '../src/redact-peer.ts'

const AL = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789aZbYcXdWeVfUgThSiRjQkPlOmNn'
const body = (n: number, seed = 5) =>
  Array.from({ length: n }, (_, i) => AL[(i * 13 + seed * (i >> 3) + 1) % AL.length]).join('')
const bytes = (n: number, first: number[], seed = 3) =>
  Buffer.from([...first, ...Array.from({ length: n - first.length }, (_, i) => (i * 131 + seed * (i >> 2) + 77) % 256)])
const b64 = (b: Buffer) => b.toString('base64')
const wrap = (s: string, w: number) => s.replace(new RegExp(`(.{${w}})`, 'g'), '$1\n').replace(/\n$/, '')
const hex = (n: number, seed = 1) =>
  Array.from({ length: n }, (_, i) => '0123456789abcdef'[(i * 7 + seed * 5 + (i >> 2)) % 16]).join('')
const awsId = () => `${['AK', 'IA'].join('')}Q7ZP4K2M9XB3LC5D`
const BEGIN = `-----BEGIN ${'PRIVATE KEY'}-----`
const END = `-----END ${'PRIVATE KEY'}-----`

const peer = (t: string) => redactForPeer(t)
/** `probe` (a piece of the secret) is gone from the text, and something was cut. */
function mustCut(input: string, probe: string) {
  const r = peer(input)
  expect(r.text, input.slice(0, 200)).not.toContain(probe)
  expect(r.cuts.length, input.slice(0, 200)).toBeGreaterThan(0)
}

describe('base64 decode: a whole credential written in base64 is never given back', () => {
  const pem = `${BEGIN}\n${wrap(body(800), 64)}\n${END}\n`
  const gcp = JSON.stringify(
    {
      type: ['service', 'account'].join('_'),
      project_id: 'p',
      [['private', 'key'].join('_')]: pem,
      client_email: 'a@example.com',
    },
    null,
    2,
  )
  const npmrc = `//registry.npmjs.org/:${['_auth', 'Token'].join('')}=${['npm', '_'].join('')}${body(36)}\n${'@scope:registry=https://npm.example.com/\n'.repeat(18)}`
  const cases: Record<string, string> = {
    'a PKCS8 DER key': b64(bytes(1200, [0x30, 0x82, 0x04, 0xbd, 0x02, 0x01, 0x00])),
    'a DER key with a one-byte length': b64(bytes(1200, [0x30, 0x81, 0x9f, 0x02])),
    'a PEM key in base64 (kubeconfig client-key-data)': b64(Buffer.from(pem.repeat(1))),
    'a pretty-printed service account JSON': b64(Buffer.from(gcp)),
    'a base64 .npmrc with an auth token line': b64(Buffer.from(npmrc)),
    'a JSON file with a password in it': b64(
      Buffer.from(`{\n  "db": "x",\n  "password": "${body(20)}",\n  "pad": "${'x'.repeat(800)}"\n}\n`),
    ),
    'an INI file with a secret in it': b64(
      Buffer.from(`[default]\naws_secret_access_key = ${body(30)}\n${'region = us-east-1\n'.repeat(50)}`),
    ),
  }
  for (const [name, blob] of Object.entries(cases)) {
    it(`${name}: one line, wrapped at 64 and at 76, and under a label`, () => {
      expect(blob.length).toBeGreaterThan(1000)
      const probe = blob.slice(40, 70)
      for (const t of [blob, wrap(blob, 64), wrap(blob, 76), `data:\n${wrap(blob, 64)}\nend`, `key:\n${blob}`])
        mustCut(t, probe)
    })
  }
  it('a blob under a name that says a keystore, a key or a secret, whatever the bytes are', () => {
    const blob = b64(bytes(1200, [0x7f, 0x11]))
    for (const name of [
      'P12_KEYSTORE_BASE64=',
      'client-key-data:',
      'tls.key:',
      'secret:',
      'KEYSTORE:',
      'PFX_B64=',
      'cert key:',
    ])
      mustCut(`${name}\n${wrap(blob, 64)}\n`, blob.slice(40, 70))
  })
})

describe('R1-2: a later cut that covers an earlier one is never given back', () => {
  const caps = 'QWERTYUIOPASDFGHJKLZXCVBNMQWERTYUIOP'
  it.each([
    [`token = os.environ[${awsId()}]`, awsId()],
    [`token = config.get(${awsId()})`, awsId()],
    [`password = creds(${awsId()})`, awsId()],
    [`token = keys[${caps}]`, caps],
    [`token = process.env.${awsId()}`, awsId()],
  ])('%s', (t, probe) => mustCut(t, probe))
  it('a name of 32 or more characters is not a name the call rule reads, and its cut is not given back', () => {
    expect(caps.length).toBeGreaterThanOrEqual(32)
    expect(peer(`token = keys[${caps}]`).given).toBe(0)
  })
})

describe('R1-3: a hash near a secret-sounding word on its line or above is not given back', () => {
  const h32 = hex(32)
  const h64 = hex(64, 2)
  const h40 = hex(40, 3)
  const uuid = `${hex(8)}-${hex(4, 2)}-${hex(4, 3)}-${hex(4, 4)}-${hex(12, 5)}`
  it.each([
    [`${h32}  # slack signing secret`, h32],
    [`Verify webhooks with ${h64} as the HMAC signing secret`, h64],
    [`my api token is below\nvalue ${h40}`, h40],
    [`DD_API_KEY:\n\`\`\`\n${h32}\n\`\`\``, h32],
    [`use as DD_API_KEY:\n- ${h32}\n- ${hex(32, 9)}\n- ${hex(32, 8)}`, hex(32, 8)],
    [`$ cat ~/.config/dd/creds\n${h40}`, h40],
    [`heroku creds:\n${uuid}`, uuid],
    [`slack_signing = "${h32}"`, h32],
    [`| name | value |\n|---|---|\n| hmac | ${h64} |`, h64],
    [`webhook ${h40}`, h40],
  ])('%s', (t, probe) => mustCut(t, probe))
})

describe('R1-4: an Authorization value that is a name is not given back', () => {
  it.each([
    ['Authorization: ApiKey PROD_KEY_7731', 'PROD_KEY_7731'],
    ['Authorization: Zapier-Key HUNTER_22', 'HUNTER_22'],
    ['authorization: Whatever CORRECT_HORSE_BATTERY_X', 'CORRECT_HORSE_BATTERY_X'],
  ])('%s', (t, probe) => mustCut(t, probe))
})

describe('R1-5: a default value passed to a lookup goes with it', () => {
  it.each([
    ['password = os.environ.get("DB_PASSWORD", "TIGERKING")', 'TIGERKING'],
    ['DB_PASSWORD = os.getenv("DB_PASSWORD", "PROD_ADMIN_PW")', 'PROD_ADMIN_PW'],
    ['password = os.environ.get("K", "hunter ")', 'hunter'],
  ])('%s', (t, probe) => mustCut(t, probe))
  it('a default after a name that is not a password: the cut is not given back', () => {
    const t = 'token = config.get("SLACK_TOKEN", default="XYZZY")'
    expect(peer(t).given, t).toBe(0)
  })
  it('only the head of an environment lookup comes back: the shared pass left the arguments in the text anyway', () => {
    const t = 'token = os.environ.get("A", "B", "CORRECTHORSE")'
    expect(redact(t)).toContain('CORRECTHORSE')
    expect(peer(t).text).toBe(t)
  })
})

describe('R1-6: PASSWORD=$ECRET in an env file is a literal password', () => {
  it('is cut with no shell around it', () => {
    mustCut('PASSWORD=$ECRET', 'ECRET')
    mustCut('DB_PASSWORD=$UPPER\nOTHER=1', 'UPPER')
  })
})

describe('R1-7: the owner Slack script, as people really write it', () => {
  const script = [
    '#!/usr/bin/env python3',
    '"""Post a note to Slack. Needs a bot token (xoxb-...) in SLACK_BOT_TOKEN."""',
    'import os, requests',
    '',
    'def tok():',
    '    return os.environ["SLACK_BOT_TOKEN"]',
    '',
    'def post(channel, text):',
    '    token = os.environ.get("SLACK_BOT_TOKEN")',
    '    if not token:',
    '        raise SystemExit("set SLACK_BOT_TOKEN first")',
    '    url = "https://slack.com/api/chat.postMessage"',
    '    h = {"Authorization": "Bearer " + tok(), "Content-Type": "application/json"}',
    '    g = {"Authorization": f"Bearer {tok()}", "Content-Type": "application/json; charset=utf-8"}',
    '    body = {"channel": channel, "text": text}',
    '    r = requests.post(url, headers={"Authorization": "Bearer " + tok()}, json=body)',
    '    r = requests.post(url, headers={"Authorization": f"Bearer {tok()}"}, json=body)',
    '    return requests.post(url, headers={"Authorization": f\'Bearer {tok()}\', "Content-Type": "application/json"}, json=body)',
    '',
    'const headers = { Authorization: `Bearer $' + '{tok()}`, "Content-Type": "application/json" }',
    'headers={"Authorization": "Bearer " + tok(), "Content-Type": "application/json"}',
    '',
  ].join('\n')
  it('with a real-shaped Slack token added, that token is gone and reported', () => {
    const real = `${['xo', 'xb'].join('')}-${'1234567890'}12-1234567890123-aB3dE5gH7jK9mN1pQ3sT5vXz`
    const t = `${script}# old value: ${real}\n`
    const r = peer(t)
    expect(r.text).not.toContain(real)
    expect(r.text).not.toContain('1234567890123')
    expect(r.cuts.some((x) => x.line === t.split('\n').length - 1)).toBe(true)
  })
  it('a secret in the tail after the expression stays cut', () => {
    mustCut('h = {"Authorization": "Bearer " + tok(), "password": "Xk9mQ2vLz9"}', 'Xk9mQ2vLz9')
    mustCut(
      'requests.post(u, headers={"Authorization": f"Bearer {tok()}"}, data={"api_key": "Xk9mQ2vLz9"})',
      'Xk9mQ2vLz9',
    )
    mustCut('headers={"Authorization": "Bearer " + tok(), "X-Api-Key": "Xk9mQ2vLz9"}', 'Xk9mQ2vLz9')
  })
})

describe('R2-1: a name glued to a value, or a name that holds a value, is cut', () => {
  it.each([
    ['GITHUB_2FA_JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', 'JBSWY3DPEHPK3PXP'],
    ['the staging one is PK_LIVE_51HZQ8RT2KXMN4VB7YCLQW9DJ3FA6SPE', '51HZQ8RT2KXMN4VB7YCLQW9DJ3FA6SPE'],
    ['use `DEPLOY_KEY_8F3KQ2M9XB7LC5D4ZP1RW6TY` for it', '8F3KQ2M9XB7LC5D4ZP1RW6TY'],
  ])('%s', (t, probe) => mustCut(t, probe))
})

describe('R2-2: when the cuts cannot be laid against the text one way only, nothing comes back', () => {
  const A32 = 'A'.repeat(32)
  it.each([
    [`redis://:1.2.3@h,Hunter2Secret@h,${A32}`, 'Hunter2Secret'],
    [`redis://:m_01ARZ3NDEKTSV4RRFFQ69G5FAV@h,tail@h,${A32}`, 'ARZ3NDEKTSV4RRFFQ69G5FAV'],
    [`redis://:1.2.3@h,Hunter2Secret@h,${A32}`, '1.2.3'],
  ])('%s', (t, probe) => {
    mustCut(t, probe)
    expect(peer(t).given).toBe(0)
  })
  it('an unsure layout is reported as a count, with no line number', () => {
    const r = peer(`redis://:m_01ARZ3NDEKTSV4RRFFQ69G5FAV@h,tail@h,${A32}`)
    expect(r.cuts.length).toBeGreaterThan(0)
    expect(r.cuts.every((x) => x.line === 0)).toBe(true)
  })
})

describe('R2-3: the password of a link is cut whatever its shape', () => {
  it.each([
    ['redis://:#4471923@example.com', '4471923'],
    ['postgres://:m_01ARZ3NDEKTSV4RRFFQ69G5FAV@example.com/app', 'ARZ3NDEKTSV4RRFFQ69G5FAV'],
    ['redis://:#88213@example.com/0', '88213'],
    ['redis://:1.2.3@example.com', '1.2.3'],
    ['redis://:1.2.3@example.com:6379', '1.2.3'],
  ])('%s', (t, probe) => mustCut(t, probe))
})

describe('R2-4: only a whole 40-hex git sha comes back, and only after a git word', () => {
  it.each([
    ['tip 0cc175b9c0f1b6a831c399e269772661 works for mailgun', '0cc175b9c0f1b6a831c399e269772661'],
    ['parent 5d41402abc4b2a76b9719d911017c592', '5d41402abc4b2a76b9719d911017c592'],
    ['commit 5d41402abc4b2a76b9719d911017c592', '5d41402abc4b2a76b9719d911017c592'],
    ['head 2fd4e1c67a2d28fced849ee1bb76e7391b93eb12', '2fd4e1c67a2d28fced849ee1bb76e7391b93eb12'],
    ['commit 2fd4e1c67a2d28fced849ee1bb76e739', '2fd4e1c67a2d28fced849ee1bb76e739'],
    ['commit 2fd4e1c67a2d28fced849ee1bb76e7391b93eb12a', '2fd4e1c67a2d28fced849ee1bb76e7391b93eb12'],
  ])('%s', (t, probe) => mustCut(t, probe))
})

describe('R2-5: a UUID after a bare "id" is cut', () => {
  it('use id <uuid> for the heroku account', () => {
    const uuid = '3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f'
    mustCut(`use id ${uuid} for the heroku account`, uuid)
    mustCut(`the account id ${uuid}`, uuid)
  })
})

describe('R2-6: a keyword or an environment head is not given back next to a cut or a value', () => {
  it.each([
    ['password: raise', 'raise'],
    ['for the test db, password: pass', 'password: pass'],
    ['with the staging db, the password: pass', 'password: pass'],
    ['if you need to log in, password: pass', 'password: pass'],
    ['for the demo, token: None', 'token: None'],
    ['x = os.environ.get(sk' + '-ant-abcdefghijkl)', 'sk' + '-ant-abcdefghijkl'],
    ['token = os.environ.get("ghp_abcdEFGH1234abcdEFGH1234")', 'ghp_abcdEFGH1234abcdEFGH1234'],
  ])('%s', (t, probe) => mustCut(t, probe))
})
