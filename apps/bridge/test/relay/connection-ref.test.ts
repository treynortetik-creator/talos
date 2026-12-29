import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeOwnFile } from '../../src/relay/files.ts'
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
const REF_SWAP = 'swapRef0123456789abcdef'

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
      expect(a.code).toBe(0)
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

test('a failed token deletion is retried on the next disconnect', async () => {
  const w = world()
  await connectProject(w)
  const before = [...w.secrets.data.entries()]
  const del = w.secrets.delete.bind(w.secrets)
  w.secrets.delete = async () => {
    throw new Error('key store unavailable')
  }
  const r = await cli(w, ['relay', 'disconnect'])
  expect(r.code).toBe(1)
  expect([...w.secrets.data.entries()]).toEqual(before)
  expect(r.all).not.toContain(FAKE_PROJECT_TOKEN)
  // the file is gone, but the item is marked: disconnect again (the key store works now) removes it
  w.secrets.delete = del
  expect((await cli(w, ['relay', 'disconnect'])).code).toBe(0)
  expect(accounts(w)).toEqual([])
})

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
