// The connection file names its own stored token (relay-connect.json `credential_ref`; the token is the key store item `relay:<ref>`),
// so overlapping connects can never leave one connect's token next to the other's kind (#1023).
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readConnection, writeOwnFile } from '../../src/relay/files.ts'
import { homeScopeSuffix } from '../../src/secrets/home-scope.ts'
import {
  cli,
  connectProject,
  FAKE_ACCOUNT_TOKEN,
  FAKE_PROJECT_TOKEN,
  RELAY_SERVICE_ID,
  useWorldCleanup,
  type World,
  world,
} from './helpers.ts'

useWorldCleanup()

const file = (home: string) => join(home, 'relay-connect.json')
const SERVICE = 'com.talos.app.railway'
const item = (w: World, account: string) => `${SERVICE}.${homeScopeSuffix(w.home)}\u0000${account}`
const accounts = (w: World) => [...w.secrets.data.keys()].map((k) => k.split('\u0000')[1])
const accountArgs = { secret: FAKE_ACCOUNT_TOKEN, answers: ['yes', RELAY_SERVICE_ID, 'y'] }

/** What is on disk: the kind the file says and the token it points at (the ref's item, or the old fixed item without a ref). */
function pair(w: World): { kind: string | undefined; ref: string | undefined; token: string | undefined } {
  const f = JSON.parse(readFileSync(file(w.home), 'utf8')) as { kind?: string; credential_ref?: string }
  const account = f.credential_ref ? `relay:${f.credential_ref}` : 'relay'
  return { kind: f.kind, ref: f.credential_ref, token: w.secrets.data.get(item(w, account)) }
}
const tokenOfKind = (k: string | undefined) => (k === 'project' ? FAKE_PROJECT_TOKEN : FAKE_ACCOUNT_TOKEN)

const refItems = (w: World) => accounts(w).filter((a) => a?.startsWith('relay:'))
const REF_X = 'strayRef0123456789abcdef'
const REF_SWAP = 'swapRef0123456789abcdef'

/** A mark (relay-connect-refs/<ref>) as a connect leaves it, `ageMs` old, and a token under that ref's item. */
function leave(w: World, ref: string, state: 'pending' | 'done', ageMs: number): void {
  const dir = join(w.home, 'relay-connect-refs')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, ref), JSON.stringify({ v: 1, state }), { mode: 0o600 })
  const t = new Date(Date.now() - ageMs)
  utimesSync(join(dir, ref), t, t)
  w.secrets.data.set(item(w, `relay:${ref}`), 'rw_FAKE_stray_0123456789abcdef')
}

/** Another connect finishes (an account token under a new ref, the file naming it, the old item gone), as seen by a command in flight. */
function swapConnection(w: World): void {
  const f = JSON.parse(readFileSync(file(w.home), 'utf8')) as Record<string, unknown>
  w.secrets.data.set(item(w, `relay:${REF_SWAP}`), FAKE_ACCOUNT_TOKEN)
  writeOwnFile(file(w.home), { ...f, kind: 'account', credential_ref: REF_SWAP })
  w.secrets.data.delete(item(w, `relay:${String(f.credential_ref)}`))
}
const usedAccountToken = (w: World): boolean => {
  const call = w.railway.redeploys()[0]
  return call?.authHeader === `Bearer ${FAKE_ACCOUNT_TOKEN}` && call.projectHeader === undefined
}

describe('overlapping connects (#1023)', () => {
  test('a project connect on its last try, with an account connect slipping in each time, still leaves a matching pair', async () => {
    const w = world()
    let nested = 0
    const set = w.secrets.set.bind(w.secrets)
    w.secrets.set = async (service, account, token) => {
      await set(service, account, token)
      if (token === FAKE_PROJECT_TOKEN && nested < 3) {
        nested++
        // the account connect runs whole (set, file, read-back) between the project connect's token and its file
        const a = await cli(w, ['relay', 'connect'], accountArgs)
        expect(a.out).toContain('Connected')
      }
    }
    const p = await cli(w, ['relay', 'connect'], { secret: FAKE_PROJECT_TOKEN, answers: ['y'] })
    const on = pair(w)
    // whatever the project connect said, the file and the token it points at belong together
    expect(on.token, JSON.stringify({ code: p.code, kind: on.kind })).toBe(tokenOfKind(on.kind))
    expect(p.code, p.all).toBe(0)
    w.railway.onRedeploy = () => {
      w.relay.moveTo = '0.1.8'
    }
    const update = await cli(w, ['relay', 'update'])
    expect(update.code, update.err).toBe(0)
  })
})

