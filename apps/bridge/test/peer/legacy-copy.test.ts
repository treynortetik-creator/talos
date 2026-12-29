// A Talos home that is not the account's default keeps its linked agents across the per-home key store update: it COPIES the legacy
// (un-namespaced) peer secret into its own name when its config has a peer of that name. It never deletes or changes the legacy item
// (only the default home moves it), marks the copy, and a send the other side rejects after a copy reads as "needs re-linking".
// Fixed fake secrets only.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SecretStore } from '@talos-app/protocol'
import { loadExampleConfig } from '@talos-app/testkit'
import { ConfigFile } from '../../src/config-file.ts'
import { PEER_SECRET_SERVICE, peerSecretAccount } from '../../src/peer/records.ts'
import { PEER_COPIED_FILE, peerScopedStore, peerSecretWasCopied } from '../../src/peer/secret-store.ts'
import { homeScopedService } from '../../src/secrets/home-scope.ts'

const SVC = PEER_SECRET_SERVICE
const ACC = peerSecretAccount('atlas')
const S1 = 'whsec_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE'

function keychain() {
  const data = new Map<string, string>()
  const k = (s: string, a: string) => `${s}\u0000${a}`
  const st = {
    backend: 'macos_keychain',
    strength: 'os_keyring',
    data,
    async get(s: string, a: string) {
      return data.get(k(s, a))
    },
    async set(s: string, a: string, v: string) {
      data.set(k(s, a), v)
    },
    async delete(s: string, a: string) {
      data.delete(k(s, a))
    },
  }
  return st as typeof st & SecretStore
}
type KC = ReturnType<typeof keychain>
const legacy = (kc: KC) => kc.data.get(`${SVC}\u0000${ACC}`)
const own = (kc: KC, home: string) => kc.data.get(`${homeScopedService(SVC, home)}\u0000${ACC}`)

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'copy-')))
  made.push(root)
  const mk = (n: string) => {
    mkdirSync(join(root, n), { recursive: true })
    return join(root, n)
  }
  return { root, account: root, def: mk('.config/talos/app'), custom: mk('home-b') }
}
const setPeers = (home: string, names: string[]) => {
  const path = join(home, 'config.json')
  if (!existsSync(path)) writeFileSync(path, JSON.stringify(loadExampleConfig('default')), { mode: 0o600 })
  new ConfigFile(path).update((c) => ({
    ...c,
    peers: names.map((name) => ({
      name,
      url: 'https://atlas-inbox.example.com/hook/peer/cn_fakefakefakefakefake0',
      daily_cap: 50,
    })),
  }))
}
const store = (kc: SecretStore, home: string, account: string, log?: (l: string) => void) =>
  peerScopedStore(kc, home, { account, ...(log ? { log } : {}) })

describe('a non-default home copies a legacy peer secret it has a peer entry for', () => {
  test('B copies it, the legacy item stays, A (default) still moves it as today', async () => {
    const t = setup()
    const kc = keychain()
    kc.data.set(`${SVC}\u0000${ACC}`, S1)
    setPeers(t.custom, ['atlas'])
    const logs: string[] = []
    expect(await store(kc, t.custom, t.account, (l) => logs.push(l)).get(SVC, ACC)).toBe(S1)
    expect(own(kc, t.custom)).toBe(S1)
    expect(legacy(kc)).toBe(S1) // never deleted
    expect(peerSecretWasCopied(t.custom, 'atlas')).toBe(true)
    expect(logs[0]).not.toContain(S1)
    expect(readFileSync(join(t.custom, PEER_COPIED_FILE), 'utf8')).not.toContain(S1)
    expect((statSync(join(t.custom, PEER_COPIED_FILE)).mode & 0o777).toString(8)).toBe('600')
    // the default home: its own move, as before (it deletes the legacy item)
    expect(await store(kc, t.def, t.account).get(SVC, ACC)).toBe(S1)
    expect(own(kc, t.def)).toBe(S1)
    expect(legacy(kc)).toBeUndefined()
    expect(own(kc, t.custom)).toBe(S1) // B keeps its copy
  })

  test('B without a peer entry of that name gets nothing, and the legacy item stays', async () => {
    const t = setup()
    const kc = keychain()
    kc.data.set(`${SVC}\u0000${ACC}`, S1)
    setPeers(t.custom, ['work'])
    const s = store(kc, t.custom, t.account)
    expect(await s.get(SVC, ACC)).toBeUndefined()
    expect(own(kc, t.custom)).toBeUndefined()
    expect(legacy(kc)).toBe(S1)
    await s.delete(SVC, ACC) // a delete of B's own item never touches the legacy one either
    expect(legacy(kc)).toBe(S1)
    expect(existsSync(join(t.custom, PEER_COPIED_FILE))).toBe(false)
  })

  test('a symlinked path names the same item as its real path; a swapped link cannot redirect B to the default home', async () => {
    const t = setup()
    const kc = keychain()
    kc.data.set(`${SVC}\u0000${ACC}`, S1)
    setPeers(t.custom, ['atlas'])
    const link = join(t.root, 'link-b')
    symlinkSync(t.custom, link)
    expect(await store(kc, link, t.account).get(SVC, ACC)).toBe(S1)
    expect(own(kc, t.custom)).toBe(S1)
    expect(kc.data.size).toBe(2)
    // a link that points at the default home: B-by-link is the default home, which moves as today (never a copy under another name)
    const swap = join(t.root, 'swap')
    symlinkSync(t.custom, swap)
    const kc2 = keychain()
    kc2.data.set(`${SVC}\u0000${ACC}`, S1)
    let first = true
    const swapping: SecretStore = {
      ...kc2,
      get: async (s, ac) => {
        if (first) {
          first = false
          unlinkSync(swap)
          symlinkSync(t.def, swap) // the link now points at the default home, mid call
        }
        return kc2.get(s, ac)
      },
    }
    await store(swapping as SecretStore, swap, t.account).get(SVC, ACC)
    // the item was named from the real path resolved at the start of the call (home-b), and nothing was written under the default's name
    expect(kc2.data.get(`${homeScopedService(SVC, t.def)}\u0000${ACC}`)).toBeUndefined()
    expect(legacy(kc2)).toBe(S1)
  })
})

test('deleting a peer in one home leaves the other home’s secret alone', async () => {
  const t = setup()
  const kc = keychain()
  const first = store(kc, t.def, t.account)
  const second = store(kc, t.custom, t.account)
  await first.set(SVC, ACC, S1)
  await second.set(SVC, ACC, 'second')
  expect(await first.get(SVC, ACC)).toBe(S1)
  expect(await second.get(SVC, ACC)).toBe('second')
  await first.delete(SVC, ACC)
  expect(await second.get(SVC, ACC)).toBe('second')
})
