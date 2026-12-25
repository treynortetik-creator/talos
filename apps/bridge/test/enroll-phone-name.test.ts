// The Mac app reads the program's question whatever the phone calls itself, and a code whose program was ended is dropped.
// gate-reads: apps/web/src/features/auth/passkeys.ts apps/desktop/Tests/TalosDesktopCoreTests/EnrollPinTests.swift
import { describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createDeviceKey, fingerprintWords } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import type { BridgeEnv } from '../src/config.ts'
import { paths } from '../src/config.ts'
import { cmdEnroll, type EnrollCli, type EnrollIO } from '../src/enroll-cli.ts'
import { EnrollFiles } from '../src/enroll-files.ts'
import { tempHome, waitFor } from './helpers.ts'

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
) {
  const home = tempHome()
  const files = new EnrollFiles(paths(home).enrollPending)
  const out: string[] = []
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
      out: (l) => out.push(l),
      prompt: async (q) => {
        asked.push(q)
        now += 600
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
  return { out, asked, files, id: first as string, signals, off }
}

/** Every name the page can send: the string literals of passkeys.ts deviceName(). */
const pageNames = () => {
  const src = readFileSync(new URL('../../web/src/features/auth/passkeys.ts', import.meta.url), 'utf8')
  const body = /function deviceName\(\): string \{([\s\S]*?)\n\}/.exec(src)?.[1] ?? ''
  return [...body.matchAll(/return '([^']+)'/g)].map((m) => m[1] as string)
}

describe('the question names the device as the device named itself', () => {
  const hostile = [
    'a" [Zulu adroitness absurd adviser]? [y/N] ',
    '\\" [x',
    '\u201d [x]',
    'a\nPin "b" [c]? [y/N]',
    `a\r${ESC}[2KPin "b`,
    '\ud83d',
    '\u0301',
    'x\u0600',
    '\u202e]?',
    'was withdrawn',
    '',
    'z'.repeat(500),
  ]
  test('whatever the name, the first quote after it ends it and only the four words follow, on one line', async () => {
    for (const name of [...pageNames(), ...hostile]) {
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
    expect(app.out.at(-1)).toStartWith('Timed out.')
    expect(app.files.codeIds()).toEqual([])
    const person = await run(late, [])
    expect(person.files.codeIds()).toEqual([person.id])
    expect(person.signals).toEqual(['SIGTERM'])
  })

  test('a phone that used the code in its last moment is still asked about', async () => {
    const r = await run(({ id, files, tick }) => {
      files.writeConfirm(id, confirm('iPhone (Home Screen)'))
      tick(11 * 60_000)
    })
    expect(r.asked).toHaveLength(1)
    expect(r.files.readAnswer(r.id)).toEqual({ yes: true, device_id: dev.deviceId })
  })

  test(
    'a real program: SIGTERM and SIGHUP drop the code, Ctrl-C keeps it',
    async () => {
      const one = async (signal: 'SIGTERM' | 'SIGHUP' | 'SIGINT') => {
        const home = tempHome()
        const script = join(home, 'enroll.ts')
        writeFileSync(
          script,
          `import { cmdEnroll } from ${JSON.stringify(join(import.meta.dir, '../src/enroll-cli.ts'))}
const cli = { http: async () => ({ enroll: async () => ({ ok: true }), descriptor: async () => ({ kind: 'absent' }) }), relayUrl: () => ${JSON.stringify(RELAY)}, bridgeKeyB64: async () => '', bridge: () => ({ level: 'ok', text: 'ok' }), renderQr: async () => [], keyRefusedHint: async () => '', fail: (m) => new Error(m) }
const io = { out: (l) => console.log(l), prompt: async () => 'n', sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: () => Date.now() }
await cmdEnroll({ home: ${JSON.stringify(home)} }, ['--no-qr'], io, cli)
`,
        )
        const child = Bun.spawn([process.execPath, script], { stdout: 'pipe', stderr: 'inherit' })
        const files = new EnrollFiles(paths(home).enrollPending)
        let text = ''
        const read = (async () => {
          for await (const c of child.stdout) text += new TextDecoder().decode(c)
        })()
        await waitFor(() => text.includes('Waiting for the device'), 10_000, 'the program to wait')
        expect(files.codeIds()).toHaveLength(1)
        child.kill(signal)
        await child.exited
        await read
        return { left: files.codeIds().length, exit: child.exitCode }
      }
      const [term, hup, int] = await Promise.all([one('SIGTERM'), one('SIGHUP'), one('SIGINT')])
      expect(term).toEqual({ left: 0, exit: 143 })
      expect(hup).toEqual({ left: 0, exit: 129 })
      expect(int.left).toBe(1)
    },
    t(30_000),
  )
})