describe('a ref per connect', () => {
  test('a second connect deletes the first one’s ref, and the fixed item mirrors the newest token', async () => {
    const w = world()
    await connectProject(w)
    const first = pair(w).ref
    expect(first).toBeDefined()
    // older bridges read the fixed item: after the first connect it holds that token
    expect(w.secrets.data.get(item(w, 'relay'))).toBe(FAKE_PROJECT_TOKEN)
    expect((await cli(w, ['relay', 'connect'], accountArgs)).code).toBe(0)
    const second = pair(w)
    expect(second.ref).not.toBe(first)
    expect(second.kind).toBe('account')
    expect(second.token).toBe(FAKE_ACCOUNT_TOKEN)
    expect(refItems(w)).toEqual([`relay:${second.ref}`])
    // the mirror holds the same token as the item the file names
    expect(w.secrets.data.get(item(w, 'relay'))).toBe(second.token)
  })
  test('an item left by a connect killed between its token and its file is removed by the next connect', async () => {
    const w = world()
    await connectProject(w)
    leave(w, REF_X, 'pending', 60 * 60_000)
    expect((await cli(w, ['relay', 'connect'], accountArgs)).code).toBe(0)
    expect(refItems(w)).toEqual([`relay:${pair(w).ref}`])
    expect(existsSync(join(w.home, 'relay-connect-refs', REF_X))).toBe(false)
  })
})

describe('disconnect with a ref', () => {
  test('removes the ref the file names, then the file', async () => {
    const w = world()
    await connectProject(w)
    w.secrets.data.set('x\u0000y', 'untouched')
    const r = await cli(w, ['relay', 'disconnect'])
    expect(r.code, r.all).toBe(0)
    expect(r.out).toContain('the token is forgotten')
    expect(existsSync(file(w.home))).toBe(false)
    expect([...w.secrets.data.keys()]).toEqual(['x\u0000y'])
  })
  test('a refused delete is reported honestly, names the item, and the next disconnect finishes it', async () => {
    const w = world()
    await connectProject(w)
    const ref = pair(w).ref
    const before = [...w.secrets.data.entries()]
    const del = w.secrets.delete.bind(w.secrets)
    w.secrets.delete = async () => {
      throw new Error('key store unavailable')
    }
    const r = await cli(w, ['relay', 'disconnect'])
    expect(r.code).toBe(1)
    expect(r.out).toContain('could NOT be removed')
    expect(r.out).not.toContain('the token is forgotten')
    expect(r.err).toContain(`relay:${ref}`)
    expect([...w.secrets.data.entries()]).toEqual(before)
    expect(r.all).not.toContain(FAKE_PROJECT_TOKEN)
    // the file is gone, but the item is marked: disconnect again (the key store works now) removes it
    w.secrets.delete = del
    expect((await cli(w, ['relay', 'disconnect'])).code).toBe(0)
    expect(accounts(w)).toEqual([])
  })
  test('a damaged file that still names its item: disconnect removes that item', async () => {
    const w = world()
    await connectProject(w)
    const ref = pair(w).ref
    writeFileSync(file(w.home), JSON.stringify({ v: 1, credential_ref: ref }))
    expect(readConnection(w.home)).toBeUndefined()
    const r = await cli(w, ['relay', 'disconnect'])
    expect(r.code, r.all).toBe(0)
    expect(accounts(w)).toEqual([])
    expect(existsSync(file(w.home))).toBe(false)
  })
})

describe('a request uses the token the file names when it is sent', () => {
  test('relay update: a connect that lands between the health read and the redeploy', async () => {
    const w = world({ relayRelease: '0.1.6' })
    await connectProject(w)
    w.railway.onRedeploy = () => {
      w.relay.moveTo = '0.1.8'
    }
    let swapped = false
    w.relay.onHealth = () => {
      if (swapped) return
      swapped = true
      swapConnection(w)
    }
    const r = await cli(w, ['relay', 'update'])
    expect(swapped).toBe(true)
    expect(r.code, r.err).toBe(0)
    expect(usedAccountToken(w)).toBe(true)
  })
})
