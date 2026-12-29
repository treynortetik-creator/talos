// gate-reads: apps/desktop/Sources/TalosDesktopCore/EnrollOutput.swift
import { expect, test } from 'bun:test'
import {
  b64urlEncode,
  bridgeKeyFingerprint,
  generateBridgeKey,
  parseEnrollFragment,
  type RelayDescriptorReadT,
} from '@talos-app/protocol'
import type { BridgeEnv } from '../src/config.ts'
import { cmdEnroll, type EnrollCli, type EnrollIO } from '../src/enroll-cli.ts'
import { RelayHttp } from '../src/relay-http.ts'
import { tempHome } from './helpers.ts'

const RELAY = 'https://relay.example'
const RAW = Uint8Array.from({ length: 32 }, (_, i) => i + 1)
const KEY = await generateBridgeKey().then((k) => ({
  privateKey: k.privateKey,
  publicKeyB64: k.publicKeyB64,
  keyId: k.keyId,
}))
const DESCRIPTOR: RelayDescriptorReadT = {
  protocol: 1,
  relay_version: '1.0.0',
  relay_id: 'r_abcdefghijklmnopqrst',
  kind: 'self',
  min_app: '1.0.0',
}

type Desc = Awaited<ReturnType<RelayHttp['descriptor']>>
const FOUND: Desc = { kind: 'found', descriptor: DESCRIPTOR }

async function run(descriptor: () => Promise<Desc>, args: string[] = []) {
  const home = tempHome()
  const env = { home, relayUrl: RELAY } as BridgeEnv
  const out: string[] = []
  let now = 1_000_000
  const io: EnrollIO = {
    out: (l) => out.push(l),
    prompt: async () => 'n',
    sleep: async () => {
      now += 11 * 60_000 // the foreground wait gives up
    },
    now: () => now,
  }
  const cli: EnrollCli = {
    http: async () => ({
      enroll: async () => ({ ok: true as const }),
      descriptor,
    }),
    relayUrl: () => RELAY,
    bridgeKeyB64: async () => b64urlEncode(RAW),
    bridge: () => ({ level: 'ok', text: 'ok' }),
    renderQr: async (t) => [`QR:${t}`],
    keyRefusedHint: async () => '',
    fail: (m) => new Error(m),
  }
  const exit = await cmdEnroll(env, args, io, cli)
  const link = out.find((l) => l.startsWith(`${RELAY}/enroll#`)) as string
  const qr = out.find((l) => l.startsWith('QR:'))
  return { exit, link, qr }
}

const FP = bridgeKeyFingerprint(RAW)

test('a person at a terminal: the link and its QR carry fp= of this bridge key', async () => {
  const r = await run(async () => FOUND)
  expect(r.exit).toBe(0)
  expect(r.link.endsWith(`&fp=${FP}`)).toBe(true)
  expect(r.qr).toBe(`QR:${r.link}`)
  const p = parseEnrollFragment(r.link)
  expect(p.ok && p.fp).toBe(FP)
})

test('descriptor discovery sends no authorization', async () => {
  const http = new RelayHttp(
    RELAY,
    () => KEY,
    (async (_url: string, init?: RequestInit) => {
      expect(new Headers(init?.headers).has('authorization')).toBe(false)
      return Response.json(DESCRIPTOR)
    }) as never,
    30,
  )
  expect((await http.descriptor()).kind).toBe('found')
})
