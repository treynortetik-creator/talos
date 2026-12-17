// The connection file names its own stored token (relay-connect.json `credential_ref`; the token is the key store item `relay:<ref>`),
// so overlapping connects can never leave one connect's token next to the other's kind (#1023).
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeClock } from '@talos-app/testkit'
import { loadEnv } from '../../src/config.ts'
import type { BridgeContext } from '../../src/context.ts'
import { noteRelay } from '../../src/relay/auto.ts'
import { readConnection, writeOwnFile } from '../../src/relay/files.ts'
import { homeScopeSuffix } from '../../src/secrets/home-scope.ts'
import {
  cli,
  connectProject,
  ENV_ID,
  FAKE_ACCOUNT_TOKEN,
  FAKE_PROJECT_TOKEN,
  PROJECT_ID,
  RELAY_SERVICE_ID,
  toFake,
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

/** An old-format connection: no ref in the file, the token in the fixed account. */
function seedOld(w: World, token = FAKE_PROJECT_TOKEN): void {
  writeOwnFile(file(w.home), {
    v: 1,
    via: 'token',
    kind: 'project',
    project_id: PROJECT_ID,
    environment_id: ENV_ID,
    service_id: RELAY_SERVICE_ID,
    relay_host: '127.0.0.1', // the address check needs one; this test is about the token ref
    auto_update: true,
    connected_at: 1,
  })
  w.secrets.data.set(item(w, 'relay'), token)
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

describe('an old connection (no ref in the file)', () => {
  test('update, doctor and disconnect work on it unchanged, with no reconnect', async () => {
    const w = world({ relayRelease: '0.1.6' })
    seedOld(w)
    const before = readFileSync(file(w.home), 'utf8')
    const doctor = await cli(w, ['doctor', '--json', '--agent-dir', join(w.home, 'none')])
    const row = (
      JSON.parse(doctor.out) as { checks: Array<{ name: string; level: string; detail: string }> }
    ).checks.find((r) => r.name === 'relay connect')
    expect(row).toMatchObject({ level: 'ok', detail: 'connected (project token), auto-update on' })
    w.railway.onRedeploy = () => {
      w.relay.moveTo = '0.1.8'
    }
    const update = await cli(w, ['relay', 'update'])
    expect(update.code, update.err).toBe(0)
    expect(w.railway.redeploys()).toHaveLength(1)
    // a plain read or update never rewrites the file
    expect(readFileSync(file(w.home), 'utf8')).toBe(before)
    const off = await cli(w, ['relay', 'disconnect'])
    expect(off.code, off.all).toBe(0)
    expect(off.out).toContain('the token is forgotten')
    expect(existsSync(file(w.home))).toBe(false)
    expect(w.secrets.data.size).toBe(0)
  })
  test('the next connect writes a ref, and the fixed item then holds the new token for older bridges', async () => {
    const w = world()
    seedOld(w, 'rw_FAKE_old_0123456789abcdef')
    expect((await cli(w, ['relay', 'connect'], { secret: FAKE_PROJECT_TOKEN, answers: ['y'] })).code).toBe(0)
    const on = pair(w)
    expect(on.ref).toBeDefined()
    expect(on.token).toBe(FAKE_PROJECT_TOKEN)
    expect(accounts(w).sort()).toEqual(['relay', `relay:${on.ref}`])
    expect(w.secrets.data.get(item(w, 'relay'))).toBe(FAKE_PROJECT_TOKEN)
  })
  test('a ref in the file that is not of the shape connect writes makes the file unreadable, never a guess at another item', () => {
    const w = world()
    seedOld(w)
    const f = JSON.parse(readFileSync(file(w.home), 'utf8'))
    writeFileSync(file(w.home), JSON.stringify({ ...f, credential_ref: '../x' }))
    expect(readConnection(w.home)).toBeUndefined()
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
  test('two overlapping connects leave exactly one ref item, the one the file names', async () => {
    const w = world()
    const saved = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const set = w.secrets.set.bind(w.secrets)
    w.secrets.set = async (service, account, token) => {
      await set(service, account, token)
      if (token === FAKE_PROJECT_TOKEN && account.startsWith('relay:')) {
        saved.resolve()
        await resume.promise
      }
    }
    const project = cli(w, ['relay', 'connect'], { secret: FAKE_PROJECT_TOKEN, answers: ['y'] })
    await saved.promise
    const account = await cli(w, ['relay', 'connect'], accountArgs)
    resume.resolve()
    expect([account.code, (await project).code]).toEqual([0, 0])
    const on = pair(w)
    expect(refItems(w)).toEqual([`relay:${on.ref}`])
    expect(on.token).toBe(tokenOfKind(on.kind))
    expect(w.secrets.data.get(item(w, 'relay'))).toBe(on.token)
  })
  test('a connect that really loses an overlap deletes its own item, never the ref the current file names', async () => {
    const w = world()
    await connectProject(w)
    // The account connect is held after its file is written (at its read-back of its own item). A second project connect runs
    // whole in that time and replaces the file: the account connect has lost. When it goes on it must remove only its own item.
    const gate = Promise.withResolvers<void>()
    const reached = Promise.withResolvers<void>()
    let held = false
    const get = w.secrets.get.bind(w.secrets)
    w.secrets.get = async (service, account) => {
      const v = await get(service, account)
      if (v === FAKE_ACCOUNT_TOKEN && !held) {
        held = true
        reached.resolve()
        await gate.promise
      }
      return v
    }
    const a = cli(w, ['relay', 'connect'], accountArgs)
    await reached.promise
    const p = await cli(w, ['relay', 'connect'], { secret: FAKE_PROJECT_TOKEN, answers: ['y'] })
    expect(p.code, p.all).toBe(0)
    const winner = pair(w).ref
    gate.resolve()
    expect((await a).code).toBe(0)
    const end = pair(w)
    expect(end.ref).toBe(winner)
    expect(end.kind).toBe('project')
    expect(end.token).toBe(FAKE_PROJECT_TOKEN)
    expect(refItems(w)).toEqual([`relay:${winner}`])
    expect(w.secrets.data.get(item(w, 'relay'))).toBe(FAKE_PROJECT_TOKEN)
  })
  test('a mirror write that lands after another connect named a new ref is redone from that ref (#1560)', async () => {
    const w = world()
    // This connect has read its ref and its token; before its set of the fixed item lands, another connect finishes whole
    // (new ref in the file, its token in its item) and the stale set then lands last.
    let injected = false
    const set = w.secrets.set.bind(w.secrets)
    w.secrets.set = async (service, account, value) => {
      if (account === 'relay' && !injected) {
        injected = true
        swapConnection(w)
      }
      await set(service, account, value)
    }
    const r = await cli(w, ['relay', 'connect'], { secret: FAKE_PROJECT_TOKEN, answers: ['y'] })
    expect(r.code, r.all).toBe(0)
    expect(injected).toBe(true)
    expect(pair(w).ref).toBe(REF_SWAP)
    expect(w.secrets.data.get(item(w, 'relay'))).toBe(FAKE_ACCOUNT_TOKEN)
  })
  test('three overlapping connects: the mirror ends on the token of the ref the file names last (#1560)', async () => {
    const w = world()
    const REF_C = 'thirdRef0123456789abcdef'
    let sets = 0
    const set = w.secrets.set.bind(w.secrets)
    w.secrets.set = async (service, account, value) => {
      if (account === 'relay') {
        sets++
        if (sets === 1) swapConnection(w)
        if (sets === 2) {
          // a third connect (a project token) finishes while the redo is writing
          const f = JSON.parse(readFileSync(file(w.home), 'utf8')) as Record<string, unknown>
          w.secrets.data.set(item(w, `relay:${REF_C}`), FAKE_PROJECT_TOKEN)
          writeOwnFile(file(w.home), { ...f, kind: 'project', credential_ref: REF_C })
        }
      }
      await set(service, account, value)
    }
    const r = await cli(w, ['relay', 'connect'], { secret: FAKE_PROJECT_TOKEN, answers: ['y'] })
    expect(r.code, r.all).toBe(0)
    expect(pair(w).ref).toBe(REF_C)
    expect(w.secrets.data.get(item(w, 'relay'))).toBe(FAKE_PROJECT_TOKEN)
  })
  test('a disconnect that finishes between the mirror read and its write leaves no fixed item behind (#1560)', async () => {
    const w = world()
    let injected = false
    const set = w.secrets.set.bind(w.secrets)
    w.secrets.set = async (service, account, value) => {
      if (account === 'relay' && !injected) {
        injected = true
        expect((await cli(w, ['relay', 'disconnect'])).code).toBe(0)
      }
      await set(service, account, value)
    }
    const r = await cli(w, ['relay', 'connect'], { secret: FAKE_PROJECT_TOKEN, answers: ['y'] })
    expect(injected).toBe(true)
    expect(existsSync(file(w.home))).toBe(false)
    expect(w.secrets.data.has(item(w, 'relay'))).toBe(false)
    expect(r.all).toContain('disconnected while this ran')
    // #1587: no connection is left, so it does not say "Connected" and does not exit 0
    expect(r.all).not.toContain('Connected:')
    expect(r.all).toContain('not connected')
    expect(r.code).not.toBe(0)
  })
  test('a disconnect that races the last mirror pass still removes the fixed item (#1587)', async () => {
    const w = world()
    let sets = 0
    const set = w.secrets.set.bind(w.secrets)
    w.secrets.set = async (service, account, value) => {
      if (account === 'relay') {
        sets++
        if (sets < 5) {
          // another connect lands each time: the file names a new ref
          const ref = `racing${sets}Ref0123456789abcdef`
          const f = JSON.parse(readFileSync(file(w.home), 'utf8')) as Record<string, unknown>
          w.secrets.data.set(item(w, `relay:${ref}`), FAKE_ACCOUNT_TOKEN)
          writeOwnFile(file(w.home), { ...f, kind: 'account', credential_ref: ref })
        } else if (sets === 5) unlinkSync(file(w.home)) // and the disconnect finishes on the last pass
      }
      await set(service, account, value)
    }
    const r = await cli(w, ['relay', 'connect'], { secret: FAKE_PROJECT_TOKEN, answers: ['y'] })
    expect(sets).toBe(5)
    expect(existsSync(file(w.home))).toBe(false)
    expect(w.secrets.data.has(item(w, 'relay'))).toBe(false)
    expect(r.all).not.toContain('Connected:')
    expect(r.code).not.toBe(0)
  })
  test('a redo whose new ref has no item yet settles on the next ref the file names (#1560)', async () => {
    const w = world()
    const REF_C = 'thirdRef0123456789abcdef'
    let sets = 0
    const set = w.secrets.set.bind(w.secrets)
    w.secrets.set = async (service, account, value) => {
      if (account === 'relay') {
        sets++
        if (sets === 1) {
          // the file names a ref whose item is gone (cleaned by another connect) ...
          const f = JSON.parse(readFileSync(file(w.home), 'utf8')) as Record<string, unknown>
          writeOwnFile(file(w.home), { ...f, credential_ref: REF_X })
        }
      }
      await set(service, account, value)
    }
    const get = w.secrets.get.bind(w.secrets)
    w.secrets.get = async (service, account) => {
      // ... and by the time the redo reads it, a later connect has named another ref
      if (account === `relay:${REF_X}`) {
        const f = JSON.parse(readFileSync(file(w.home), 'utf8')) as Record<string, unknown>
        w.secrets.data.set(item(w, `relay:${REF_C}`), FAKE_ACCOUNT_TOKEN)
        writeOwnFile(file(w.home), { ...f, kind: 'account', credential_ref: REF_C })
      }
      return get(service, account)
    }
    const r = await cli(w, ['relay', 'connect'], { secret: FAKE_PROJECT_TOKEN, answers: ['y'] })
    expect(r.code, r.all).toBe(0)
    expect(w.secrets.data.get(item(w, 'relay'))).toBe(FAKE_ACCOUNT_TOKEN)
  })
  test('a mirror write landing between disconnect’s item delete and its file removal leaves no fixed item (#1560)', async () => {
    const w = world()
    await connectProject(w)
    let injected = false
    const del = w.secrets.delete.bind(w.secrets)
    w.secrets.delete = async (service, account) => {
      await del(service, account)
      if (account === 'relay' && !injected) {
        injected = true
        // a connect's mirror set lands now: the file is still there
        w.secrets.data.set(item(w, 'relay'), FAKE_ACCOUNT_TOKEN)
      }
    }
    const r = await cli(w, ['relay', 'disconnect'])
    expect(r.code, r.all).toBe(0)
    expect(injected).toBe(true)
    expect(existsSync(file(w.home))).toBe(false)
    expect(w.secrets.data.has(item(w, 'relay'))).toBe(false)
  })
  test('a fixed item that cannot be removed after a disconnect won the race is named, with a non-zero exit (#1560)', async () => {
    const w = world()
    let off = false
    const set = w.secrets.set.bind(w.secrets)
    w.secrets.set = async (service, account, value) => {
      if (account === 'relay' && !off) {
        off = true
        expect((await cli(w, ['relay', 'disconnect'])).code).toBe(0)
        const del = w.secrets.delete.bind(w.secrets)
        w.secrets.delete = async (s2, a2) => {
          if (a2 === 'relay') throw new Error('keychain locked')
          await del(s2, a2)
        }
      }
      await set(service, account, value)
    }
    const r = await cli(w, ['relay', 'connect'], { secret: FAKE_PROJECT_TOKEN, answers: ['y'] })
    expect(r.code, r.all).toBe(1)
    expect(r.all).toContain('Remove the item "relay"')
    expect(r.all).not.toContain('not affected')
    expect(r.all).not.toContain(FAKE_PROJECT_TOKEN)
  })
  test('the file settling on a ref whose item is gone removes the fixed item, with a note (#1560)', async () => {
    const w = world()
    let injected = false
    const set = w.secrets.set.bind(w.secrets)
    w.secrets.set = async (service, account, value) => {
      await set(service, account, value)
      if (account === 'relay' && !injected) {
        injected = true
        const f = JSON.parse(readFileSync(file(w.home), 'utf8')) as Record<string, unknown>
        writeOwnFile(file(w.home), { ...f, credential_ref: REF_X })
      }
    }
    const r = await cli(w, ['relay', 'connect'], { secret: FAKE_PROJECT_TOKEN, answers: ['y'] })
    expect(r.code, r.all).toBe(0)
    expect(r.all).toContain('not stored')
    expect(w.secrets.data.has(item(w, 'relay'))).toBe(false)
  })
  test('the cleanup re-reads the file before each delete: an item the file names by then is kept', async () => {
    const w = world()
    await connectProject(w)
    const first = pair(w).ref
    leave(w, REF_X, 'done', 1000)
    // while the cleanup deletes the first ref, another connect's file naming REF_X lands
    let injected = false
    const del = w.secrets.delete.bind(w.secrets)
    w.secrets.delete = async (service, account) => {
      await del(service, account)
      if (!injected && account === `relay:${first}`) {
        injected = true
        const f = JSON.parse(readFileSync(file(w.home), 'utf8'))
        writeOwnFile(file(w.home), { ...f, credential_ref: REF_X })
      }
    }
    expect((await cli(w, ['relay', 'connect'], accountArgs)).code).toBe(0)
    expect(injected).toBe(true)
    expect(accounts(w)).toContain(`relay:${REF_X}`)
  })
  test('an item left by a connect killed between its token and its file is removed by the next connect', async () => {
    const w = world()
    await connectProject(w)
    leave(w, REF_X, 'pending', 60 * 60_000)
    expect((await cli(w, ['relay', 'connect'], accountArgs)).code).toBe(0)
    expect(refItems(w)).toEqual([`relay:${pair(w).ref}`])
    expect(existsSync(join(w.home, 'relay-connect-refs', REF_X))).toBe(false)
  })
  test('a connect still running (a fresh pending mark) is left alone by another connect’s cleanup', async () => {
    const w = world()
    await connectProject(w)
    leave(w, REF_X, 'pending', 1000)
    expect((await cli(w, ['relay', 'connect'], accountArgs)).code).toBe(0)
    expect(accounts(w)).toContain(`relay:${REF_X}`)
  })
  test('a delete the key store refuses keeps the mark, and the next connect removes the item', async () => {
    const w = world()
    await connectProject(w)
    leave(w, REF_X, 'done', 1000)
    const del = w.secrets.delete.bind(w.secrets)
    w.secrets.delete = async (service, account) => {
      if (account === `relay:${REF_X}`) throw new Error('key store unavailable')
      await del(service, account)
    }
    const r = await cli(w, ['relay', 'connect'], accountArgs)
    expect(r.code).toBe(0)
    expect(r.out).toContain('could not be removed')
    expect(accounts(w)).toContain(`relay:${REF_X}`)
    w.secrets.delete = del
    expect((await cli(w, ['relay', 'connect'], { secret: FAKE_PROJECT_TOKEN, answers: ['y'] })).code).toBe(0)
    expect(refItems(w)).toEqual([`relay:${pair(w).ref}`])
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
  test('after a reconnect and a disconnect, neither the ref item nor the fixed item is left', async () => {
    const w = world()
    await connectProject(w)
    expect((await cli(w, ['relay', 'connect'], accountArgs)).code).toBe(0)
    const r = await cli(w, ['relay', 'disconnect'])
    expect(r.code, r.all).toBe(0)
    expect(r.out).toContain('the token is forgotten')
    expect(accounts(w)).toEqual([])
  })
  test('disconnect removes every marked item too, even one a connect left unfinished', async () => {
    const w = world()
    await connectProject(w)
    leave(w, REF_X, 'pending', 1000)
    expect((await cli(w, ['relay', 'disconnect'])).code).toBe(0)
    expect(accounts(w)).toEqual([])
    expect(existsSync(join(w.home, 'relay-connect-refs', REF_X))).toBe(false)
  })
  test('a refused delete of only the fixed item is not called "forgotten"', async () => {
    const w = world()
    await connectProject(w)
    const del = w.secrets.delete.bind(w.secrets)
    w.secrets.delete = async (service, account) => {
      if (account === 'relay') throw new Error('key store unavailable')
      await del(service, account)
    }
    const r = await cli(w, ['relay', 'disconnect'])
    expect(r.code).toBe(1)
    expect(r.out).toContain('could NOT be removed')
    expect(r.out).not.toContain('the token is forgotten')
    expect(r.err).toContain('"relay"')
    expect(accounts(w)).toEqual(['relay'])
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

describe('relay auto and the connection file', () => {
  test('a connect that lands between auto’s first read and its write is not undone', async () => {
    const w = world()
    await connectProject(w)
    let swapped = false
    const r = await cli(w, ['relay', 'auto', 'off'], {
      afterRead: () => {
        swapped = true
        swapConnection(w)
      },
    })
    expect(r.code, r.all).toBe(0)
    expect(swapped).toBe(true)
    const f = JSON.parse(readFileSync(file(w.home), 'utf8'))
    expect(f.credential_ref).toBe(REF_SWAP)
    expect(f.kind).toBe('account')
    expect(f.auto_update).toBe(false)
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
  test('auto-update: the same', async () => {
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
    const ctx = {
      mode: 'live',
      env: loadEnv(w.env),
      clock: fakeClock('2026-11-20T10:00:00.000Z'),
      store: { kvGet: () => undefined, kvSet: () => {} },
      log: { warn: () => {}, info: () => {}, error: () => {} },
    } as unknown as BridgeContext
    const rows: string[] = []
    await noteRelay(ctx, async (t) => void rows.push(t), {
      secrets: w.secrets,
      railway: { fetch: toFake(w.railway.url) },
    })
    expect(swapped).toBe(true)
    expect(w.railway.redeploys()).toHaveLength(1)
    expect(usedAccountToken(w)).toBe(true)
  })
})

describe('the read-back after connect', () => {
  test('a key store that cannot be read afterwards says the token and the file were written but could not be checked', async () => {
    const w = world()
    let wrote = false
    const set = w.secrets.set.bind(w.secrets)
    w.secrets.set = async (s, a, t) => {
      await set(s, a, t)
      wrote = true
    }
    w.secrets.get = async () => {
      if (wrote) throw new Error('key store locked')
      return undefined
    }
    const r = await cli(w, ['relay', 'connect'], { secret: FAKE_PROJECT_TOKEN, answers: ['y'] })
    expect(r.code).toBe(1)
    expect(r.err).toContain('were written, but could not be checked')
    expect(r.err).toContain('key store locked')
    expect(r.all).not.toContain(FAKE_PROJECT_TOKEN)
    expect(existsSync(file(w.home))).toBe(true)
  })
})
