// gate-reads: apps/relay/src/*.ts
import { Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { createLogger, installConsoleScrub } from '../../src/core/log.ts'

function capture(hashKey = 'k1') {
  const lines: string[] = []
  const destination = new Writable({
    write(chunk, _enc, cb) {
      lines.push(String(chunk))
      cb()
    },
  })
  return { log: createLogger('debug', { hashKey, destination }), out: () => lines.join('') }
}

// Values a log line must never carry, in the shapes they really arrive in.
const IPV4 = '203.0.113.77'
const IPV6 = '2001:db8:85a3:1234:5678:8a2e:370:7334'
const IPV6_SHORT = '2001:db8::ff00:42:8329'
const MAPPED = '::ffff:198.51.100.9'
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1'
const URLV = 'https://relay.example.test/v2/share/abc123?token=SECRETQ&u=1'
const PATHV = `/3/device/${'a1b2c3d4'.repeat(8)}`
const APNS_TOKEN = 'ab12cd34'.repeat(8)
const FCM_TOKEN = `${'fcm'.repeat(10)}:${'APA91bH'.repeat(25)}`
const DEVICE_NAME = 'Quincy’s iPhone 15 Pro'
const OSVER = 'iOS 17.4.1'
const SECRETS = [
  IPV4,
  IPV6,
  IPV6_SHORT,
  '198.51.100.9',
  'AppleWebKit',
  'iPhone OS',
  URLV,
  'SECRETQ',
  'abc123',
  PATHV,
  '/3/device',
  APNS_TOKEN,
  FCM_TOKEN,
  DEVICE_NAME,
  OSVER,
  'iPhone 15',
]

it('scrubs identifying details from log fields, errors and child loggers', () => {
  const { log, out } = capture()
  log.child({ ip: IPV4, user_agent: UA, endpoint: URLV, device_name: DEVICE_NAME, device_os: OSVER }).error(
    {
      holder_ip: MAPPED,
      ips: [IPV4, IPV6, IPV6_SHORT],
      push_token: APNS_TOKEN,
      fcm_token: FCM_TOKEN,
      device: { name: DEVICE_NAME, model: 'iPhone 15 Pro', os: OSVER, token: APNS_TOKEN },
      err: Object.assign(new Error(`failed ${URLV} ${IPV4}`), { stack: `Error: at ${PATHV}` }),
      nested: { note: `from ${IPV6} with ${UA}`, target: PATHV },
      list: [`x ${IPV4}`, URLV],
    },
    `delivery failed for ${IPV4} and ${URLV}`,
  )
  const text = out()
  expect(text).toContain('delivery failed')
  for (const secret of SECRETS) expect(text).not.toContain(secret)
})

describe('console privacy', () => {
  it('a console wrapper scrubs everything any code prints, including a dependency handing it a raw error', () => {
    const seen: unknown[][] = []
    const fake = {
      error: (...a: unknown[]) => void seen.push(a),
      warn: (...a: unknown[]) => void seen.push(a),
      info: (...a: unknown[]) => void seen.push(a),
      log: (...a: unknown[]) => void seen.push(a),
      debug: (...a: unknown[]) => void seen.push(a),
    } as unknown as Console
    const restore = installConsoleScrub(fake, 'shared-key')
    fake.error(new Error(`boom at ${URLV} from ${IPV4}`), `raw ${IPV6_SHORT}`, { ip: IPV4, url: URLV })
    fake.warn(`warn ${IPV4}`)
    const text = JSON.stringify(seen)
    for (const s of [IPV4, IPV6_SHORT, 'SECRETQ', URLV]) expect(text).not.toContain(s)
    expect(seen).toHaveLength(2)
    restore()
  })
})

describe('bytes, and the key that hides addresses', () => {
  it('a buffer prints only its length', () => {
    const { log, out } = capture()
    log.info({ blob: Buffer.alloc(5000) }, 'm')
    expect(out()).toContain('[bytes 5000]')
    expect(out().length).toBeLessThan(300)
  })
})
