// The Nyx sign-in relay hop: the capability name, the two frames and the one public route are registered where every other
// frame and route is, and the frames refuse what the relay must never carry.
import { describe, expect, it } from 'vitest'
import {
  FRAME_TABLE,
  frameSchemas,
  NYX_PENDING_TTL_MS,
  NYX_READ_FEATURE,
  NyxCallbackFrame,
  NyxConnectFrame,
  ROUTE_LIST,
} from '../src/index.ts'

const env = { v: 1, id: '01HZX0000000000000000000A0', ts: '2026-12-09T10:00:00.000Z' }
const STATE = 'A'.repeat(43)
const connect = {
  ...env,
  type: 'nyx.connect',
  state: STATE,
  consumer: 'memory',
  client_id: 'c1',
  issuer: 'https://nyx.example.com',
}
const callback = { ...env, type: 'nyx.callback', state: STATE, code: 'abc', iss: 'https://nyx.example.com' }

describe('nyx sign-in registration', () => {
  it('names the capability and registers both frame schemas', () => {
    expect(NYX_READ_FEATURE).toBe('nyx-read/1')
    expect(frameSchemas['nyx.connect']).toBe(NyxConnectFrame)
    expect(frameSchemas['nyx.callback']).toBe(NyxCallbackFrame)
  })

  it('lets nyx.connect travel only bridge to relay and nyx.callback only relay to bridge, never stored', () => {
    for (const [t, dir] of [
      ['nyx.connect', 'bridge_to_relay'],
      ['nyx.callback', 'relay_to_bridge'],
    ] as const) {
      const row = FRAME_TABLE[t]
      expect(row.dirs).toEqual([dir])
      expect(row.durable).toBe(false)
      expect(row.signed).toBeNull()
    }
  })

  it('parses a good connect and callback', () => {
    expect(NyxConnectFrame.safeParse(connect).success).toBe(true)
    expect(NyxCallbackFrame.safeParse(callback).success).toBe(true)
  })

  it('refuses a guessable state and an issuer that is not https', () => {
    expect(NyxConnectFrame.safeParse({ ...connect, state: 'short' }).success).toBe(false)
    expect(NyxConnectFrame.safeParse({ ...connect, issuer: 'http://nyx.example.com' }).success).toBe(false)
    expect(NyxCallbackFrame.safeParse({ ...callback, state: 'short' }).success).toBe(false)
  })

  it('refuses a connect that carries a verifier or token field', () => {
    expect(NyxConnectFrame.safeParse({ ...connect, code_verifier: 'x' }).success).toBe(false)
    expect(NyxConnectFrame.safeParse({ ...connect, access_token: 'x' }).success).toBe(false)
  })

  it('lists GET /oauth/nyx in the route table as a public route and keeps the pending time short', () => {
    const r = ROUTE_LIST.find((x) => x.path === '/oauth/nyx')
    expect(r?.method).toBe('GET')
    expect(r?.auth).toBe('none')
    expect(NYX_PENDING_TTL_MS).toBeLessThanOrEqual(10 * 60_000)
  })
})
