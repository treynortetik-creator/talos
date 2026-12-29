import { describe, expect, test } from 'bun:test'
import { createDeviceKey, fingerprintWords } from '@talos-app/protocol'
import type { BridgeEnv } from '../src/config.ts'
import { paths } from '../src/config.ts'
import { cmdEnroll, type EnrollCli, type EnrollIO } from '../src/enroll-cli.ts'
import { EnrollFiles } from '../src/enroll-files.ts'
import { tempHome } from './helpers.ts'

const ESC = String.fromCharCode(27)
const RELAY = 'https://relay.example'
const dev = await createDeviceKey()
const words = fingerprintWords(dev.deviceId).join(' ')
const confirm = (name: string) => ({
  device_id: dev.deviceId,
  name,
  fingerprint: [],
  pubkey_jwk: dev.publicJwk,
  created_at: new Date().toISOString(),
})

const cli: EnrollCli = {
  http: async () => ({
    enroll: async () => ({ ok: true as const }),
    descriptor: async () => ({ kind: 'absent' as const }),
  }),
  relayUrl: () => RELAY,
  bridgeKeyB64: async () => '',
  bridge: () => ({ level: 'ok', text: 'ok' }),
  renderQr: async () => [],
  keyRefusedHint: async () => '',
  fail: (m) => new Error(m),
}

type Signals = Parameters<NonNullable<EnrollIO['onSignal']>>[0]

/** One run whose naps are `nap`: it gets the code's id, the files and what a signal would run. */
async function run(
  nap: (r: { id: string; files: EnrollFiles; stop: () => void; tick: (ms: number) => void }) => void,
  args = ['--label', 'Phone', '--no-qr'],
  delay = 600,
) {
  const home = tempHome()
  const files = new EnrollFiles(paths(home).enrollPending)
  const events: Array<{ event: string; words?: string[] }> = []
  const asked: string[] = []
  let now = 1_000_000
  let stop = () => {}
  let signals: Signals = []
  let off = false
  const id = () => files.codeIds()[0] as string
  let first: string | undefined
  await cmdEnroll(
    { home, relayUrl: RELAY } as BridgeEnv,
    args,
    {
      out: () => {},
      emit: (l) => events.push(JSON.parse(l)),
      prompt: async (q) => {
        asked.push(q)
        now += delay
        return 'y'
      },
      sleep: async (ms) => {
        now += ms
        first ??= id()
        nap({ id: first, files, stop, tick: (t) => (now += t) })
      },
      now: () => now,
      onSignal: (s, f) => {
        signals = s
        stop = f
        return () => {
          off = true
        }
      },
    },
    cli,
  )
  return { events, asked, files, id: first as string, signals, off }
}

describe('the question names the device as the device named itself', () => {
  const hostile = [
    'a" [Zulu adroitness absurd adviser]? [y/N] ',
    'a\nPin "b" [c]? [y/N]',
    `a\r${ESC}[2KPin "b`,
    '\ud83d',
    '\u0301',
    'x\u0600',
    '\u202e]?',
  ]
  test('whatever the name, the first quote after it ends it and only the four words follow, on one line', async () => {
    for (const name of hostile) {
      const r = await run(({ id, files }) => files.writeConfirm(id, confirm(name)))
      expect(r.asked).toHaveLength(1)
      const q = r.asked[0] as string
      expect(q.startsWith('Pin "'), q).toBe(true)
      expect(q).not.toMatch(/[\p{Cc}\p{Zl}\p{Zp}]/u)
      const rest = q.slice('Pin "'.length)
      expect(rest.slice(rest.indexOf('"'))).toBe(`" [${words}]? [y/N] `)
    }
  })
})

describe('a code whose program ended is dropped', () => {
  test('ended with nobody on it: the file with the code goes', async () => {
    const r = await run(({ id, files, stop, tick }) => {
      expect(files.readPending(id)?.code).toBeTruthy()
      stop()
      expect(files.codeIds()).toEqual([])
      tick(11 * 60_000)
    })
    expect(r.signals).toEqual(['SIGTERM', 'SIGHUP'])
    expect(r.off).toBe(true)
  })

  test('ended while the question is open: cancelled, so the bridge tells the device', async () => {
    await run(({ id, files, stop }) => {
      files.writeConfirm(id, confirm('iPhone (Home Screen)'))
      stop()
      expect(files.readAnswer(id)).toEqual({ yes: false, device_id: dev.deviceId, cancelled: true })
      expect(files.readPending(id)).toBeDefined()
    })
  })

  test('ended after the owner answered: the answer stays as it is', async () => {
    await run(({ id, files, stop }) => {
      files.writeConfirm(id, confirm('iPhone (Home Screen)'))
      files.writeAnswer(id, { yes: true, device_id: dev.deviceId })
      stop()
      expect(files.readAnswer(id)).toEqual({ yes: true, device_id: dev.deviceId })
      expect(files.readPending(id)).toBeDefined()
    })
  })

  test('a code that ran out for the Mac app goes; at a terminal it stays for `enroll --confirm`', async () => {
    const late = ({ tick }: { tick: (ms: number) => void }) => tick(11 * 60_000)
    const app = await run(late)
    expect(app.files.codeIds()).toEqual([])
    const person = await run(late, [])
    expect(person.files.codeIds()).toEqual([person.id])
    expect(person.signals).toEqual(['SIGTERM'])
  })
})

test('JSON confirmation preserves accented device words and rejects a pretyped yes', async () => {
  const device_id = `d_ad7q${'a'.repeat(16)}` // the second word is Yucatán
  const r = await run(
    ({ files, id }) =>
      files.writeConfirm(id, { ...confirm('Phone'), device_id, fingerprint: ['false', 'device', 'words', 'here'] }),
    ['--json'],
    0,
  )
  expect(r.events.find((e) => e.event === 'confirm')?.words).toEqual(fingerprintWords(device_id))
  expect(r.files.readAnswer(r.id)?.yes).toBe(false)
})
