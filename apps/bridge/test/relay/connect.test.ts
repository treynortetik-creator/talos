// `talos-app relay connect | disconnect | status`: a Railway token pasted once, kept in the key store, never anywhere else.

import { describe, expect, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { readConnection } from '../../src/relay/files.ts'
import { homeScopeSuffix } from '../../src/secrets/home-scope.ts'
import {
  allFiles,
  cli,
  ENV_ID,
  FAKE_ACCOUNT_TOKEN,
  FAKE_PROJECT_TOKEN,
  PROJECT_ID,
  RELAY_SERVICE_ID,
  useWorldCleanup,
  world,
} from './helpers.ts'

useWorldCleanup()

const file = (home: string) => join(home, 'relay-connect.json')
const stored = (w: ReturnType<typeof world>) => [...w.secrets.data.entries()]

describe('relay connect with a project token', () => {
  test('is identified by the project header, named, confirmed and stored', async () => {
    const w = world()
    const r = await cli(w, ['relay', 'connect'], { secret: FAKE_PROJECT_TOKEN, answers: ['y'] })
    expect(r.code, r.all).toBe(0)
    const f = JSON.parse(readFileSync(file(w.home), 'utf8'))
    expect(f).toMatchObject({
      v: 1,
      via: 'token',
      kind: 'project',
      project_id: PROJECT_ID,
      environment_id: ENV_ID,
      service_id: RELAY_SERVICE_ID,
      auto_update: true,
    })
    expect(statSync(file(w.home)).mode & 0o777).toBe(0o600)
    // the key store holds the token, under this home's own name
    // its own item, and the copy of the token that older versions read (account "relay")
    const own = stored(w).find(([k]) => k.endsWith(`relay:${f.credential_ref}`))
    expect(own?.[1]).toBe(FAKE_PROJECT_TOKEN)
    // under this connection's own account, the ref its file names
    expect(own?.[0]).toBe(`com.talos.app.railway.${homeScopeSuffix(w.home)}\u0000relay:${f.credential_ref}`)
    // identified with the project header only, never the bearer one
    const first = w.railway.calls[0]
    expect(first?.op).toBe('projectToken')
    expect(first?.projectHeader).toBe(FAKE_PROJECT_TOKEN)
    expect(first?.authHeader).toBeUndefined()
  })
  test('a service id that is not an id, or not in this project, stores nothing', async () => {
    const w = world({ railway: { relayDomain: 'nothing.example.test' } })
    for (const bad of ['not an id!', 'aaaaaaaa-0000-4000-8000-000000000000']) {
      const r = await cli(w, ['relay', 'connect'], { secret: FAKE_PROJECT_TOKEN, answers: [bad, 'y'] })
      expect(r.code, bad).toBe(1)
    }
    expect(existsSync(file(w.home))).toBe(false)
    expect(stored(w)).toHaveLength(0)
  })
})

test('warns in the words it was given, and without a typed yes nothing is stored', async () => {
  const w = world()
  for (const answer of ['no', '', 'y']) {
    const r = await cli(w, ['relay', 'connect'], { secret: FAKE_ACCOUNT_TOKEN, answers: [answer] })
    expect(r.code, answer).toBe(1)
  }
  expect(existsSync(file(w.home))).toBe(false)
  expect(stored(w)).toHaveLength(0)
  // it was tried as a project token first, then as a bearer one; and nothing but the identity query ran with it
  const ops = w.railway.calls.map((c) => c.op)
  expect(w.railway.calls.at(-1)?.authHeader).toBe(`Bearer ${FAKE_ACCOUNT_TOKEN}`)
  expect(ops).not.toContain('project')
})

describe('relay connect refuses', () => {
  test('a token on the command line, whatever it looks like', async () => {
    const w = world()
    for (const arg of [FAKE_PROJECT_TOKEN, '5b1f2c3a-0d4e-4f6a-8b7c-9d0e1f2a3b4c', '--token', 'whatever']) {
      const r = await cli(w, ['relay', 'connect', arg], { secret: FAKE_PROJECT_TOKEN, answers: ['y'] })
      expect(r.code, arg).not.toBe(0)
      if (arg === FAKE_PROJECT_TOKEN) expect(r.all).not.toContain(FAKE_PROJECT_TOKEN)
    }
    expect(w.railway.calls).toHaveLength(0)
    expect(stored(w)).toHaveLength(0)
  })
  test('anything but a terminal', async () => {
    const w = world()
    const r = await cli(w, ['relay', 'connect'], { terminal: false, secret: FAKE_PROJECT_TOKEN, answers: ['y'] })
    expect(r.code).toBe(1)
    expect(r.asked).toHaveLength(0)
    expect(w.railway.calls).toHaveLength(0)
    expect(stored(w)).toHaveLength(0)
  })
})

describe('where the token goes', () => {
  test('only into the key store: not on stdout, stderr, any file of the home, the log or a prompt', async () => {
    const w = world()
    const runs = [
      await cli(w, ['relay', 'connect'], { secret: FAKE_PROJECT_TOKEN, answers: ['y'] }),
      await cli(w, ['relay', 'status']),
      await cli(w, ['relay', 'auto', 'off']),
      await cli(w, ['relay', 'update']),
    ]
    for (const r of runs) expect(r.all).not.toContain(FAKE_PROJECT_TOKEN)
    for (const f of allFiles(w.home)) expect(f.text, f.path).not.toContain(FAKE_PROJECT_TOKEN)
    const f = JSON.parse(readFileSync(file(w.home), 'utf8'))
    for (const key of Object.keys(f)) expect(key).not.toMatch(/token|secret|key|bearer/i)
  })
  test('relay-connect.json is never written through a symlink; the token is not left behind', async () => {
    const w = world()
    mkdirSync(w.home, { recursive: true })
    const target = join(w.home, 'elsewhere.json')
    writeFileSync(target, 'keep')
    symlinkSync(target, file(w.home))
    const r = await cli(w, ['relay', 'connect'], { secret: FAKE_PROJECT_TOKEN, answers: ['y'] })
    expect(r.code).toBe(1)
    expect(readFileSync(target, 'utf8')).toBe('keep')
    expect(lstatSync(file(w.home)).isSymbolicLink()).toBe(true)
    expect(stored(w)).toHaveLength(0)
  })
  test('a connection file that is a symlink is not read, so nothing is redeployed from it', () => {
    const w = world()
    const real = join(w.home, 'real.json')
    writeFileSync(
      real,
      JSON.stringify({
        v: 1,
        via: 'app',
        project_id: PROJECT_ID,
        environment_id: ENV_ID,
        service_id: RELAY_SERVICE_ID,
        auto_update: true,
      }),
    )
    expect(readConnection(w.home)).toBeUndefined()
    symlinkSync(real, file(w.home))
    expect(readConnection(w.home)).toBeUndefined()
    unlinkSync(file(w.home))
    writeFileSync(file(w.home), readFileSync(real))
    expect(readConnection(w.home)?.file.via).toBe('app')
  })
  test('a connection of another Talos home has its own key store item', async () => {
    const a = world()
    const b = world()
    b.secrets.data.clear()
    const shared = a.secrets
    await cli({ env: a.env, secrets: shared }, ['relay', 'connect'], { secret: FAKE_PROJECT_TOKEN, answers: ['y'] })
    await cli({ env: b.env, secrets: shared }, ['relay', 'connect'], { secret: FAKE_PROJECT_TOKEN, answers: ['y'] })
    expect(shared.data.size).toBe(4) // per home: its own item and the copy older versions read
    const names = [a.home, b.home].map((h) => `com.talos.app.railway.${homeScopeSuffix(h)}\u0000relay:`)
    const keys = [...shared.data.keys()].filter((k) => k.includes('relay:')).sort()
    expect(keys.map((k) => k.replace(/relay:.*/, 'relay:'))).toEqual(names.sort())
    // each key is the ref its own home's file names
    for (const w of [a, b]) {
      const ref = JSON.parse(readFileSync(file(w.home), 'utf8')).credential_ref
      expect(shared.data.has(`com.talos.app.railway.${homeScopeSuffix(w.home)}\u0000relay:${ref}`)).toBe(true)
    }
  })
})
