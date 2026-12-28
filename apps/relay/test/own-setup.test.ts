// A server from a one-click template: the keys it makes for itself, its first invite, and whose address it counts.
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { AuthCore } from '../src/auth/core.ts'
import { findJoinCodeHash } from '../src/auth/join-store.ts'
import { forwardedHeaders, pickClientIp, pickLockoutKey } from '../src/client-ip.ts'
import { loadEnv } from '../src/env.ts'
import { fillEnv, OWN_INVITE_TTL_MS } from '../src/own-setup.ts'
import { createFakeServices } from './helpers/fake-services.ts'

/** Runs once, beside a start, at its first write to the disk. */
const beside = vi.hoisted(() => ({ run: [] as (() => void)[] }))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  const fsyncSync = (fd: number) => {
    beside.run.pop()?.()
    fs.fsyncSync(fd)
  }
  return { ...fs, fsyncSync }
})

const folder = () => mkdtempSync(join(tmpdir(), 'own-setup-'))
let dir = folder()
afterEach(() => rmSync(dir, { recursive: true, force: true }))
const host = () => ({ NODE_ENV: 'production', DATA_DIR: dir, RAILWAY_ENVIRONMENT_ID: 'e' })
const railway = () => ({ ...host(), RAILWAY_PUBLIC_DOMAIN: 'a.example.com', RAILWAY_VOLUME_MOUNT_PATH: dir })

it('makes its keys once, keeps them on its disk, and refuses to start where they would be lost', () => {
  expect(() => fillEnv({ ...railway(), RAILWAY_VOLUME_MOUNT_PATH: undefined })).toThrow(/no disk/)
  const first = fillEnv(railway())
  expect(loadEnv(first.env)).toMatchObject({ PUBLIC_ORIGIN: 'https://a.example.com', RP_ID: 'a.example.com' })
  expect(statSync(first.ownFile as string).mode & 0o777).toBe(0o600)
  expect(fillEnv(railway())).toEqual(first)
  const mine = { DATA_KEY: 'k', VAPID_PUBLIC_KEY: 'a', VAPID_PRIVATE_KEY: 'b', PUBLIC_ORIGIN: 'https://b.example.com' }
  expect(fillEnv({ ...host(), ...mine })).toEqual({ env: { ...host(), ...mine, RP_ID: 'b.example.com' } })
  rmSync(first.ownFile as string)
  expect(() => fillEnv(railway())).toThrow(/is empty now/)
})

it('first starts beside each other share one set of keys', () => {
  dir = folder()
  let other: unknown
  beside.run.push(() => {
    other = fillEnv(railway())
  })
  expect(fillEnv(railway())).toEqual(other)
  expect(fillEnv(railway())).toEqual(other)
})

it('offers its own invite only while no Mac has joined, and a new one once that has ended', () => {
  dir = folder()
  const { services } = createFakeServices()
  services.env = { ...services.env, OWN_FILE: fillEnv(railway()).ownFile as string }
  let now = 1_800_000_000_000
  services.clock = { ...services.clock, now: () => now }
  const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  const boot = () => {
    out.mockClear()
    const core = new AuthCore(services)
    return { core, code: /#c=(\S+)/.exec(String(out.mock.calls[0]?.[0]))?.[1] ?? '' }
  }
  const code = boot().code
  expect(boot().code).toBe(code)
  now += OWN_INVITE_TTL_MS
  const late = boot()
  expect(late.code).not.toBe(code)
  const mac = Buffer.alloc(32, 7).toString('base64url')
  const join = (c: string) => late.core.redeemJoin(findJoinCodeHash(services.db, c) as string, mac)
  expect([join(code), join(late.code).ok]).toEqual([{ ok: false, reason: 'revoked' }, true])
  expect(boot().code).toBe('')
  out.mockRestore()
})

it('on Render a visitor cannot choose the address the limits count', () => {
  const env = { CLIENT_IP_HEADER: fillEnv({ RENDER: 'true' }).env.CLIENT_IP_HEADER as string }
  const sent: Record<string, string> = { 'x-real-ip': '203.0.113.1', 'x-forwarded-for': '203.0.113.1, 198.51.100.4' }
  const seen = { ...forwardedHeaders((n) => sent[n], env), hops: 1 }
  expect([pickClientIp(seen), pickLockoutKey(seen)]).toEqual(['198.51.100.4', null])
})
