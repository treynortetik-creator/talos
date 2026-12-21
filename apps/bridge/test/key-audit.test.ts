// gate-reads: apps/bridge/src/*
// R0754 step 1 audit: which source files may load bridge.key (or its .next or .prev) into memory, read its path, or import its
// private half. Only the live bridge, and the few places named here, each with its reason. A new reader is a decision: it fails
// this test until it is listed on purpose. The checks look at names, not only calls: an aliased import, a namespace import, a
// direct read of the file and a multi-line `Bridge.create({ ... })` are all caught (review F3, mutations M7 and M7b).

import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { Bridge } from '../src/bridge.ts'
import { runCli } from '../src/cli.ts'
import { loadEnv, paths } from '../src/config.ts'
import { tempHome } from './helpers.ts'

const SRC = join(import.meta.dir, '..', 'src')

function sources(dir = SRC): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    if (statSync(p).isDirectory()) return sources(p)
    return p.endsWith('.ts') ? [p] : []
  })
}
const rel = (p: string) => relative(SRC, p).split(sep).join('/')
const text = (p: string) => readFileSync(p, 'utf8')
const filesMatching = (re: RegExp) =>
  sources()
    .filter((p) => re.test(text(p)))
    .map(rel)
    .sort()

/** The class member (method) or top-level function a character sits in, by the nearest declaration above it. */
function enclosing(src: string, index: number): string {
  const before = src.slice(0, index)
  const m = [
    ...before.matchAll(
      /^(?:export )?(?:async )?function (\w+)|^ {2}(?:static |private |async |public |get )*(\w+)\([^)]*\)[^{;]*\{$/gm,
    ),
  ].pop()
  return m?.[1] ?? m?.[2] ?? '(top level)'
}

/** Each `Bridge.create(` call's text up to its closing paren, across lines. */
function createCalls(src: string): string[] {
  const out: string[] = []
  for (const m of src.matchAll(/Bridge\.create\(/g)) {
    let depth = 1
    let i = (m.index ?? 0) + m[0].length
    const start = i
    while (i < src.length && depth > 0) {
      if (src[i] === '(') depth++
      else if (src[i] === ')') depth--
      i++
    }
    out.push(src.slice(start, i - 1))
  }
  return out
}

describe('who may load the private key', () => {
  // The names that touch the key's bytes. Any mention counts, so an alias, a namespace import or a rename is caught.
  const KEY_NAMES =
    /\b(loadBridgeKey|loadKeyFile|importBridgePrivateKey|ensureBridgeKey|prepareRotation|commitRotation)\b/

  test('the functions that load or rewrite the key are named only where this list says, and why', () => {
    const allowed: Record<string, string> = {
      'keys.ts': 'defines them',
      'bridge.ts':
        'the live bridge loads its own key (create, loadKeyCandidates, checkKeyFile); a thread session does not (keyless)',
      'cli-main.ts':
        'enroll (before any agent exists) and rotate (the owner in a terminal), and init making the first key',
      'join-cli.ts':
        'join (app-only, refused in agent sessions) makes the first key if none and signs the one-time join with it',
      'join-replace.ts':
        'join --replace on the same server only: loads the key in use and signs the replace proof for the new key (host, code, new public key); the private half never leaves the function',
      'join-saved-key.ts':
        'join only: loads the kept (replaced) key and signs a throwaway probe to prove it still matches the enrolled public key; the private half never leaves the function',
      'system-post.ts':
        'the supervisor speaks when the bridge is down: kept until step 2 moves the key (decided by Pantheon)',
    }
    expect(filesMatching(KEY_NAMES)).toEqual(Object.keys(allowed).sort())
  })

  test('the key file path is read only by these files, and nothing else names its private half', () => {
    const PATHS = /\.(bridgeKey|bridgeKeyNext|bridgeKeyPrev)\b/
    expect(filesMatching(PATHS)).toEqual([
      'bridge-identity.ts',
      'bridge.ts',
      'cli-main.ts',
      'doctor-checks.ts',
      'join-cli.ts',
      'keys.ts',
      'media.ts',
    ]) // bridge-identity.ts reads only the public key id (readKeyPublic), to tell a changed key; media.ts only stats the key files, to refuse an upload of a hard link to one; join-cli.ts loads the key to sign the join
    // the private half's field name: only keys.ts handles it (doctor, status and the hint read `public` and `key_id`)
    expect(filesMatching(/\bpkcs8\b/i)).toEqual(['keys.ts'])
    // and no file but these imports keys.ts at all, whatever it takes from it
    expect(filesMatching(/keys\.ts'/)).toEqual([
      'attest.ts',
      'bridge-identity.ts', // readKeyPublic only: the key id, to tell a changed key (#1415)
      'bridge.ts',
      'cli-main.ts',
      'cli-ops.ts',
      'doctor-checks.ts',
      'handshake.ts',
      'hub/server.ts',
      'join-cli.ts',
      'join-lock.ts', // ensureKeyDirAt only: the takeover gate file lives in join-keys/, and the folder is checked before it is used
      'join-replace.ts', // loadKeyFile only: join --replace signs the replace proof with the key in use (#1420)
      'join-saved-key.ts', // loadKeyFile only: join checks a kept key pair still signs for its public key before restoring it
      'relay-client.ts',
      'relay-http.ts',
      'system-post.ts',
    ])
  })

  test('in bridge.ts the key is loaded only by the live bridge paths, never on its own', () => {
    const src = text(join(SRC, 'bridge.ts'))
    const where = [...src.matchAll(/\b(loadBridgeKey|loadKeyFile)\(/g)].map((m) => enclosing(src, m.index ?? 0))
    expect(where.sort()).toEqual(['checkKeyFile', 'create', 'loadKeyCandidates'])
    // `create` skips the load for a key-less process
    expect(src).toMatch(/if \(!opts\.keyless\)\s*\n?\s*try \{\s*\n?\s*key = await loadBridgeKey\(p\)/)
  })

  test('in cli-main.ts the key is loaded only by enroll, rotate and init', () => {
    const src = text(join(SRC, 'cli-main.ts'))
    const fns = new Set<string>()
    for (const m of src.matchAll(/\b(loadBridgeKey|loadKeyFile|ensureBridgeKey|prepareRotation|commitRotation)\(/g))
      fns.add(enclosing(src, m.index ?? 0))
    expect([...fns].sort()).toEqual(['cmdInit', 'cmdRotate', 'httpWithKey'])
  })

  test('the join files load the key only with loadKeyFile, each in its one function, and import nothing else from keys.ts', () => {
    // the file-level lists above allow join-replace.ts and join-saved-key.ts whole; this pins where and how (R1-1, #1420 review)
    const where = (file: string) => {
      // a call, not the import line: the import is pinned on its own below
      const src = text(join(SRC, file))
      return [...src.matchAll(new RegExp(`${KEY_NAMES.source}\\(`, 'g'))].map(
        (m) => `${m[1]} in ${enclosing(src, m.index ?? 0)}`,
      )
    }
    const imports = (file: string) =>
      text(join(SRC, file))
        .match(/import \{([^}]*)\} from '\.\/keys\.ts'/)?.[1]
        .trim()
    expect(where('join-replace.ts')).toEqual(['loadKeyFile in joinRequestBody'])
    expect(imports('join-replace.ts')).toBe('type KeyMaterial, loadKeyFile')
    expect(where('join-saved-key.ts')).toEqual(['loadKeyFile in restorableKey'])
    expect(imports('join-saved-key.ts')).toBe('type KeyMaterial, loadKeyFile')
  })

  test('the supervisor files that still post a system row with the key are exactly these four, and the file says why', () => {
    const users = filesMatching(/from '(\.\.|\.)\/system-post\.ts'/)
    expect(users).toEqual([
      'supervisor/notices.ts',
      'supervisor/restart-wiring.ts',
      'supervisor/worker-config.ts',
      'supervisor/worker-port-wiring.ts',
    ])
    expect(text(join(SRC, 'system-post.ts'))).toContain('R0754')
  })

  test('every Bridge a command makes is key-less, whatever the layout, except schedules notify and the server', () => {
    const offenders: string[] = []
    for (const p of sources()) {
      for (const call of createCalls(text(p))) if (!/\bkeyless: true\b/.test(call)) offenders.push(rel(p))
    }
    // server.ts is the live bridge, and key-less when it is a thread session (`keyless: worker`, below); schedules/cli.ts is Chronos's notify
    expect(offenders.sort()).toEqual(['schedules/cli.ts', 'server.ts'])
  })

  test('a thread session loads no key: every Bridge server.ts makes is key-less when it is one (R0754 step 1b)', () => {
    const calls = createCalls(text(join(SRC, 'server.ts')))
    expect(calls.length).toBeGreaterThan(0)
    for (const c of calls) expect(c).toMatch(/\bkeyless: worker\b/)
  })
})

describe('mod.key', () => {
  test('is handed to the Talos mod link only by the live bridge', () => {
    expect(filesMatching(/\bmodKey\b/)).toEqual(['bridge.ts', 'config.ts', 'media.ts']) // media.ts only stats it, to refuse an upload of a hard link
    expect(text(join(SRC, 'bridge.ts'))).toMatch(/\.\.\.\(live \? \{ keys: fileKeyStore\(p\.modKey\) \} : \{\}\)/)
  })

  test('a key-less headless bridge never reads or rewrites mod.key', async () => {
    const home = join(tempHome(), 'app')
    const quiet = {
      out: () => {},
      err: () => {},
      prompt: async () => 'n',
      sleep: async () => {},
      now: () => Date.now(),
    }
    expect(await runCli(['init', '--relay-url', 'https://r.example.com'], quiet, { TALOS_APP_HOME: home })).toBe(0)
    writeFileSync(join(home, 'mod.key'), 'MODKEY-ORIGINAL\n', { mode: 0o600 })
    const before = statSync(join(home, 'mod.key')).mtimeMs
    const env = loadEnv({ TALOS_APP_HOME: home })
    const b = await Bridge.create({ env, headless: true, keyless: true })
    await b.stop()
    expect(readFileSync(paths(home).modKey, 'utf8')).toBe('MODKEY-ORIGINAL\n')
    expect(statSync(paths(home).modKey).mtimeMs).toBe(before)
  })
})

describe('what a key-less bridge holds (review F7)', () => {
  test('with a valid key on disk, a key-less headless bridge keeps no key in memory; a plain headless one does', async () => {
    const home = join(tempHome(), 'app')
    const quiet = {
      out: () => {},
      err: () => {},
      prompt: async () => 'n',
      sleep: async () => {},
      now: () => Date.now(),
    }
    expect(await runCli(['init', '--relay-url', 'https://r.example.com'], quiet, { TALOS_APP_HOME: home })).toBe(0)
    const env = loadEnv({ TALOS_APP_HOME: home })
    const keyless = await Bridge.create({ env, headless: true, keyless: true })
    const keyed = await Bridge.create({ env, headless: true })
    try {
      expect(Reflect.get(keyless, 'keyRef')).toBeUndefined()
      expect(Reflect.get(keyed, 'keyRef')).toBeDefined() // the same file, so the first line is about `keyless`, not the file
    } finally {
      await keyless.stop()
      await keyed.stop()
    }
  })
})
