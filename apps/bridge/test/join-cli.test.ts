// `talos-app join` and `talos-app relay invite`: the JSON the Mac screen reads. The relay is a fake that checks the real signature
// with the protocol's own verifier, so the bytes the CLI signs are the bytes the relay reads.
import { describe, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import {
  bridgeKeyFingerprintFromB64,
  importBridgePrivateKey,
  JOIN_CODE_RE,
  signJoinMarker,
  verifyJoin,
  verifyJoinReplace,
} from '@talos-app/protocol'
import { bridgeChildEnv, t, waitScale } from '@talos-app/testkit'
import { runCli } from '../src/cli.ts'
import { loadEnv, paths } from '../src/config.ts'
import { buildGuardConfig, denyRules, guardDecision } from '../src/guards/rules.ts'
import { candidatePath, joinServer, lockTestSeam, repairJoin, rotateGuard, takeJoinLock } from '../src/join-cli.ts'
import { withRestart } from '../src/join-restart.ts'
import { commitRotation, ensureBridgeKey, keyWriteTestSeam, prepareRotation, writeKeyFile } from '../src/keys.ts'
import { joinLockStartTime } from '../src/proc-identity.ts'
import { mintJoinCode } from '../src/relay/invite-cli.ts'
import { tempHome, waitFor } from './helpers.ts'

const CODE = 'AbCdEfGhIjKlMnOpQrSt_-'

type Seen = {
  url: string
  body: { v: number; host: string; code: string; pubkey: string; sig: string; replace_sig?: string }
  envFileAtCall: string
}

/** What  asks a relay by default in these tests: a good descriptor (never the network). */
const relayDescriptor = (async () =>
  new Response(
    JSON.stringify({
      protocol: 1,
      relay_version: '1.0.0',
      relay_id: 'r_abcdefghijklmnopqrst',
      kind: 'self',
      min_app: '0.0.0',
    }),
  )) as unknown as typeof fetch

async function run(
  argv: string[],
  opts: {
    fetch?: typeof fetch
    env?: Record<string, string>
    home?: string
    stdin?: string
    stream?: NodeJS.ReadableStream
    stdinMs?: number
    restartBridge?: () => 'asked' | 'failed'
  } = {},
) {
  const home = opts.home ?? tempHome()
  const out: string[] = []
  const err: string[] = []
  const code = await runCli(
    argv,
    {
      isTerminal: false, // the Mac app has no terminal
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      prompt: async () => '',
      sleep: async () => {},
      now: () => Date.now(),
    },
    { TALOS_APP_HOME: home, ...opts.env },
    {
      join: {
        ...(opts.fetch ? { fetch: opts.fetch } : {}),
        ...(opts.stdin !== undefined ? { readStdin: async () => opts.stdin as string } : {}),
        ...(opts.stream ? { stdin: opts.stream } : {}),
        ...(opts.stdinMs !== undefined ? { stdinTimeoutMs: opts.stdinMs } : {}),
        ...(opts.restartBridge ? { restartBridge: opts.restartBridge } : {}),
      },
      relay: { fetch: opts.fetch ?? relayDescriptor },
    },
  )
  return {
    code,
    out,
    err,
    home,
    json: out.length && out[out.length - 1]?.startsWith('{') ? JSON.parse(out[out.length - 1] as string) : undefined,
  }
}

/**
 * A relay that answers `reply` to a join and keeps what it was asked. The signed request that proves the key (GET /bridge/digest)
 * is answered `verifyStatus` (200: accepted) and kept in `digests`.
 */
function fakeRelay(home: () => string, reply: (b: Seen['body']) => unknown, status = 200, verifyStatus = 200) {
  const seen: Seen[] = []
  const digests: Array<{ url: string; authorization: string }> = []
  const f = (async (url: string, init: RequestInit) => {
    if (url.includes('/bridge/digest')) {
      digests.push({ url, authorization: String((init.headers as Record<string, string>).authorization) })
      return new Response('{}', { status: verifyStatus })
    }
    const body = JSON.parse(String(init.body))
    const envPath = join(home(), 'bridge.env')
    seen.push({ url, body, envFileAtCall: existsSync(envPath) ? readFileSync(envPath, 'utf8') : '' })
    return new Response(JSON.stringify(reply(body)), { status })
  }) as unknown as typeof fetch
  return { f, seen, digests }
}

describe('talos-app join', () => {
  test('--link: redeems first, saves the relay URL only after ok, answers {ok, host, fp}; the signature is the relay-host-and-code string', async () => {
    const home = tempHome()
    const relay = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'FORGED-BY-THE-SERVER' }), // never trusted: the CLI works the fingerprint out from its own key
    )
    const r = await run(['join', '--link', `“https://Relay.Example.com/join#c=${CODE}”.`, '--json'], {
      fetch: relay.f,
      home,
    })
    expect(r.code, r.err.join('\n')).toBe(0)
    const call = relay.seen[0] as Seen
    expect(call.url).toBe('https://relay.example.com/bridge/join')
    expect(call.envFileAtCall).toBe('') // the relay URL is not saved until the relay says ok
    expect(readFileSync(join(home, 'bridge.env'), 'utf8')).toContain('TALOS_APP_RELAY_URL=https://relay.example.com')
    expect(call.body.host).toBe('relay.example.com')
    expect(call.body.v).toBe(1)
    expect(call.body.code).toBe(CODE)
    expect(await verifyJoin(call.body.pubkey, 'relay.example.com', CODE, call.body.sig)).toBe(true)
    expect(await verifyJoin(call.body.pubkey, 'other.example.com', CODE, call.body.sig)).toBe(false)
    expect(r.json).toEqual({ ok: true, host: 'relay.example.com', fp: bridgeKeyFingerprintFromB64(call.body.pubkey) })
    // the key was made, and nothing in the output carries key material
    const key = JSON.parse(readFileSync(join(home, 'bridge.key'), 'utf8')) as { pkcs8: string }
    expect(r.out.join('\n') + r.err.join('\n')).not.toContain(key.pkcs8)
  })

  test('--host and --code give the same call; an existing key is kept and used again (a retry after a lost answer)', async () => {
    const home = tempHome()
    const relay = fakeRelay(
      () => home,
      (b) => ({ ok: true, fp: bridgeKeyFingerprintFromB64(b.pubkey) }),
    )
    const a = await run(['join', '--host', 'relay.example.com:8443', '--code', ` ${CODE} `, '--json'], {
      fetch: relay.f,
      home,
    })
    const b = await run(['join', '--host', 'relay.example.com:8443', '--code', CODE, '--json'], {
      fetch: relay.f,
      home,
    })
    expect(a.json).toEqual(b.json)
    expect(a.json).toMatchObject({ ok: true, host: 'relay.example.com:8443' })
    expect(relay.seen[0]?.url).toBe('https://relay.example.com:8443/bridge/join')
    expect(relay.seen[0]?.body.pubkey).toBe(relay.seen[1]?.body.pubkey)
  })

  const why: Array<[string, unknown, number, string]> = [
    [
      'used',
      { ok: false, reason: 'used' },
      409,
      'This invite was already used. If that was this Mac and it was reset, ask the person who sent it to reset the server.',
    ],
    [
      'expired',
      { ok: false, reason: 'expired' },
      410,
      'This invite has expired. Ask the person who sent it for a new one.',
    ],
    [
      'wrong_host',
      { ok: false, reason: 'wrong_host' },
      400,
      "This invite names a different address than the server's own. Ask the person who sent it to check the server's address setting and send a new invite.",
    ],
    [
      'has_mac',
      { ok: false, reason: 'has_mac' },
      409,
      'That server already has a Mac connected. If this is that Mac and you want it on a new key, join again with --replace. If that Mac is lost, the person who runs the server can set up an invite that replaces it.',
    ],
    ['invalid', { ok: false, reason: 'invalid' }, 403, "That doesn't look like a Talos invite link."],
    [
      'not our answer (a web page)',
      { html: true },
      404,
      "Can't reach that server. Check the link and your internet connection.",
    ],
  ]
  for (const [name, reply, status, sentence] of why) {
    test(`the relay says ${name}: one plain sentence`, async () => {
      const home = tempHome()
      const relay = fakeRelay(
        () => home,
        () => reply,
        status,
      )
      const r = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], {
        fetch: relay.f,
        home,
      })
      expect(r.code).toBe(1)
      expect(r.json).toEqual({ ok: false, why: sentence })
    })
  }

  test('an unreachable server', async () => {
    const down = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    const r = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], { fetch: down })
    expect(r.json).toEqual({ ok: false, why: "Can't reach that server. Check the link and your internet connection." })
  })

  test('text that is not an invite is refused before anything is written or sent', async () => {
    const home = tempHome()
    let called = false
    const f = (async () => {
      called = true
      return new Response('{}')
    }) as unknown as typeof fetch
    for (const link of ['hello', 'relay.example.com', `http://relay.example.com/join#c=${CODE}`, '']) {
      const r = await run(['join', '--link', link, '--json'], { fetch: f, home })
      expect(r.json, link).toEqual({ ok: false, why: "That doesn't look like a Talos invite link." })
    }
    expect(called).toBe(false)
    expect(existsSync(join(home, 'bridge.key'))).toBe(false)
  })

  test('an agent session may not join (the app does)', async () => {
    const r = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], {
      env: { CLAUDECODE: '1' },
    })
    expect(r.json).toMatchObject({ ok: false })
    expect(existsSync(join(r.home, 'bridge.key'))).toBe(false)
  })

  test('a failed join leaves a working machine alone: relay A stays relay A, and a lost answer is recovered by the same key', async () => {
    const home = tempHome()
    const good = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
    const first = await run(['join', '--link', `https://a.example.com/join#c=${CODE}`, '--json'], {
      fetch: good.f,
      home,
    })
    expect(first.json.ok).toBe(true)
    const envBefore = readFileSync(join(home, 'bridge.env'), 'utf8')
    const keyBefore = readFileSync(join(home, 'bridge.key'), 'utf8')
    expect(envBefore).toContain('TALOS_APP_RELAY_URL=https://a.example.com')
    for (const [reason, status] of [
      ['used', 409],
      ['expired', 410],
      ['has_mac', 409],
      ['wrong_host', 400],
      ['invalid', 403],
    ] as const) {
      const bad = fakeRelay(
        () => home,
        () => ({ ok: false, reason }),
        status,
      )
      const r = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], {
        fetch: bad.f,
        home,
      })
      expect(r.json.ok, reason).toBe(false)
      expect(readFileSync(join(home, 'bridge.env'), 'utf8'), reason).toBe(envBefore)
    }
    const down = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], { fetch: down, home })
    expect(readFileSync(join(home, 'bridge.env'), 'utf8')).toBe(envBefore)
    expect(readFileSync(join(home, 'bridge.key'), 'utf8')).toBe(keyBefore) // the key is never replaced
    // the answer to a join that DID succeed was lost: the same invite again, from the same key, gets ok again and saves the URL
    const retry = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: good.f,
      home,
    })
    expect(retry.json.ok).toBe(true)
    expect(readFileSync(join(home, 'bridge.env'), 'utf8')).toContain('TALOS_APP_RELAY_URL=https://b.example.com')
    // B got a key of its own (never the key relay A knows), and the retry reached it
    expect(good.seen.at(-1)?.body.pubkey).not.toBe(good.seen[0]?.body.pubkey)
    expect(good.seen.at(-1)?.body.pubkey).toBe(JSON.parse(readFileSync(join(home, 'bridge.key'), 'utf8')).public)
  })

  test('an attacker relay that answers ok cannot repoint a machine connected to A: refused before any request, nothing written', async () => {
    const home = tempHome()
    writeFileSync(join(home, 'bridge.env'), 'TALOS_APP_RELAY_URL=https://a.example.com\n')
    const envBefore = readFileSync(join(home, 'bridge.env'), 'utf8')
    const attacker = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
    const r = await run(['join', '--link', `https://evil.example.net/join#c=${CODE}`, '--json'], {
      fetch: attacker.f,
      home,
    })
    expect(r.code).toBe(1)
    expect(r.json).toEqual({
      ok: false,
      need: 'replace',
      current_host: 'a.example.com',
      why: 'This Mac is already connected to a.example.com. Switching it to evil.example.net disconnects it from there.',
    })
    expect(attacker.seen).toEqual([]) // the new server was never contacted
    expect(readFileSync(join(home, 'bridge.env'), 'utf8')).toBe(envBefore)
    expect(existsSync(join(home, 'bridge.key'))).toBe(false) // not even a key was made
    expect(existsSync(join(home, 'config.json'))).toBe(false)
  })

  test('a different port on the same name is another server, and is asked about too', async () => {
    const home = tempHome()
    writeFileSync(join(home, 'bridge.env'), 'TALOS_APP_RELAY_URL=https://a.example.com\n')
    const r = await run(['join', '--link', `https://a.example.com:8443/join#c=${CODE}`, '--json'], { home })
    expect(r.json).toMatchObject({ ok: false, need: 'replace', current_host: 'a.example.com' })
  })

  test('--replace (the owner said yes) goes ahead and the new server becomes this one', async () => {
    const home = tempHome()
    writeFileSync(join(home, 'bridge.env'), 'TALOS_APP_RELAY_URL=https://a.example.com\n')
    const relay = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
    const r = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: relay.f,
      home,
    })
    expect(r.json).toMatchObject({ ok: true, host: 'b.example.com' })
    expect(relay.seen).toHaveLength(1)
    expect(readFileSync(join(home, 'bridge.env'), 'utf8')).toContain('TALOS_APP_RELAY_URL=https://b.example.com')
  })

  test('the same host again (a retry, or a second invite from the same server) needs no --replace', async () => {
    const home = tempHome()
    writeFileSync(join(home, 'bridge.env'), 'TALOS_APP_RELAY_URL=https://A.Example.com/\n')
    const relay = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
    const r = await run(['join', '--link', `https://a.example.com/join#c=${CODE}`, '--json'], { fetch: relay.f, home })
    expect(r.json).toMatchObject({ ok: true, host: 'a.example.com' })
    expect(relay.seen).toHaveLength(1)
  })

  test('--replace on a machine with no relay set changes nothing about the normal path', async () => {
    const home = tempHome()
    const relay = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
    const r = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: relay.f,
      home,
    })
    expect(r.json).toMatchObject({ ok: true })
  })

  test('the relay says ok but does not accept the key: nothing is saved, and a retry reaches the same key', async () => {
    const home = tempHome()
    const relay = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
      200,
      401,
    )
    const r = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], {
      fetch: relay.f,
      home,
    })
    expect(r.json).toEqual({
      ok: false,
      why: "That server took the invite but didn't accept this Mac's key, so nothing was changed. Try again in a minute.",
    })
    expect(existsSync(join(home, 'bridge.env'))).toBe(false)
    expect(existsSync(join(home, 'config.json'))).toBe(false)
    expect(relay.digests).toHaveLength(1)
    expect(relay.digests[0]?.authorization).toContain('TalosBridge') // a signed request, not a bare one
    const again = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
    const ok = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], {
      fetch: again.f,
      home,
    })
    expect(ok.json.ok).toBe(true)
    expect(again.seen[0]?.body.pubkey).toBe(relay.seen[0]?.body.pubkey)
  })

  test('--replace gives the new server a FRESH key, keeps the old key and address, and --undo puts them back', async () => {
    const home = tempHome()
    const a = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
    await run(['join', '--link', `https://a.example.com/join#c=${CODE}`, '--json'], { fetch: a.f, home })
    const keyA = readFileSync(join(home, 'bridge.key'), 'utf8')
    const pubA = JSON.parse(keyA).public as string
    const b = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
    const r = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: b.f,
      home,
    })
    expect(r.json.ok).toBe(true)
    const pubB = JSON.parse(readFileSync(join(home, 'bridge.key'), 'utf8')).public as string
    expect(pubB).not.toBe(pubA) // never one key on two relays
    expect(b.seen[0]?.body.pubkey).toBe(pubB)
    expect(r.json.fp).toBe(bridgeKeyFingerprintFromB64(pubB))
    const env = readFileSync(join(home, 'bridge.env'), 'utf8')
    expect(env).toContain('TALOS_APP_RELAY_URL=https://b.example.com')
    expect(env).toContain('TALOS_APP_RELAY_URL_PREV=https://a.example.com')
    expect(JSON.parse(readFileSync(join(home, 'bridge.key.replaced'), 'utf8')).key_id).toBe(JSON.parse(keyA).key_id)
    expect(existsSync(candidateFile(home, 'b.example.com'))).toBe(false)

    const undo = await run(['join', '--undo', '--json'], { home })
    expect(undo.json).toEqual({ ok: true, host: 'a.example.com', fp: bridgeKeyFingerprintFromB64(pubA) })
    expect(readFileSync(join(home, 'bridge.key'), 'utf8')).toBe(keyA)
    const after = readFileSync(join(home, 'bridge.env'), 'utf8')
    expect(after).toContain('TALOS_APP_RELAY_URL=https://a.example.com')
    expect(after).not.toContain('PREV')
    expect(existsSync(join(home, 'bridge.key.replaced'))).toBe(false)
    expect((await run(['join', '--undo', '--json'], { home })).json).toEqual({
      ok: false,
      why: 'There is nothing to undo.',
    })
  })

  test('a failed --replace changes neither key nor address, and a lost answer is recovered with the same fresh key', async () => {
    const home = tempHome()
    const a = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
    await run(['join', '--link', `https://a.example.com/join#c=${CODE}`, '--json'], { fetch: a.f, home })
    const keyA = readFileSync(join(home, 'bridge.key'), 'utf8')
    const envA = readFileSync(join(home, 'bridge.env'), 'utf8')
    const down = (async (url: string) => {
      if (!url.includes('/bridge/join')) throw new Error('not reached')
      throw new TypeError('fetch failed') // the answer is lost; the relay may have enrolled the key
    }) as unknown as typeof fetch
    await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], { fetch: down, home })
    expect(readFileSync(join(home, 'bridge.key'), 'utf8')).toBe(keyA)
    expect(readFileSync(join(home, 'bridge.env'), 'utf8')).toBe(envA)
    const b = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
    const ok = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: b.f,
      home,
    })
    expect(ok.json.ok).toBe(true)
    expect(b.seen[0]?.body.pubkey).toBe(JSON.parse(readFileSync(join(home, 'bridge.key'), 'utf8')).public)
  })

  /** Joins a.example.com on a fresh home with a good fake relay; returns what the next steps compare with. */
  async function joinedToA() {
    const home = tempHome()
    const a = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
    await run(['join', '--link', `https://a.example.com/join#c=${CODE}`, '--json'], { fetch: a.f, home })
    return {
      home,
      keyA: readFileSync(join(home, 'bridge.key'), 'utf8'),
      envA: readFileSync(join(home, 'bridge.env'), 'utf8'),
    }
  }
  const okRelay = (home: string) =>
    fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
  const inviteB = { origin: 'https://b.example.com', host: 'b.example.com', code: CODE }

  /** The key file's identity and notes, without its private half. */
  const fields = (home: string, name = 'bridge.key') => {
    const r = JSON.parse(readFileSync(join(home, name), 'utf8'))
    return { key_id: r.key_id, public: r.public, for_host: r.for_host, swap_id: r.swap_id }
  }
  /** Where the candidate key for a server is kept. */
  const candidateFile = (home: string, host: string) => candidatePath(paths(home), host)
  /** What a swap that died before `saved` still has: the key that is in bridge.key, also kept as the candidate for its server. */
  const plantCandidate = (home: string, host = 'b.example.com') => {
    mkdirSync(join(home, 'join-keys'), { recursive: true })
    copyFileSync(join(home, 'bridge.key'), candidateFile(home, host))
  }
  /** Every file in the home and what it holds: two snapshots equal means nothing was written, made or removed. */
  const snapshot = (home: string) =>
    Object.fromEntries(
      readdirSync(home)
        .filter((n) => statSync(join(home, n)).isFile())
        .map((n) => [n, readFileSync(join(home, n), 'utf8')]),
    )
  const envVar = (home: string, name: string) =>
    readFileSync(join(home, 'bridge.env'), 'utf8')
      .split('\n')
      .find((l) => l.startsWith(`${name}=`))
      ?.slice(name.length + 1)

  /** A machine that joined A and then replaced it with B (a finished swap), and what its key files and notes say. */
  async function replacedToB() {
    const a = await joinedToA()
    const b = okRelay(a.home)
    await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: b.f,
      home: a.home,
    })
    return {
      ...a,
      idA: JSON.parse(a.keyA).key_id as string,
      idB: fields(a.home).key_id as string,
      swapId: envVar(a.home, 'TALOS_APP_RELAY_SWAP') as string,
    }
  }
  const swapMarker = (o: Record<string, unknown>) =>
    JSON.stringify({
      kind: 'join',
      id: 'x',
      phase: 'swapping',
      prev_url: 'https://a.example.com',
      host: 'b.example.com',
      old_key_id: 'x',
      new_key_id: 'x',
      ...o,
    })

  /**
   * Plants a signed marker the way the CLI writes one: the bytes it covers are the home, kind, phase, id, address, host, both key ids and
   * the signer. Signed by the key in `bridge.key.replaced` (the key in effect before the swap) unless `signWith` names another key file.
   * `strip`, `garbage` and `alter` make the three ways to get it wrong.
   */
  async function plantMarker(
    home: string,
    fields: Record<string, unknown>,
    o: { signWith?: string; strip?: boolean; garbage?: boolean; alter?: Record<string, unknown> } = {},
  ) {
    const m = {
      kind: 'join',
      id: 'x',
      phase: 'swapping',
      prev_url: 'https://a.example.com',
      host: 'b.example.com',
      old_key_id: 'x',
      new_key_id: 'x',
      held: null,
      ...fields,
    } as Record<string, unknown>
    const k = JSON.parse(readFileSync(o.signWith ?? join(home, 'bridge.key.replaced'), 'utf8'))
    const bytes = JSON.stringify([
      realpathSync(home),
      m.kind,
      m.phase,
      m.id,
      m.prev_url,
      m.host,
      m.old_key_id,
      m.new_key_id,
      m.held,
      k.public,
    ])
    const sig = o.garbage ? 'A'.repeat(86) : await signJoinMarker(await importBridgePrivateKey(k.pkcs8), bytes)
    const out = { ...m, ...(o.alter ?? {}), signer: k.public, ...(o.strip ? {} : { sig }) }
    writeFileSync(join(home, 'join.swap'), JSON.stringify(out))
  }

  test('init fails after the swap: bridge.key goes back, the old address stays, nothing is half done, and a retry reaches the same new key', async () => {
    const { home, keyA, envA } = await joinedToA()
    const b = okRelay(home)
    const env = loadEnv({ TALOS_APP_HOME: home })
    const failing = {
      fetch: b.f,
      init: async (url: string) => {
        // the address is written the way init writes it, then the step fails: the worst place to stop
        const kept = readFileSync(join(home, 'bridge.env'), 'utf8')
          .split('\n')
          .filter((l) => l && !l.startsWith('TALOS_APP_RELAY_URL='))
        writeFileSync(join(home, 'bridge.env'), `${[...kept, `TALOS_APP_RELAY_URL=${url}`].join('\n')}\n`)
        throw new Error('disk full')
      },
    }
    const r = await joinServer(env, inviteB, failing, () => {}, true)
    expect(r).toEqual({
      ok: false,
      why: "Talos couldn't get this computer ready to join. Quit and open Talos, then try again.",
    })
    expect(readFileSync(join(home, 'bridge.key'), 'utf8')).toBe(keyA)
    expect(readFileSync(join(home, 'bridge.env'), 'utf8')).toBe(envA) // the URL is A again, and no PREV or swap-id line is left
    expect(existsSync(join(home, 'join.swap'))).toBe(false)
    expect(existsSync(join(home, 'bridge.key.replaced'))).toBe(false)
    expect(existsSync(join(home, 'join.lock'))).toBe(false)
    expect(existsSync(candidateFile(home, 'b.example.com'))).toBe(true) // kept: the relay has enrolled it
    // A still works and the same new key is what the retry sends
    const retry = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: b.f,
      home,
    })
    expect(retry.json.ok).toBe(true)
    expect(b.seen[1]?.body.pubkey).toBe(b.seen[0]?.body.pubkey)
  })

  test('a swap that died before `saved`: the next --undo rolls it back (the kept key and the address come back)', async () => {
    const s = await replacedToB()
    plantCandidate(s.home)
    await plantMarker(s.home, { id: s.swapId, old_key_id: s.idA, new_key_id: s.idB }) // phase swapping: the key moved, `saved` was never written
    const undo = await run(['join', '--undo', '--json'], { home: s.home })
    expect(undo.json).toEqual({
      ok: true,
      host: 'a.example.com',
      fp: bridgeKeyFingerprintFromB64(JSON.parse(s.keyA).public),
    })
    expect(readFileSync(join(s.home, 'bridge.key'), 'utf8')).toBe(s.keyA)
    expect(readFileSync(join(s.home, 'bridge.env'), 'utf8')).toBe(s.envA)
    expect(existsSync(join(s.home, 'join.swap'))).toBe(false)
    expect(existsSync(candidateFile(s.home, 'b.example.com'))).toBe(true) // the new key is not lost: a retry reaches the relay that has it
    expect(fields(s.home, join('join-keys', basename(candidateFile(s.home, 'b.example.com')))).key_id).toBe(s.idB)
  })

  test('a swap that died before `saved`: an invite for another server is refused with nothing written; one for the same server repairs first and is judged against the repaired address', async () => {
    const s = await replacedToB()
    plantCandidate(s.home)
    await plantMarker(s.home, { id: s.swapId, old_key_id: s.idA, new_key_id: s.idB })
    const b = okRelay(s.home)
    // the address on disk says B. An invite for C is the ordinary refusal, and a refused join writes nothing (no repair either)
    const before = snapshot(s.home)
    const c = await run(['join', '--link', `https://c.example.com/join#c=${CODE}`, '--json'], {
      fetch: b.f,
      home: s.home,
    })
    expect(c.json).toMatchObject({ ok: false, need: 'replace', current_host: 'b.example.com' })
    expect(snapshot(s.home)).toEqual(before)
    // an invite for B (no refusal: it is the saved address) repairs first: the swap is rolled back, so B is now another server than A
    const again = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], {
      fetch: b.f,
      home: s.home,
    })
    expect(again.json).toMatchObject({ ok: false, need: 'replace', current_host: 'a.example.com' })
    expect(readFileSync(join(s.home, 'bridge.key'), 'utf8')).toBe(s.keyA)
    expect(readFileSync(join(s.home, 'bridge.env'), 'utf8')).toBe(s.envA)
    expect(existsSync(join(s.home, 'join.swap'))).toBe(false)
  })

  test('a swap that finished (`saved`) but was not cleaned up is NOT rolled back: only the marker goes, and --undo still works', async () => {
    const s = await replacedToB()
    plantCandidate(s.home)
    const keyB = readFileSync(join(s.home, 'bridge.key'), 'utf8')
    const envB = readFileSync(join(s.home, 'bridge.env'), 'utf8')
    await plantMarker(s.home, { id: s.swapId, phase: 'saved', old_key_id: s.idA, new_key_id: s.idB })
    const b = okRelay(s.home)
    // a join for the SAME server: no roll back, nothing about the swap undone
    const again = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], {
      fetch: b.f,
      home: s.home,
    })
    expect(again.json.ok).toBe(true)
    expect(readFileSync(join(s.home, 'bridge.key'), 'utf8')).toBe(keyB)
    expect(existsSync(join(s.home, 'join.swap'))).toBe(false)
    expect(readFileSync(join(s.home, 'bridge.env'), 'utf8')).toContain(`TALOS_APP_RELAY_URL=https://b.example.com`)
    expect(envB).toContain('https://b.example.com')
  })

  test('a rotated key is never overwritten by a repair: a signed, backed marker whose keys are not the one in bridge.key changes nothing and stops the join', async () => {
    const s = await replacedToB()
    plantCandidate(s.home)
    // the owner rotated the key since: bridge.key is a key the marker has never heard of
    const other = tempHome()
    await ensureBridgeKey(paths(other))
    writeFileSync(join(s.home, 'bridge.key'), readFileSync(join(other, 'bridge.key'), 'utf8'))
    const rotated = fields(s.home).key_id
    await plantMarker(s.home, { id: s.swapId, old_key_id: s.idA, new_key_id: s.idB })
    const b = okRelay(s.home)
    const before = snapshot(s.home)
    const r = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], {
      fetch: b.f,
      home: s.home,
    })
    // signed and backed, but bridge.key is neither of its keys: it cannot be repaired, so no join runs (and none would overwrite the notes)
    expect(r.json).toEqual({
      ok: false,
      need: 'discard_unfinished',
      why: "A change to this Mac's server didn't finish and can't be finished on its own. Open Talos to clear it.",
    })
    expect(b.seen).toEqual([])
    expect(fields(s.home).key_id).toBe(rotated) // neither the old key nor the new one was put over it
    expect(snapshot(s.home)).toEqual(before)
  })

  test('R2-1: a planted marker with a null prev_url (and the current key id) is not believed: nothing is deleted, the replace check still applies', async () => {
    const { home } = await joinedToA()
    const curId = fields(home).key_id as string
    // the whole attack: the marker, and a candidate key file whose id the marker names as the key "arriving"
    const other = tempHome()
    await ensureBridgeKey(paths(other))
    mkdirSync(join(home, 'join-keys'), { recursive: true })
    copyFileSync(join(other, 'bridge.key'), candidateFile(home, 'a.example.com'))
    const arriving = JSON.parse(readFileSync(join(other, 'bridge.key'), 'utf8')).key_id as string
    writeFileSync(
      join(home, 'join.swap'),
      swapMarker({
        phase: 'swapping',
        prev_url: null,
        host: 'a.example.com',
        old_key_id: curId,
        new_key_id: arriving,
      }),
    )
    const before = snapshot(home)
    // --undo: "nothing to undo", and not one byte moved (the marker stays where it was put)
    expect((await run(['join', '--undo', '--json'], { home })).json).toEqual({
      ok: false,
      why: 'There is nothing to undo.',
    })
    expect(snapshot(home)).toEqual(before)
    // a same-host join with the network down: unreachable, and not one byte moved either
    const down = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    const same = await run(['join', '--link', `https://a.example.com/join#c=${CODE}`, '--json'], { fetch: down, home })
    expect(same.json).toEqual({
      ok: false,
      why: "Can't reach that server. Check the link and your internet connection.",
    })
    expect(snapshot(home)).toEqual(before)
    expect(readFileSync(join(home, 'bridge.env'), 'utf8')).toContain('TALOS_APP_RELAY_URL=https://a.example.com')
    // and an invite for another server is still the ordinary refusal: the address was never deleted
    let called = false
    const f = (async () => {
      called = true
      return new Response('{}')
    }) as unknown as typeof fetch
    const evil = await run(['join', '--link', `https://evil.example.net/join#c=${CODE}`, '--json'], { fetch: f, home })
    expect(evil.json).toMatchObject({ ok: false, need: 'replace', current_host: 'a.example.com' })
    expect(called).toBe(false)
    expect(snapshot(home)).toEqual(before)
  })

  test('R2-1: a planted `saved` marker whose new_key_id is the current key, with a candidate file to delete, deletes nothing', async () => {
    const { home } = await joinedToA()
    const curId = fields(home).key_id as string
    mkdirSync(join(home, 'join-keys'), { recursive: true })
    const planted = candidateFile(home, 'a.example.com')
    copyFileSync(join(home, 'bridge.key'), planted) // a key file the attacker wants gone
    writeFileSync(
      join(home, 'join.swap'),
      swapMarker({ phase: 'saved', prev_url: null, host: 'a.example.com', old_key_id: null, new_key_id: curId }),
    )
    const before = snapshot(home)
    const beforeKeys = readFileSync(planted, 'utf8')
    expect((await run(['join', '--undo', '--json'], { home })).json.ok).toBe(false)
    const same = await run(['join', '--link', `https://a.example.com/join#c=${CODE}`, '--json'], {
      fetch: okRelay(home).f,
      home,
    })
    expect(same.json.ok).toBe(true) // an ordinary join of the saved server
    expect(readFileSync(planted, 'utf8')).toBe(beforeKeys) // not cleaned up
    expect(existsSync(join(home, 'join.swap'))).toBe(true) // and the unbacked marker is left as it was
    expect(Object.keys(before)).toContain('join.swap')
  })

  test('R2-1: a null prev_url that bridge.env DOES back (the swap really left no address) is rolled back, and a first join leaves a dash', async () => {
    const home = tempHome()
    const p = paths(home)
    await ensureBridgeKey(p) // an init key, no address saved: the next join gets a fresh key and leaves no address behind
    const keyInit = readFileSync(p.bridgeKey, 'utf8')
    const b = okRelay(home)
    const env = loadEnv({ TALOS_APP_HOME: home })
    const failing = {
      fetch: b.f,
      init: async (url: string) => {
        const kept = existsSync(join(home, 'bridge.env'))
          ? readFileSync(join(home, 'bridge.env'), 'utf8')
              .split('\n')
              .filter((l) => l && !l.startsWith('TALOS_APP_RELAY_URL='))
          : []
        writeFileSync(join(home, 'bridge.env'), `${[...kept, `TALOS_APP_RELAY_URL=${url}`].join('\n')}\n`)
        throw new Error('disk full')
      },
    }
    const r = await joinServer(env, inviteB, failing, () => {}, false)
    expect(r.ok).toBe(false)
    expect(readFileSync(p.bridgeKey, 'utf8')).toBe(keyInit) // the init key is back
    const envText = existsSync(join(home, 'bridge.env')) ? readFileSync(join(home, 'bridge.env'), 'utf8') : ''
    expect(envText).not.toContain('TALOS_APP_RELAY_URL=') // the address the failed swap wrote is gone, and nothing else is left
    expect(envText).not.toContain('SWAP')
    expect(existsSync(join(home, 'join.swap'))).toBe(false)
    // a join that finishes leaves the dash (there was no address before) and a marker-less home
    const ok = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], { fetch: b.f, home })
    expect(ok.json.ok).toBe(true)
    expect(envVar(home, 'TALOS_APP_RELAY_URL_PREV')).toBe('-')
    expect(existsSync(join(home, 'join.swap'))).toBe(false)
    // and that dash is not an address to undo to
    expect((await run(['join', '--undo', '--json'], { home })).json).toEqual({
      ok: false,
      why: 'There is nothing to undo.',
    })
  })

  test('R2-3: a lost --replace answer to B is not lost when C is tried: each server keeps its own candidate key', async () => {
    const { home } = await joinedToA()
    const sentTo: Record<string, string> = {}
    const lost = (async (url: string, init: RequestInit) => {
      if (url.includes('/bridge/join')) sentTo[new URL(url).host] = JSON.parse(String(init.body)).pubkey
      throw new TypeError('fetch failed') // the answer is lost; the relay may have enrolled the key
    }) as unknown as typeof fetch
    await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], { fetch: lost, home })
    await run(['join', '--link', `https://c.example.com/join#c=${CODE}`, '--replace', '--json'], { fetch: lost, home })
    expect(sentTo['b.example.com']).not.toBe(sentTo['c.example.com'])
    for (const h of ['b.example.com', 'c.example.com']) {
      expect(statSync(candidateFile(home, h)).mode & 0o777, h).toBe(0o600)
      expect(fields(home, join('join-keys', basename(candidateFile(home, h)))).public, h).toBe(sentTo[h])
    }
    // B's relay did enroll that key: the retry sends the SAME key and is answered ok
    const b = okRelay(home)
    const ok = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: b.f,
      home,
    })
    expect(ok.json.ok).toBe(true)
    expect(b.seen[0]?.body.pubkey).toBe(sentTo['b.example.com'])
    expect(existsSync(candidateFile(home, 'c.example.com'))).toBe(true) // C's is still there too
    expect(existsSync(candidateFile(home, 'b.example.com'))).toBe(false) // B's is spent
  })

  test('R2-4: a kept key that cannot be read is an error said plainly, and nothing is half done (no .undone, no marker)', async () => {
    const s = await replacedToB()
    const aside = JSON.parse(readFileSync(join(s.home, 'bridge.key.replaced'), 'utf8'))
    delete aside.pkcs8 // the meta still says what an undo needs to see; the key itself is gone
    writeFileSync(join(s.home, 'bridge.key.replaced'), JSON.stringify(aside))
    const before = snapshot(s.home)
    const r = await run(['join', '--undo', '--json'], { home: s.home })
    expect(r.json).toEqual({
      ok: false,
      why: "Talos couldn't put the earlier server back. Quit and open Talos, then try again.",
    })
    expect(r.err.join('\n')).toContain('talos-app:')
    expect(snapshot(s.home)).toEqual(before)
    expect(existsSync(join(s.home, 'bridge.key.undone'))).toBe(false)
  })

  test('R2-4: an exception in undo says what it is, not "nothing to undo"', async () => {
    const s = await replacedToB()
    const text = readFileSync(join(s.home, 'bridge.env'), 'utf8').replace(
      'TALOS_APP_RELAY_URL_PREV=https://a.example.com',
      'TALOS_APP_RELAY_URL_PREV=http://a.example.com',
    )
    writeFileSync(join(s.home, 'bridge.env'), text) // a saved address that is not https
    const r = await run(['join', '--undo', '--json'], { home: s.home })
    expect(r.json).toEqual({
      ok: false,
      why: "Talos couldn't put the earlier server back. Quit and open Talos, then try again.",
    })
    expect(r.err.join('\n')).toContain('must be https')
  })

  // ---- R3-1: markers are signed -------------------------------------------------------------------------------------------

  /** The state a signed `swapping` join marker describes (key moved, `saved` never written): candidate planted, marker signed by the old key. */
  async function diedMidSwap() {
    const s = await replacedToB()
    plantCandidate(s.home)
    await plantMarker(s.home, { id: s.swapId, old_key_id: s.idA, new_key_id: s.idB })
    return s
  }
  const undoMarker = (s: { swapId: string; idA: string; idB: string }) => ({
    kind: 'undo',
    id: s.swapId,
    old_key_id: s.idA,
    new_key_id: s.idB,
  })

  test('R3-1 the exact repro: a planted UNSIGNED undo marker (everything else matching) is ignored by a plain join, which changes nothing', async () => {
    const s = await replacedToB()
    writeFileSync(join(s.home, 'join.swap'), swapMarker(undoMarker(s))) // no signature at all
    const down = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    const before = snapshot(s.home)
    const r = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], {
      fetch: down,
      home: s.home,
    })
    expect(r.json.why).toBe("Can't reach that server. Check the link and your internet connection.")
    expect(snapshot(s.home)).toEqual(before) // byte for byte, the planted marker included
    // and an invite for another server is still the ordinary refusal, not an undo and not a join
    const c = await run(['join', '--link', `https://c.example.com/join#c=${CODE}`, '--json'], {
      fetch: down,
      home: s.home,
    })
    expect(c.json).toMatchObject({ ok: false, need: 'replace', current_host: 'b.example.com' })
    expect(snapshot(s.home)).toEqual(before)
    expect(fields(s.home).key_id).toBe(s.idB) // the key the attack wanted moved is where it was
  })

  test('R3-1 the variant: a planted unsigned join marker naming a leftover candidate as the key arriving is ignored, and --undo will not write over it', async () => {
    const s = await replacedToB()
    const other = tempHome()
    await ensureBridgeKey(paths(other))
    mkdirSync(join(s.home, 'join-keys'), { recursive: true })
    copyFileSync(join(other, 'bridge.key'), candidateFile(s.home, 'b.example.com')) // a leftover candidate
    const arriving = JSON.parse(readFileSync(join(other, 'bridge.key'), 'utf8')).key_id as string
    writeFileSync(join(s.home, 'join.swap'), swapMarker({ id: s.swapId, old_key_id: s.idA, new_key_id: arriving }))
    const before = snapshot(s.home)
    // --undo has a real undo to do from the state, but a marker it would have to write over is one it chose to ignore: it does not
    // write over it, and says how to clear it (need discard_unfinished)
    const r = await run(['join', '--undo', '--json'], { home: s.home })
    expect(r.json).toEqual({
      ok: false,
      need: 'discard_unfinished',
      why: "A change to this Mac's server didn't finish and can't be finished on its own. Open Talos to clear it.",
    })
    expect(snapshot(s.home)).toEqual(before) // the planted marker byte for byte, and nothing else moved
    expect(fields(s.home).key_id).toBe(s.idB)
    expect(existsSync(candidateFile(s.home, 'b.example.com'))).toBe(true) // the leftover candidate was not cleaned for the planted marker
  })

  test('R3-1 a marker signed with a DIFFERENT key, with the signature stripped, or altered after signing is ignored', async () => {
    const s = await replacedToB()
    plantCandidate(s.home)
    const other = tempHome()
    await ensureBridgeKey(paths(other))
    const base = { id: s.swapId, old_key_id: s.idA, new_key_id: s.idB }
    const cases: Array<[string, () => Promise<void>]> = [
      ['signed by another key', () => plantMarker(s.home, base, { signWith: join(other, 'bridge.key') })],
      ['signature stripped', () => plantMarker(s.home, base, { strip: true })],
      ['signature garbage', () => plantMarker(s.home, base, { garbage: true })],
      [
        'signed, then the address changed',
        () => plantMarker(s.home, base, { alter: { prev_url: 'https://evil.example.net' } }),
      ],
      ['signed, then the phase changed', () => plantMarker(s.home, base, { alter: { phase: 'saved' } })],
      [
        'signed by a candidate key (never trusted to sign)',
        async () => {
          copyFileSync(join(other, 'bridge.key'), candidateFile(s.home, 'c.example.com')) // another server's candidate: its key is in no trusted file
          await plantMarker(s.home, base, { signWith: candidateFile(s.home, 'c.example.com') })
        },
      ],
    ]
    for (const [name, plant] of cases) {
      await plant()
      const before = snapshot(s.home)
      const down = (async () => {
        throw new TypeError('fetch failed')
      }) as unknown as typeof fetch
      const r = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], {
        fetch: down,
        home: s.home,
      })
      expect(r.json.ok, name).toBe(false)
      expect(snapshot(s.home), name).toEqual(before) // not rolled back, not cleaned, not removed
      expect(fields(s.home).key_id, name).toBe(s.idB)
    }
  })

  test('R3-1 control: the same marker, correctly signed, IS believed (so the tests above would notice if signing were skipped)', async () => {
    const s = await diedMidSwap()
    const r = await run(['join', '--undo', '--json'], { home: s.home })
    expect(r.json).toMatchObject({ ok: true, host: 'a.example.com' })
    expect(fields(s.home).key_id).toBe(s.idA)
  })

  test('R3-1 a validly signed marker from an EARLIER swap cannot be replayed against a later one', async () => {
    const a = await joinedToA()
    const env = loadEnv({ TALOS_APP_HOME: a.home })
    let captured = ''
    const relay = okRelay(a.home)
    const capturing = {
      fetch: relay.f,
      init: async (url: string) => {
        captured = readFileSync(join(a.home, 'join.swap'), 'utf8') // the real, signed marker of the first swap, while it is in force
        const kept = readFileSync(join(a.home, 'bridge.env'), 'utf8')
          .split('\n')
          .filter((l) => l && !l.startsWith('TALOS_APP_RELAY_URL='))
        writeFileSync(join(a.home, 'bridge.env'), `${[...kept, `TALOS_APP_RELAY_URL=${url}`].join('\n')}\n`)
      },
    }
    expect((await joinServer(env, inviteB, capturing, () => {}, true)).ok).toBe(true)
    expect(JSON.parse(captured).sig).toBeTruthy()
    // undo, then replace again: a second swap, with its own id, the same keys, the same home
    expect((await run(['join', '--undo', '--json'], { home: a.home })).json.ok).toBe(true)
    const again = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: relay.f,
      home: a.home,
    })
    expect(again.json.ok).toBe(true)
    plantCandidate(a.home) // what a second swap that died would also have left
    writeFileSync(join(a.home, 'join.swap'), captured) // replay of the first swap's marker
    const before = snapshot(a.home)
    const down = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    const r = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], {
      fetch: down,
      home: a.home,
    })
    expect(r.json.ok).toBe(false)
    expect(snapshot(a.home)).toEqual(before)
    expect((await run(['join', '--undo', '--json'], { home: a.home })).json.ok).toBe(true) // the ordinary undo of the second swap, from the state
    expect(JSON.parse(captured).id).not.toBe(envVar(a.home, 'TALOS_APP_RELAY_SWAP') ?? '')
  })

  test('R3-1 a real signed marker copied to ANOTHER home (same keys, same notes) is ignored there, and believed at home', async () => {
    const s = await diedMidSwap()
    const clone = tempHome()
    for (const n of readdirSync(s.home)) cpSync(join(s.home, n), join(clone, n), { recursive: true })
    const down = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    const invite = ['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json']
    // at home the marker is believed: the swap is rolled back first, so the address is A again and B is another server
    const home = await run(invite, { fetch: down, home: s.home })
    expect(home.json).toMatchObject({ ok: false, need: 'replace', current_host: 'a.example.com' })
    // in the copy the very same bytes are not signed for that home: nothing is rolled back
    const before = snapshot(clone)
    const copy = await run(invite, { fetch: down, home: clone })
    expect(copy.json.why).toBe("Can't reach that server. Check the link and your internet connection.")
    expect(snapshot(clone)).toEqual(before)
    expect(fields(clone).key_id).toBe(s.idB)
  })

  test('R3-1 a signed, backed UNDO marker is only ever finished by an explicit --undo: a plain join (even --replace, even for another server) says so and writes nothing', async () => {
    const s = await replacedToB()
    await plantMarker(s.home, undoMarker(s)) // real, signed by the key being restored; bridge.key is still B: the undo had not moved it
    const before = snapshot(s.home)
    let called = false
    const f = (async () => {
      called = true
      return new Response('{}')
    }) as unknown as typeof fetch
    for (const argv of [
      ['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'],
      ['join', '--link', `https://c.example.com/join#c=${CODE}`, '--replace', '--json'],
      ['join', '--link', `https://c.example.com/join#c=${CODE}`, '--json'],
    ]) {
      const r = await run(argv, { fetch: f, home: s.home })
      expect(r.json).toEqual({
        ok: false,
        why: "A change to this Mac's server didn't finish. Open Talos to finish it.",
      })
      expect(snapshot(s.home)).toEqual(before)
    }
    expect(called).toBe(false)
  })

  test('R3-1 a crashed undo: explicit --undo finishes it only when bridge.key is already the restored key, else rolls the marker back and undoes from the state', async () => {
    // key already restored: only the address and the notes are left
    const done = await replacedToB()
    writeFileSync(join(done.home, 'bridge.key.undone'), readFileSync(join(done.home, 'bridge.key'), 'utf8'))
    writeFileSync(join(done.home, 'bridge.key'), done.keyA)
    await plantMarker(done.home, undoMarker(done))
    const r1 = await run(['join', '--undo', '--json'], { home: done.home })
    expect(r1.json).toMatchObject({ ok: true, host: 'a.example.com' })
    expect(readFileSync(join(done.home, 'bridge.key'), 'utf8')).toBe(done.keyA)
    expect(readFileSync(join(done.home, 'bridge.env'), 'utf8')).toBe(done.envA)
    expect(existsSync(join(done.home, 'join.swap'))).toBe(false)
    // key not moved yet: the marker is dropped (rolled back) and the undo runs again from the notes and the kept key
    const early = await replacedToB()
    await plantMarker(early.home, undoMarker(early))
    const r2 = await run(['join', '--undo', '--json'], { home: early.home })
    expect(r2.json).toMatchObject({ ok: true, host: 'a.example.com' })
    expect(readFileSync(join(early.home, 'bridge.key'), 'utf8')).toBe(early.keyA)
    expect(fields(early.home, 'bridge.key.undone').key_id).toBe(early.idB)
    expect(existsSync(join(early.home, 'join.swap'))).toBe(false)
    // bridge.key is neither: a rotated key is never touched on the marker's word
    const odd = await replacedToB()
    const other = tempHome()
    await ensureBridgeKey(paths(other))
    writeFileSync(join(odd.home, 'bridge.key'), readFileSync(join(other, 'bridge.key'), 'utf8'))
    await plantMarker(odd.home, undoMarker(odd))
    const rotated = readFileSync(join(odd.home, 'bridge.key'), 'utf8')
    await run(['join', '--undo', '--json'], { home: odd.home })
    const kept = [
      fields(odd.home).key_id,
      existsSync(join(odd.home, 'bridge.key.undone')) ? fields(odd.home, 'bridge.key.undone').key_id : '',
    ]
    expect(kept).toContain(JSON.parse(rotated).key_id) // never lost: still in bridge.key, or set aside by the undo
  })

  test('R3-1 edge: the first join on a Mac with no key has no "before" key, so it writes no marker at all; a planted one is ignored', async () => {
    // (a) no key, no address: an ordinary first join; the marker never exists, not even while init runs
    const home = tempHome()
    const relay = okRelay(home)
    const env = loadEnv({ TALOS_APP_HOME: home })
    let seen = false
    const watching = {
      fetch: relay.f,
      init: async (url: string) => {
        seen = seen || existsSync(join(home, 'join.swap'))
        writeFileSync(join(home, 'bridge.env'), `TALOS_APP_RELAY_URL=${url}\n`)
      },
    }
    expect((await joinServer(env, inviteB, watching, () => {})).ok).toBe(true)
    expect(seen).toBe(false)
    expect(existsSync(join(home, 'join.swap'))).toBe(false)
    // (b) an address but no key, and --replace: the fresh branch with nothing to roll back to still writes no marker
    const home2 = tempHome()
    writeFileSync(join(home2, 'bridge.env'), 'TALOS_APP_RELAY_URL=https://a.example.com\n')
    let seen2 = false
    const env2 = loadEnv({ TALOS_APP_HOME: home2 })
    const r2 = await joinServer(
      env2,
      inviteB,
      {
        fetch: okRelay(home2).f,
        init: async (url: string) => {
          seen2 = seen2 || existsSync(join(home2, 'join.swap'))
          writeFileSync(join(home2, 'bridge.env'), `TALOS_APP_RELAY_URL=${url}\n`)
          throw new Error('disk full') // a crash after the key moved: nothing to restore, the join is simply run again
        },
      },
      () => {},
      true,
    )
    expect(r2.ok).toBe(false)
    expect(seen2).toBe(false)
    expect(existsSync(join(home2, 'join.swap'))).toBe(false)
    // (c) a planted UNSIGNED marker on a Mac with no key at all is ignored (and left alone)
    const home3 = tempHome()
    writeFileSync(join(home3, 'join.swap'), swapMarker({ prev_url: null, old_key_id: null, new_key_id: 'x' }))
    writeFileSync(
      join(home3, 'bridge.env'),
      'TALOS_APP_RELAY_URL_PREV=-\nTALOS_APP_RELAY_SWAP=x\nTALOS_APP_RELAY_URL=https://b.example.com\n',
    )
    const planted = readFileSync(join(home3, 'join.swap'), 'utf8')
    const down = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    const before = snapshot(home3)
    const r3 = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], {
      fetch: down,
      home: home3,
    })
    expect(r3.json.ok).toBe(false)
    expect(readFileSync(join(home3, 'join.swap'), 'utf8')).toBe(planted)
    expect(readFileSync(join(home3, 'bridge.env'), 'utf8')).toBe(before['bridge.env'] as string)
    expect(readFileSync(join(home3, 'bridge.env'), 'utf8')).toContain('TALOS_APP_RELAY_URL=https://b.example.com')
  })

  // ---- R3-2, R3-3, R3-4, R3-5 ---------------------------------------------------------------------------------------------

  test('R3-2 a join-keys that is a symlink (or not a folder) is refused before anything is made or written through it', async () => {
    const { home } = await joinedToA()
    const elsewhere = tempHome()
    rmSync(join(home, 'join-keys'), { recursive: true })
    symlinkSync(elsewhere, join(home, 'join-keys'))
    const relay = okRelay(home)
    const r = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: relay.f,
      home,
    })
    expect(r.json).toEqual({
      ok: false,
      why: "Talos couldn't get this computer ready to join. Quit and open Talos, then try again.",
    })
    expect(r.err.join('\n')).toContain('not a plain folder')
    expect(readdirSync(elsewhere)).toEqual([]) // nothing went through the link
    expect(relay.seen).toEqual([])
    // a plain file in its place is refused the same way
    const h2 = (await joinedToA()).home
    rmSync(join(h2, 'join-keys'), { recursive: true })
    writeFileSync(join(h2, 'join-keys'), 'x')
    const r2 = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: okRelay(h2).f,
      home: h2,
    })
    expect(r2.json.ok).toBe(false)
    expect(readFileSync(join(h2, 'join-keys'), 'utf8')).toBe('x')
  })

  test('R3-3 a hand-quoted bridge.env is read the way the bridge reads it: the address kept for undo has no quotes', async () => {
    const { home } = await joinedToA()
    const text = readFileSync(join(home, 'bridge.env'), 'utf8').replace(
      'TALOS_APP_RELAY_URL=https://a.example.com',
      'export TALOS_APP_RELAY_URL="https://a.example.com"',
    )
    writeFileSync(join(home, 'bridge.env'), text)
    const b = okRelay(home)
    const r = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: b.f,
      home,
    })
    expect(r.json.ok).toBe(true)
    expect(envVar(home, 'TALOS_APP_RELAY_URL_PREV')).toBe('https://a.example.com')
    const undo = await run(['join', '--undo', '--json'], { home })
    expect(undo.json).toMatchObject({ ok: true, host: 'a.example.com' })
  })

  test('R3-4 undo checks bridge.key too before it writes a marker: an unreadable current key is an error said plainly, nothing written', async () => {
    const s = await replacedToB()
    const cur = JSON.parse(readFileSync(join(s.home, 'bridge.key'), 'utf8'))
    delete cur.pkcs8
    writeFileSync(join(s.home, 'bridge.key'), JSON.stringify(cur))
    const before = snapshot(s.home)
    const r = await run(['join', '--undo', '--json'], { home: s.home })
    expect(r.json).toEqual({
      ok: false,
      why: "Talos couldn't put the earlier server back. Quit and open Talos, then try again.",
    })
    expect(snapshot(s.home)).toEqual(before)
    expect(existsSync(join(s.home, 'join.swap'))).toBe(false)
  })

  test('R3-5 a candidate key is never dropped for its age, and goes only when the relay says used, expired or revoked (or a join for that host replaces it)', async () => {
    const { home } = await joinedToA()
    const lost = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], { fetch: lost, home })
    const old = new Date(Date.now() - 60 * 24 * 3600_000)
    utimesSync(candidateFile(home, 'b.example.com'), old, old)
    await run(['join', '--link', `https://c.example.com/join#c=${CODE}`, '--replace', '--json'], { fetch: lost, home })
    expect(existsSync(candidateFile(home, 'b.example.com'))).toBe(true) // sixty days old, still there
    // answers that leave the key alone: the relay might still take it
    for (const [reason, status] of [
      ['has_mac', 409],
      ['wrong_host', 400],
      ['invalid', 403],
    ] as const) {
      const f = fakeRelay(
        () => home,
        () => ({ ok: false, reason }),
        status,
      )
      await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], { fetch: f.f, home })
      expect(existsSync(candidateFile(home, 'b.example.com')), reason).toBe(true)
    }
    // answers that end the code
    for (const [reason, status] of [
      ['used', 409],
      ['expired', 410],
      ['revoked', 410],
    ] as const) {
      await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], {
        fetch: lost,
        home,
      }) // makes one again
      const f = fakeRelay(
        () => home,
        () => ({ ok: false, reason }),
        status,
      )
      await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], { fetch: f.f, home })
      expect(existsSync(candidateFile(home, 'b.example.com')), reason).toBe(false)
    }
    // and a join for that host that succeeds replaces it
    await run(['join', '--link', `https://c.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: okRelay(home).f,
      home,
    })
    expect(existsSync(candidateFile(home, 'c.example.com'))).toBe(false)
  })

  // ---- R4: where a private key may exist, one swap never loses another's undo, every check has a test ------------------------

  /** Runs `body` in a child process (a script of its own) so the test can watch the home folders from outside while it works. */
  const SCENARIO = (src: string) => `
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadEnv, paths } from '${src}/config.ts'
import { joinServer, undoJoin } from '${src}/join-cli.ts'
import { ensureBridgeKey, prepareRotation, commitRotation } from '${src}/keys.ts'
const base = process.argv[2]
const N = Number(process.argv[3])
const fetchOk = async (url: string) => new Response(url.includes('/bridge/join') ? JSON.stringify({ ok: true, fp: 'x' }) : '{}')
const initFor = (home: string) => async (url: string) => {
  const f = join(home, 'bridge.env')
  let kept: string[] = []
  try { kept = readFileSync(f, 'utf8').split('\\n').filter((l) => l && !l.startsWith('TALOS_APP_RELAY_URL=')) } catch {}
  writeFileSync(f, [...kept, 'TALOS_APP_RELAY_URL=' + url].join('\\n') + '\\n')
}
const invite = (h: string) => ({ origin: 'https://' + h, host: h, code: 'AbCdEfGhIjKlMnOpQrSt_-' })
for (let i = 0; i < N; i++) {
  const home = join(base, 'h' + i)
  mkdirSync(home, { recursive: true })
  const env = () => loadEnv({ TALOS_APP_HOME: home })
  const deps = { fetch: fetchOk as unknown as typeof fetch, init: initFor(home) }
  await joinServer(env(), invite('a.example.com'), deps) // a first join: a candidate, then bridge.key
  await joinServer(env(), invite('b.example.com'), deps, () => {}, true) // a replace: the old key kept aside, a candidate
  await undoJoin(env()) // an undo: the new key set aside, the kept one back
  await joinServer(env(), invite('c.example.com'), deps, () => {}, true) // and again, with undo state to hold
  const p = paths(home)
  await prepareRotation(p, 1) // a rotation
  commitRotation(p)
  const other = join(base, 'i' + i)
  mkdirSync(other, { recursive: true })
  await ensureBridgeKey(paths(other)) // init's first key
}
console.log('done')
`

  test(
    'R4-1 private-key bytes never exist under a name outside the denied ones: not during join, replace, undo, rotate or init (a poller from outside)',
    async () => {
      const base = tempHome()
      const script = join(base, 'scenario.ts')
      writeFileSync(script, SCENARIO(join(import.meta.dir, '..', 'src')))
      const allowed = new Set([
        'bridge.key',
        'bridge.key.next',
        'bridge.key.prev',
        'bridge.key.replaced',
        'bridge.key.undone',
        'join-keys', // a folder the guards, the OS sandbox and the media check deny whole
      ])
      const leaks = new Set<string>()
      let stagedSeen = 0
      let scans = 0
      const child = Bun.spawn([process.execPath, 'run', script, base, '40'], {
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, TMPDIR: base },
      })
      let done = false
      void child.exited.then(() => {
        done = true
      })
      const scan = () => {
        scans++
        for (const d of readdirSync(base)) {
          if (!/^[hi]\d+$/.test(d)) continue
          const home = join(base, d)
          let names: string[] = []
          try {
            names = readdirSync(home)
          } catch {
            continue
          }
          for (const n of names) {
            if (n === 'join-keys') {
              try {
                stagedSeen += readdirSync(join(home, n)).filter((f) => f.startsWith('.tmp-')).length
              } catch {}
              continue
            }
            if (allowed.has(n)) continue
            try {
              if (/"pkcs8"/.test(readFileSync(join(home, n), 'utf8'))) leaks.add(`${d}/${n}`)
            } catch {
              // gone already, or a folder
            }
          }
        }
      }
      while (!done) {
        scan()
        await new Promise((r) => setImmediate(r))
      }
      expect(await new Response(child.stderr).text()).toBe('')
      expect(await new Response(child.stdout).text()).toContain('done')
      expect([...leaks]).toEqual([])
      expect(scans).toBeGreaterThan(50) // the poller really ran alongside the work
      expect(stagedSeen).toBeGreaterThan(0) // and it could see a key being staged, in the denied folder
    },
    t(120_000),
  )

  test('init and rotate create join-keys (0700) when it is absent, and refuse a link, a file or any non-folder in its place, with nothing written through it', async () => {
    const home = tempHome()
    const p = paths(home)
    await ensureBridgeKey(p) // first-key creation makes the folder
    expect(statSync(join(home, 'join-keys')).mode & 0o777).toBe(0o700)
    expect(statSync(p.bridgeKey).mode & 0o777).toBe(0o600)
    expect(readdirSync(join(home, 'join-keys'))).toEqual([]) // nothing staged is left behind
    for (const plant of ['link', 'file'] as const) {
      const h = tempHome()
      const elsewhere = tempHome()
      if (plant === 'link') symlinkSync(elsewhere, join(h, 'join-keys'))
      else writeFileSync(join(h, 'join-keys'), 'x')
      const q = paths(h)
      await expect(ensureBridgeKey(q)).rejects.toThrow(/not a plain folder/) // init / first key
      expect(existsSync(q.bridgeKey)).toBe(false)
      await ensureBridgeKey(paths(home)) // a good home to rotate in, with the bad folder swapped in afterwards
      copyFileSync(p.bridgeKey, q.bridgeKey)
      await expect(prepareRotation(q, 1)).rejects.toThrow(/not a plain folder/) // rotate
      expect(existsSync(q.bridgeKeyNext)).toBe(false)
      expect(readdirSync(elsewhere)).toEqual([]) // nothing went through the link
    }
  })

  test('a key is never written over a link: bridge.key as a symlink is refused by writeKeyFile and by commitRotation, and the target is untouched', async () => {
    const home = tempHome()
    const elsewhere = tempHome()
    const target = join(elsewhere, 'target.key')
    writeFileSync(target, 'precious')
    symlinkSync(target, join(home, 'bridge.key'))
    expect(() => writeKeyFile(join(home, 'bridge.key'), { v: 1 })).toThrow(/is a link/)
    expect(readFileSync(target, 'utf8')).toBe('precious')
    const p = paths(home)
    writeKeyFile(p.bridgeKeyNext, { v: 1, pkcs8: 'x', public: 'y', key_id: 'z' })
    expect(() => commitRotation(p)).toThrow(/is a link/)
    expect(readFileSync(target, 'utf8')).toBe('precious')
    expect(readdirSync(join(home, 'join-keys'))).toEqual([]) // the staged copy of the refused write is gone too
  })

  test('rotate does not run while a join runs or its change is unfinished, and writes nothing then', async () => {
    const s = await replacedToB()
    const run2 = async () => {
      const out: string[] = []
      const err: string[] = []
      const code = await runCli(
        ['rotate'],
        {
          isTerminal: true,
          out: (l) => out.push(l),
          err: (l) => err.push(l),
          prompt: async () => '',
          sleep: async () => {},
          now: () => Date.now(),
        },
        { TALOS_APP_HOME: s.home },
        {},
      )
      return { code, text: [...out, ...err].join('\n') }
    }
    // a join is running (its lock is held)
    writeFileSync(join(s.home, 'join.lock'), 'someone.token\n')
    const before = snapshot(s.home)
    const busy = await run2()
    expect(busy.code).toBe(1)
    expect(busy.text).toContain('a join is running')
    expect(snapshot(s.home)).toEqual(before)
    rmSync(join(s.home, 'join.lock'))
    // a change that did not finish: a signed marker that bridge.env backs
    plantCandidate(s.home)
    await plantMarker(s.home, { id: s.swapId, old_key_id: s.idA, new_key_id: s.idB })
    const before2 = snapshot(s.home)
    const open = await run2()
    expect(open.code).toBe(1)
    expect(open.text).toContain("didn't finish")
    expect(snapshot(s.home)).toEqual(before2)
    expect(existsSync(join(s.home, 'bridge.key.next'))).toBe(false)
    expect(existsSync(join(s.home, 'join.lock'))).toBe(false) // the guard let go of its lock
  })

  test('R4-2 a kept key is stamped for the address it is kept with, so a change of server can always be rolled back, even after init moved the address', async () => {
    const { home, keyA } = await joinedToA() // key made for a.example.com, address a.example.com
    // `init --relay-url h2` later: the address moves, the key still says a.example.com
    const env0 = readFileSync(join(home, 'bridge.env'), 'utf8').replace(
      'https://a.example.com',
      'https://h2.example.com',
    )
    writeFileSync(join(home, 'bridge.env'), env0)
    const env = loadEnv({ TALOS_APP_HOME: home })
    const failing = {
      fetch: okRelay(home).f,
      init: async (url: string) => {
        const kept = readFileSync(join(home, 'bridge.env'), 'utf8')
          .split('\n')
          .filter((l) => l && !l.startsWith('TALOS_APP_RELAY_URL='))
        writeFileSync(join(home, 'bridge.env'), `${[...kept, `TALOS_APP_RELAY_URL=${url}`].join('\n')}\n`)
        throw new Error('disk full')
      },
    }
    const r = await joinServer(
      env,
      { origin: 'https://c.example.com', host: 'c.example.com', code: CODE },
      failing,
      () => {},
      true,
    )
    expect(r.ok).toBe(false)
    // rolled back (it was refused before): the old key and the h2 address are back, nothing half done
    // the same key, still stamped for the host it was made for
    expect(fields(home).public).toBe(JSON.parse(keyA).public)
    expect(fields(home).for_host).toBe('a.example.com')
    expect(readFileSync(join(home, 'bridge.env'), 'utf8')).toBe(env0)
    expect(existsSync(join(home, 'join.swap'))).toBe(false)
    expect(existsSync(join(home, 'bridge.key.replaced'))).toBe(false)
    // the retry works, and the kept key can be undone to h2
    const ok = await run(['join', '--link', `https://c.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: okRelay(home).f,
      home,
    })
    expect(ok.json.ok).toBe(true)
    // key A was only ever enrolled at a, so that is the host it is kept for, not the intermediate h2
    expect(fields(home, 'bridge.key.replaced').for_host).toBe('a.example.com')
    expect(fields(home, 'bridge.key.replaced').public).toBe(JSON.parse(keyA).public)
    const undo = await run(['join', '--undo', '--json'], { home })
    expect(undo.json.ok).toBe(false) // h2 never enrolled key A, so undo does not claim it did
    expect(JSON.parse(readFileSync(join(home, 'bridge.key'), 'utf8')).public).not.toBe(JSON.parse(keyA).public)
  })

  test('R4-2 an address in bridge.env that is not a URL stops a change of server before anything is written or sent', async () => {
    const { home } = await joinedToA()
    const text = readFileSync(join(home, 'bridge.env'), 'utf8').replace('https://a.example.com', 'not a url')
    writeFileSync(join(home, 'bridge.env'), text)
    const relay = okRelay(home)
    const before = snapshot(home)
    const r = await run(['join', '--link', `https://c.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: relay.f,
      home,
    })
    expect(r.json.ok).toBe(false)
    expect(relay.seen).toEqual([])
    expect(snapshot(home)).toEqual(before)
    expect(r.err.join('\n')).toContain('not a URL')
  })

  test("R4-3 a replace that fails after its swap began puts the previous swap's undo state back exactly: B stays undoable", async () => {
    const s = await replacedToB() // A -> B, undoable to A
    const envBefore = readFileSync(join(s.home, 'bridge.env'), 'utf8')
    const keyBBefore = readFileSync(join(s.home, 'bridge.key'), 'utf8')
    const replacedBefore = readFileSync(join(s.home, 'bridge.key.replaced'), 'utf8')
    const env = loadEnv({ TALOS_APP_HOME: s.home })
    let heldAside = false
    const failing = {
      fetch: okRelay(s.home).f,
      init: async (url: string) => {
        heldAside = readdirSync(join(s.home, 'join-keys')).some((n) => n.startsWith('kept-')) // the previous state is held, aside
        const kept = readFileSync(join(s.home, 'bridge.env'), 'utf8')
          .split('\n')
          .filter((l) => l && !l.startsWith('TALOS_APP_RELAY_URL='))
        writeFileSync(join(s.home, 'bridge.env'), `${[...kept, `TALOS_APP_RELAY_URL=${url}`].join('\n')}\n`)
        throw new Error('disk full')
      },
    }
    const r = await joinServer(
      env,
      { origin: 'https://c.example.com', host: 'c.example.com', code: CODE },
      failing,
      () => {},
      true,
    )
    expect(r.ok).toBe(false)
    expect(heldAside).toBe(true)
    // PREV, the swap id and the address: as they were (the lines may sit in another order)
    const lines = (f: string) => readFileSync(f, 'utf8').split('\n').filter(Boolean).sort()
    expect(lines(join(s.home, 'bridge.env'))).toEqual(envBefore.split('\n').filter(Boolean).sort())
    expect(readFileSync(join(s.home, 'bridge.key'), 'utf8')).toBe(keyBBefore)
    expect(readFileSync(join(s.home, 'bridge.key.replaced'), 'utf8')).toBe(replacedBefore) // byte for byte
    expect(readdirSync(join(s.home, 'join-keys')).filter((n) => n.startsWith('kept-'))).toEqual([])
    expect(existsSync(join(s.home, 'join.swap'))).toBe(false)
    // the promise holds: undo still takes this Mac back to A
    const undo = await run(['join', '--undo', '--json'], { home: s.home })
    expect(undo.json).toMatchObject({ ok: true, host: 'a.example.com' })
    expect(readFileSync(join(s.home, 'bridge.env'), 'utf8')).toBe(s.envA)
  })

  test("R4-3 once the new swap is saved the previous swap's undo state is dropped, and not before: undo goes back to B, not A", async () => {
    const s = await replacedToB()
    const c = await run(['join', '--link', `https://c.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: okRelay(s.home).f,
      home: s.home,
    })
    expect(c.json.ok).toBe(true)
    expect(readdirSync(join(s.home, 'join-keys')).filter((n) => n.startsWith('kept-'))).toEqual([])
    const undo = await run(['join', '--undo', '--json'], { home: s.home })
    expect(undo.json).toMatchObject({ ok: true, host: 'b.example.com' })
  })

  // Each check below is one the review showed could be removed with every other test still green. Each test fails with its check gone.

  test('check: bridge.env must back a marker (a validly signed marker whose swap id is not the one in bridge.env is ignored)', async () => {
    const s = await diedMidSwap()
    const text = readFileSync(join(s.home, 'bridge.env'), 'utf8').replace(s.swapId, 'a-later-swap-id')
    writeFileSync(join(s.home, 'bridge.env'), text) // the notes now belong to another swap
    const before = snapshot(s.home)
    const down = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    const r = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], {
      fetch: down,
      home: s.home,
    })
    expect(r.json.why).toBe("Can't reach that server. Check the link and your internet connection.")
    expect(snapshot(s.home)).toEqual(before) // not rolled back
    expect(fields(s.home).key_id).toBe(s.idB)
  })

  test('check: bridge.key.undone is never a trusted signer', async () => {
    const s = await replacedToB()
    plantCandidate(s.home)
    const other = tempHome()
    await ensureBridgeKey(paths(other))
    copyFileSync(join(other, 'bridge.key'), join(s.home, 'bridge.key.undone')) // a key that is in no trusted file but .undone
    await plantMarker(
      s.home,
      { id: s.swapId, old_key_id: s.idA, new_key_id: s.idB },
      { signWith: join(s.home, 'bridge.key.undone') },
    )
    const before = snapshot(s.home)
    const down = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    const r = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], {
      fetch: down,
      home: s.home,
    })
    expect(r.json.ok).toBe(false)
    expect(snapshot(s.home)).toEqual(before)
    expect(fields(s.home).key_id).toBe(s.idB)
  })

  test('check: the key folder must be a plain folder when a repair reads it (a linked join-keys makes a backed marker unusable, and nothing moves)', async () => {
    const s = await diedMidSwap()
    const moved = join(tempHome(), 'real-join-keys')
    renameSync(join(s.home, 'join-keys'), moved)
    symlinkSync(moved, join(s.home, 'join-keys'))
    const before = snapshot(s.home)
    const r = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], {
      fetch: okRelay(s.home).f,
      home: s.home,
    })
    // 'ignored': signed and backed, but not repairable here: the join stops with the app's sentence (not a repair, not a setup error)
    expect(r.json).toEqual({
      ok: false,
      need: 'discard_unfinished',
      why: "A change to this Mac's server didn't finish and can't be finished on its own. Open Talos to clear it.",
    })
    expect(snapshot(s.home)).toEqual(before)
    expect(fields(s.home).key_id).toBe(s.idB)
  })

  test('check: the key folder must still be a plain folder when the swap is made (a link put there during the join stops it before any write)', async () => {
    const { home } = await joinedToA()
    const keyBefore = readFileSync(join(home, 'bridge.key'), 'utf8')
    const moved = join(tempHome(), 'real-join-keys')
    const swapIn = (async (url: string) => {
      if (url.includes('/bridge/join')) {
        renameSync(join(home, 'join-keys'), moved) // after the candidate was made, before the swap
        symlinkSync(moved, join(home, 'join-keys'))
        return new Response(JSON.stringify({ ok: true, fp: 'x' }))
      }
      return new Response('{}')
    }) as unknown as typeof fetch
    const r = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: swapIn,
      home,
    })
    expect(r.json.ok).toBe(false)
    expect(r.err.join('\n')).toContain('changed under the join') // the swap's own check spoke, not a later write
    expect(readFileSync(join(home, 'bridge.key'), 'utf8')).toBe(keyBefore)
    expect(existsSync(join(home, 'join.swap'))).toBe(false) // nothing was written before it
    expect(readdirSync(moved).filter((n) => n.startsWith('.tmp-'))).toEqual([])
  })

  test('check: the kept key must be the right one before a rollback puts it back (wrong key id, wrong swap id, wrong host: each is refused)', async () => {
    const other = tempHome()
    await ensureBridgeKey(paths(other))
    const cases: Array<[string, (home: string, idA: string) => void]> = [
      ['another key', (home) => copyFileSync(join(other, 'bridge.key'), join(home, 'bridge.key.replaced'))],
      [
        'another swap',
        (home) => {
          const k = JSON.parse(readFileSync(join(home, 'bridge.key.replaced'), 'utf8'))
          writeFileSync(join(home, 'bridge.key.replaced'), JSON.stringify({ ...k, swap_id: 'some-other-swap' }))
        },
      ],
      [
        'another host',
        (home) => {
          const k = JSON.parse(readFileSync(join(home, 'bridge.key.replaced'), 'utf8'))
          writeFileSync(join(home, 'bridge.key.replaced'), JSON.stringify({ ...k, for_host: 'evil.example.net' }))
        },
      ],
    ]
    for (const [name, damage] of cases) {
      const s = await replacedToB()
      plantCandidate(s.home)
      damage(s.home, s.idA)
      await plantMarker(
        s.home,
        { id: s.swapId, old_key_id: s.idA, new_key_id: s.idB },
        { signWith: join(s.home, 'bridge.key.replaced') },
      ).catch(() => {})
      const before = snapshot(s.home)
      const r = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], {
        fetch: okRelay(s.home).f,
        home: s.home,
      })
      expect(r.json.ok, name).toBe(false)
      expect(snapshot(s.home), name).toEqual(before)
      expect(fields(s.home).key_id, name).toBe(s.idB) // bridge.key was not replaced by the damaged kept key
    }
  })

  test('check: the guards deny `talos-app join` to a session', () => {
    const cfg = buildGuardConfig({
      home: tempHome(),
      checkout: tempHome(),
      claudeHome: tempHome(),
      userHome: tempHome(),
    })
    expect(denyRules(cfg)).toContain('Bash(talos-app join:*)')
    expect(
      guardDecision({ tool_name: 'Bash', tool_input: { command: 'talos-app join --link x' } }, cfg)?.deny,
    ).toContain('talos-app join')
  })

  // ---- R5: a finished swap heals itself after a crash at any clean-up unlink; two more checks have a test; init during the wait ------

  /** A finished swap (phase `saved`) as a crash leaves it: the clean-up (kept file, candidate, marker) stopped after `unlinks` of its 3 steps. */
  async function crashedAfter(unlinks: 0 | 1 | 2 | 3) {
    const s = await replacedToB()
    plantCandidate(s.home)
    const kept = join(s.home, 'join-keys', `kept-${s.swapId}.key`)
    copyFileSync(join(s.home, 'bridge.key.replaced'), kept) // the previous swap's undo state, held until `saved`
    await plantMarker(s.home, { id: s.swapId, phase: 'saved', old_key_id: s.idA, new_key_id: s.idB })
    if (unlinks >= 1) rmSync(kept)
    if (unlinks >= 2) rmSync(candidateFile(s.home, 'b.example.com'))
    if (unlinks >= 3) rmSync(join(s.home, 'join.swap'))
    return s
  }
  const leftovers = (home: string) => ({
    marker: existsSync(join(home, 'join.swap')),
    candidate: existsSync(candidateFile(home, 'b.example.com')),
    kept: readdirSync(join(home, 'join-keys')).some((n) => n.startsWith('kept-')),
  })

  for (const unlinks of [0, 1, 2, 3] as const) {
    test(`R5-2 a crash after ${unlinks} of the 3 clean-up unlinks: the next join, undo and rotate all work, and nothing is lost`, async () => {
      // join: the saved server again
      const a = await crashedAfter(unlinks)
      const j = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], {
        fetch: okRelay(a.home).f,
        home: a.home,
      })
      expect(j.json.ok, 'join').toBe(true)
      expect(leftovers(a.home)).toEqual({ marker: false, candidate: false, kept: false })
      expect(fields(a.home).key_id).toBe(a.idB)
      // undo: goes back to A, and B's key is kept aside
      const b = await crashedAfter(unlinks)
      const u = await run(['join', '--undo', '--json'], { home: b.home })
      expect(u.json, 'undo').toMatchObject({ ok: true, host: 'a.example.com' })
      expect(fields(b.home).key_id).toBe(b.idA)
      expect(fields(b.home, 'bridge.key.undone').key_id).toBe(b.idB)
      expect(leftovers(b.home).marker).toBe(false)
      // rotate: allowed, and what it found is cleaned; the key, the notes and the kept key are untouched
      const c = await crashedAfter(unlinks)
      const release = await rotateGuard(paths(c.home))
      release()
      expect(leftovers(c.home)).toEqual({ marker: false, candidate: false, kept: false })
      expect(fields(c.home).key_id).toBe(c.idB)
      expect(fields(c.home, 'bridge.key.replaced').key_id).toBe(c.idA) // undo is still possible
      expect(envVar(c.home, 'TALOS_APP_RELAY_URL_PREV')).toBe('https://a.example.com')
      expect(existsSync(join(c.home, 'join.lock'))).toBe(false)
    })
  }

  test("R5-2 a finished swap's marker, bridge.key no longer the new key and nothing left to clean, is stale and goes; with leftovers it is not touched", async () => {
    const s = await crashedAfter(2) // only the marker is left
    const other = tempHome()
    await ensureBridgeKey(paths(other))
    copyFileSync(join(other, 'bridge.key'), join(s.home, 'bridge.key')) // bridge.key was changed since
    const r = await run(['join', '--undo', '--json'], { home: s.home })
    expect(existsSync(join(s.home, 'join.swap'))).toBe(false) // the leftover marker went
    expect(r.json.ok).toBe(true) // and the undo of the notes ran from the state (the changed key is set aside, not lost)
    expect(fields(s.home, 'bridge.key.undone').key_id).toBe(
      JSON.parse(readFileSync(join(other, 'bridge.key'), 'utf8')).key_id,
    )
    // with the candidate still there and bridge.key changed, it is not ours to clean up: nothing is touched
    const t = await crashedAfter(1)
    copyFileSync(join(other, 'bridge.key'), join(t.home, 'bridge.key'))
    const before = snapshot(t.home)
    const down = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    const r2 = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], {
      fetch: down,
      home: t.home,
    })
    expect(r2.json).toEqual({
      ok: false,
      need: 'discard_unfinished',
      why: "A change to this Mac's server didn't finish and can't be finished on its own. Open Talos to clear it.",
    })
    expect(snapshot(t.home)).toEqual(before)
  })

  test('R5-3 a rollback refuses a damaged copy of the previous undo state (wrong key id, wrong swap id) and puts nothing back', async () => {
    for (const damage of ['key_id', 'swap_id'] as const) {
      const s = await replacedToB() // A -> B, undoable; the next replace holds that state in a kept file
      const env = loadEnv({ TALOS_APP_HOME: s.home })
      let atCrash: Record<string, string> = {}
      const crashing = {
        fetch: okRelay(s.home).f,
        init: async () => {
          const f = readdirSync(join(s.home, 'join-keys')).find((n) => n.startsWith('kept-'))
          if (!f) throw new Error('no kept file')
          const k = JSON.parse(readFileSync(join(s.home, 'join-keys', f), 'utf8'))
          writeFileSync(join(s.home, 'join-keys', f), JSON.stringify({ ...k, [damage]: 'damaged' }))
          atCrash = snapshot(s.home)
          delete atCrash['join.lock'] // held now, let go after: not part of the comparison
          throw new Error('crash')
        },
      }
      const r = await joinServer(
        env,
        { origin: 'https://c.example.com', host: 'c.example.com', code: CODE },
        crashing,
        () => {},
        true,
      )
      expect(r.ok, damage).toBe(false)
      const after = snapshot(s.home)
      expect(after, damage).toEqual(atCrash) // the rollback did not run: marker, keys and notes are where the crash left them
      expect(existsSync(join(s.home, 'join.swap')), damage).toBe(true)
      expect(fields(s.home).key_id, damage).not.toBe(s.idB) // bridge.key was not put back from a doubtful copy
    }
  })

  test('R5-3 the key folder is checked again after a key is staged and before it moves: a link put there in between stops the write', () => {
    const home = tempHome()
    const p = paths(home)
    mkdirSync(join(home, 'join-keys'))
    const moved = join(tempHome(), 'moved')
    keyWriteTestSeam.afterStage = (dir) => {
      renameSync(dir, moved)
      symlinkSync(moved, dir)
    }
    try {
      expect(() => writeKeyFile(p.bridgeKey, { v: 1, pkcs8: 'x', public: 'y', key_id: 'z' })).toThrow(
        /not a plain folder/,
      )
    } finally {
      keyWriteTestSeam.afterStage = undefined
    }
    expect(existsSync(p.bridgeKey)).toBe(false)
  })

  test('R5-4 a first join decides again, after the server answered, whether a key exists: a key init made meanwhile is kept aside, not overwritten', async () => {
    const home = tempHome()
    let initKeyId = ''
    const racing = (async (url: string, init?: RequestInit) => {
      if (url.includes('/bridge/join')) {
        await ensureBridgeKey(paths(home)) // `init` runs while the server is answering
        initKeyId = fields(home).key_id as string
        return new Response(JSON.stringify({ ok: true, fp: 'x' }))
      }
      void init
      return new Response('{}')
    }) as unknown as typeof fetch
    const r = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], { fetch: racing, home })
    expect(r.json.ok).toBe(true)
    expect(initKeyId).not.toBe('')
    expect(fields(home, 'bridge.key.replaced').key_id).toBe(initKeyId) // init's key is kept
    expect(fields(home).key_id).not.toBe(initKeyId) // the key the server accepted is now bridge.key
    expect(fields(home).for_host).toBe('b.example.com')
    expect(existsSync(join(home, 'join.swap'))).toBe(false)
  })

  // ---- the app's three fixes ------------------------------------------------------------------------------------------------

  test('--link - reads the invite from stdin, so the code is never in argv', async () => {
    const home = tempHome()
    const relay = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
    const argv = ['join', '--link', '-', '--json']
    expect(argv.join(' ')).not.toContain(CODE)
    // one line, with the wrapping a chat adds, and more lines after it that are not read
    const r = await run(argv, {
      fetch: relay.f,
      home,
      stdin: `  “https://relay.example.com/join#c=${CODE}”.  \nignored second line\n`,
    })
    expect(r.json).toMatchObject({ ok: true, host: 'relay.example.com' })
    expect(relay.seen[0]?.body.code).toBe(CODE)
    // `--link <text>` still works
    const home2 = tempHome()
    const relay2 = okRelay(home2)
    const r2 = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], {
      fetch: relay2.f,
      home: home2,
    })
    expect(r2.json.ok).toBe(true)
  })

  test('--link - together with --host or --code is a usage error, and stdin is not read', async () => {
    for (const extra of [
      ['--host', 'relay.example.com'],
      ['--code', CODE],
    ]) {
      let read = false
      const home = tempHome()
      const out: string[] = []
      const code = await runCli(
        ['join', '--link', '-', ...extra, '--json'],
        {
          isTerminal: false,
          out: (l) => out.push(l),
          err: () => {},
          prompt: async () => '',
          sleep: async () => {},
          now: () => Date.now(),
        },
        { TALOS_APP_HOME: home },
        {
          join: {
            readStdin: async () => {
              read = true
              return ''
            },
          },
        },
      )
      expect(code).toBe(2)
      expect(JSON.parse(out[0] as string)).toEqual({
        ok: false,
        why: 'Give either the whole invite (--link) or a host and a code (--host and --code), not both.',
      })
      expect(read).toBe(false)
    }
  })

  test('--link - with an empty stdin, a blank line, or a line that is too long is "doesn\'t look like an invite", and nothing is written', async () => {
    for (const stdin of ['', '   \n', '\n\n', `https://relay.example.com/join#c=${CODE}${'a'.repeat(5000)}`]) {
      const home = tempHome()
      const r = await run(['join', '--link', '-', '--json'], { fetch: okRelay(home).f, home, stdin })
      expect(r.json, JSON.stringify(stdin.slice(0, 20))).toEqual({
        ok: false,
        why: "That doesn't look like a Talos invite link.",
      })
      expect(existsSync(join(home, 'bridge.env'))).toBe(false)
    }
  })

  test(
    '--link - through the real command: empty stdin answers the sentence and does not wait',
    async () => {
      const home = tempHome()
      const argv = [
        process.execPath,
        'run',
        join(import.meta.dir, '..', 'src', 'cli.ts'),
        'join',
        '--link',
        '-',
        '--json',
      ]
      const child = Bun.spawn(argv, {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        // the env of a bridge child is made in one place (the testkit), never by hand
        env: stripAgent(bridgeChildEnv(argv, { TALOS_APP_HOME: home, TALOS_TEST_ROOT: home }).env),
      })
      child.stdin.end() // an empty stdin
      const out = await new Response(child.stdout).text()
      await child.exited
      expect(JSON.parse(out.trim().split('\n').at(-1) as string)).toEqual({
        ok: false,
        why: "That doesn't look like a Talos invite link.",
      })
    },
    t(60_000),
  )

  // ---- stdin: the invite is the first LINE, and the read does not wait forever -------------------------------------------------

  /** A bridge child's env (made by bridgeChildEnv at the spawn) without what would make the CLI think it runs inside an agent session. */
  const stripAgent = (env: Record<string, string | undefined>) => {
    const out: Record<string, string | undefined> = { ...env }
    for (const k of Object.keys(out))
      if (k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_') || k === 'TALOS_APP_WORKER_NONCE') delete out[k]
    return out as Record<string, string>
  }
  const cliArgv = ['join', '--link', '-', '--json']

  test(
    '--link - returns after the first newline even when the pipe stays open',
    async () => {
      const home = tempHome()
      const argv = [process.execPath, 'run', join(import.meta.dir, '..', 'src', 'cli.ts'), ...cliArgv]
      const child = Bun.spawn(argv, {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        env: stripAgent(bridgeChildEnv(argv, { TALOS_APP_HOME: home, TALOS_TEST_ROOT: home }).env),
      })
      child.stdin.write('not-an-invite\n') // and the pipe is left open: the app has not closed it
      child.stdin.flush()
      const timedOut = Symbol('still waiting')
      const done = await Promise.race([child.exited, new Promise((r) => setTimeout(() => r(timedOut), 6000))]) // timing-ok: the point is that it does not wait for the pipe to close
      if (done === timedOut) child.kill()
      expect(done, 'the CLI went on waiting for stdin to close').not.toBe(timedOut)
      const out = await new Response(child.stdout).text()
      expect(JSON.parse(out.trim().split('\n').at(-1) as string)).toEqual({
        ok: false,
        why: "That doesn't look like a Talos invite link.",
      })
      child.stdin.end()
    },
    t(60_000),
  )

  test('--link - gives up with a plain sentence when no newline comes and the pipe stays open', async () => {
    const stream = new PassThrough()
    stream.write('https://relay.example.com/join#c=') // no newline, and nothing more is coming
    const r = await run(['join', '--link', '-', '--json'], { stream, stdinMs: 150 })
    expect(r.json).toEqual({ ok: false, why: "The invite didn't arrive in time. Try again." })
    expect(r.code).toBe(1)
    // and a line that arrives in time, with the pipe still open, is used
    const live = new PassThrough()
    live.write(`https://relay.example.com/join#c=${CODE}\n`)
    const home = tempHome()
    const ok = await run(['join', '--link', '-', '--json'], {
      stream: live,
      stdinMs: 5000,
      fetch: okRelay(home).f,
      home,
    })
    expect(ok.json.ok).toBe(true)
  })

  test('the first line of an invite is limited in UTF-8 bytes', async () => {
    const home = tempHome()
    const line = `https://relay.example.com/join#c=${CODE}${'\u3000'.repeat(1500)}\n`
    const stream = new PassThrough()
    stream.end(line)
    for (const input of [{ stdin: line }, { stream }]) {
      const result = await run(['join', '--link', '-', '--json'], { ...input, fetch: okRelay(home).f, home })
      expect(result.json.ok).toBe(false)
    }
  })

  test('the 4 KiB cap is for the first LINE: a short first line followed by a big chunk is still the invite (R2-5)', async () => {
    const home = tempHome()
    const r = await run(['join', '--link', '-', '--json'], {
      fetch: okRelay(home).f,
      home,
      stdin: `https://relay.example.com/join#c=${CODE}\n${'x'.repeat(9000)}`,
    })
    expect(r.json.ok).toBe(true)
    const stream = new PassThrough()
    stream.write(`https://relay.example.com/join#c=${CODE}\n${'x'.repeat(9000)}`) // one chunk, as a pipe delivers it
    const h2 = tempHome()
    const s = await run(['join', '--link', '-', '--json'], { stream, fetch: okRelay(h2).f, home: h2 })
    expect(s.json.ok).toBe(true)
  })

  test('a lock whose recorded pid is dead (SIGKILL) is taken over at once, not after five minutes', async () => {
    const dead = Bun.spawn([process.execPath, '-e', ''], { stdout: 'ignore', stderr: 'ignore' })
    await dead.exited
    const home = tempHome()
    writeFileSync(join(home, 'join.lock'), `${dead.pid}.0123456789abcdef\n`) // fresh: written just now by a process that is gone
    const relay = okRelay(home)
    const r = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], {
      fetch: relay.f,
      home,
    })
    expect(r.json.ok).toBe(true)
    expect(existsSync(join(home, 'join.lock'))).toBe(false) // taken, used and released (only our own token is released)
    // the same for --undo and rotate's guard
    const h2 = tempHome()
    writeFileSync(join(h2, 'join.lock'), `${dead.pid}.0123456789abcdef\n`)
    expect((await run(['join', '--undo', '--json'], { home: h2 })).json).toEqual({
      ok: false,
      why: 'There is nothing to undo.',
    })
    writeFileSync(join(h2, 'join.lock'), `${dead.pid}.0123456789abcdef\n`)
    const release = await rotateGuard(paths(h2))
    release()
  })

  test('a join can take over when the recorded holder and the live pid have different start times', () => {
    const p = paths(tempHome())
    const start = joinLockStartTime(process.pid)
    expect(start).toBeTruthy()
    const path = join(p.home, 'join.lock')
    const previous = start?.startsWith('linux:') ? start.replace(/:\d+$/, ':0') : 'utc:0'
    writeFileSync(path, `${process.pid}.0123456789abcdef${previous.startsWith('utc:') ? ':v2' : ''} ${previous}\n`)
    const lock = takeJoinLock(p)
    expect(lock?.held()).toBe(true)
    expect(readFileSync(path, 'utf8').trim().endsWith(` ${start}`)).toBe(true)
    expect(takeJoinLock(p)).toBeNull()
    lock?.release()
  })

  test('an unreadable start time leaves the live holder in possession', () => {
    const p = paths(tempHome())
    const start = joinLockStartTime(process.pid)
    const record = `${process.pid}.0123456789abcdef ${start?.slice(0, 6)}\n`
    const path = join(p.home, 'join.lock')
    writeFileSync(path, record)
    expect(takeJoinLock(p)).toBeNull()
    expect(readFileSync(path, 'utf8')).toBe(record)
  })

  test('a lock whose pid is alive (this process, another live process, or one of another user) is still held', async () => {
    const live = Bun.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore' })
    try {
      for (const pid of [process.pid, live.pid, 1]) {
        // pid 1 is alive and, for a user that is not root, not ours to signal (EPERM): still a holder
        const home = tempHome()
        writeFileSync(join(home, 'join.lock'), `${pid}.0123456789abcdef\n`)
        let called = false
        const f = (async () => {
          called = true
          return new Response('{}')
        }) as unknown as typeof fetch
        const r = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], {
          fetch: f,
          home,
        })
        expect(r.json, `pid ${pid}`).toEqual({
          ok: false,
          why: 'Another join is already running. Wait a moment and try again.',
        })
        expect(called).toBe(false)
        expect(readFileSync(join(home, 'join.lock'), 'utf8')).toBe(`${pid}.0123456789abcdef\n`) // not removed
      }
    } finally {
      live.kill()
    }
  })

  test('a lock that names no pid is judged by its age, as before', async () => {
    const home = tempHome()
    writeFileSync(join(home, 'join.lock'), 'not-a-pid\n')
    const f = okRelay(home).f
    expect(
      (await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], { fetch: f, home })).json
        .why,
    ).toBe('Another join is already running. Wait a moment and try again.')
    const old = new Date(Date.now() - 10 * 60_000)
    utimesSync(join(home, 'join.lock'), old, old)
    expect(
      (await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], { fetch: f, home })).json.ok,
    ).toBe(true)
  })

  /** A signed, backed change that cannot be put right: the key in bridge.key is none of the marker's keys (it was rotated since). */
  async function unrepairable() {
    const s = await replacedToB()
    plantCandidate(s.home)
    await plantMarker(s.home, { id: s.swapId, old_key_id: s.idA, new_key_id: s.idB })
    const other = tempHome()
    await ensureBridgeKey(paths(other))
    copyFileSync(join(other, 'bridge.key'), join(s.home, 'bridge.key')) // the current key, which works at the current server B
    return { ...s, currentKeyId: JSON.parse(readFileSync(join(other, 'bridge.key'), 'utf8')).key_id as string }
  }
  const STUCK = {
    ok: false,
    need: 'discard_unfinished',
    why: "A change to this Mac's server didn't finish and can't be finished on its own. Open Talos to clear it.",
  }

  test('an unsigned marker and a stale signed one do NOT block a join (only a signed, backed one that cannot be put right does)', async () => {
    const { home } = await joinedToA()
    writeFileSync(join(home, 'join.swap'), swapMarker({ id: 'x', prev_url: null }))
    expect(
      (
        await run(['join', '--link', `https://a.example.com/join#c=${CODE}`, '--json'], {
          fetch: okRelay(home).f,
          home,
        })
      ).json.ok,
    ).toBe(true)
    const s = await replacedToB()
    plantCandidate(s.home)
    await plantMarker(s.home, { id: 'a-swap-bridge-env-no-longer-names', old_key_id: s.idA, new_key_id: s.idB }) // signed, not backed: a leftover
    expect(
      (
        await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], {
          fetch: okRelay(s.home).f,
          home: s.home,
        })
      ).json.ok,
    ).toBe(true)
  })

  test('a signed, backed marker that cannot be put right: join and --undo both answer need discard_unfinished with a sentence the app can show', async () => {
    const s = await unrepairable()
    const before = snapshot(s.home)
    const j = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], {
      fetch: okRelay(s.home).f,
      home: s.home,
    })
    expect(j.json).toEqual(STUCK)
    const u = await run(['join', '--undo', '--json'], { home: s.home })
    expect(u.json).toEqual(STUCK)
    expect(snapshot(s.home)).toEqual(before)
  })

  test('--discard-unfinished moves the marker aside (not deleted) when a signed request with the CURRENT key to the CURRENT server works, and then a join works', async () => {
    const s = await unrepairable()
    const marker = readFileSync(join(s.home, 'join.swap'), 'utf8')
    const relay = okRelay(s.home)
    const r = await run(['join', '--discard-unfinished', '--json'], { fetch: relay.f, home: s.home })
    expect(r.json).toMatchObject({ ok: true, host: 'b.example.com' })
    expect(relay.digests).toHaveLength(1) // one signed request ...
    expect(relay.digests[0]?.url).toContain('https://b.example.com/') // ... to the current server ...
    expect(relay.digests[0]?.authorization).toContain(s.currentKeyId) // ... with the current key
    expect(existsSync(join(s.home, 'join.swap'))).toBe(false)
    const aside = readdirSync(join(s.home, 'join-keys')).filter((n) => n.startsWith('join.swap.discarded-'))
    expect(aside).toHaveLength(1)
    expect(readFileSync(join(s.home, 'join-keys', aside[0] as string), 'utf8')).toBe(marker) // moved, not deleted, into the folder the guards deny whole
    expect(readdirSync(s.home).some((n) => n.startsWith('join.swap.discarded-'))).toBe(false)
    // and a join works now
    const j = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], {
      fetch: okRelay(s.home).f,
      home: s.home,
    })
    expect(j.json.ok).toBe(true)
  })

  test('--discard-unfinished refuses, and changes nothing, when the current state does not work (the server refuses the key, is unreachable, or none is set)', async () => {
    const plain =
      "This Mac can't reach its current server with its current key, so the unfinished change was left as it is."
    for (const how of ['refused', 'unreachable', 'no address'] as const) {
      const s = await unrepairable()
      if (how === 'no address') {
        const text = readFileSync(join(s.home, 'bridge.env'), 'utf8')
          .split('\n')
          .filter((l) => !l.startsWith('TALOS_APP_RELAY_URL='))
          .join('\n')
        writeFileSync(join(s.home, 'bridge.env'), text) // an address nothing backs any more: the marker is then stale, so rebuild a backed one
        await plantMarker(s.home, { id: s.swapId, old_key_id: s.idA, new_key_id: s.idB })
      }
      const f =
        how === 'refused'
          ? fakeRelay(
              () => s.home,
              () => ({ ok: true }),
              200,
              401,
            ).f
          : ((async () => {
              throw new TypeError('fetch failed')
            }) as unknown as typeof fetch)
      const before = snapshot(s.home)
      const r = await run(['join', '--discard-unfinished', '--json'], { fetch: f, home: s.home })
      expect(r.json, how).toEqual({ ok: false, why: plain })
      expect(r.code, how).toBe(1)
      expect(snapshot(s.home), how).toEqual(before)
      expect(
        readdirSync(join(s.home, 'join-keys')).some((n) => n.startsWith('join.swap.discarded-')),
        how,
      ).toBe(false)
    }
  })

  test('--discard-unfinished puts right what can be put right (it does not discard that), and says so when there is nothing to clear', async () => {
    const s = await replacedToB()
    plantCandidate(s.home)
    await plantMarker(s.home, { id: s.swapId, old_key_id: s.idA, new_key_id: s.idB }) // a swap that died: repairable
    const r = await run(['join', '--discard-unfinished', '--json'], { fetch: okRelay(s.home).f, home: s.home })
    expect(r.json.ok).toBe(true)
    expect(readdirSync(join(s.home, 'join-keys')).some((n) => n.startsWith('join.swap.discarded-'))).toBe(false)
    expect(fields(s.home).key_id).toBe(s.idA) // rolled back, as a join would have
    const none = await run(['join', '--discard-unfinished', '--json'], { fetch: okRelay(s.home).f, home: s.home })
    expect(none.json).toEqual({ ok: false, why: 'There is no unfinished change to clear.' })
  })

  test('--discard-unfinished stands alone, and an agent session cannot run it', async () => {
    for (const extra of [['--undo'], ['--replace'], ['--link', 'x'], ['--host', 'h'], ['--code', CODE]]) {
      const r = await run(['join', '--discard-unfinished', ...extra, '--json'])
      expect(r.code).toBe(2)
      expect(r.json.why).toBe('--discard-unfinished stands alone: no invite, no --replace and no --undo.')
    }
    const agent = await run(['join', '--discard-unfinished', '--json'], { env: { CLAUDECODE: '1' } })
    expect(agent.json).toEqual({
      ok: false,
      why: 'Joining a server is done in the Talos app, not from an agent session.',
    })
    const cfg = buildGuardConfig({
      home: tempHome(),
      checkout: tempHome(),
      claudeHome: tempHome(),
      userHome: tempHome(),
    })
    const d = guardDecision(
      { tool_name: 'Bash', tool_input: { command: 'talos-app join --discard-unfinished --json' } },
      cfg,
    )
    expect(d?.deny).toContain('talos-app join')
  })

  // ---- the dead end, closed in every path: a marker nothing can verify is answered with need discard_unfinished, and discard clears it

  /** A marker WE signed that bridge.env does not back (stale), and then a rotation: its signer is in neither bridge.key nor bridge.key.replaced. */
  async function staleThenRotated() {
    const a = await joinedToA()
    await plantMarker(
      a.home,
      { id: 'an-old-swap', old_key_id: 'x', new_key_id: 'y' },
      { signWith: join(a.home, 'bridge.key') },
    )
    const p = paths(a.home)
    await prepareRotation(p, 1)
    commitRotation(p) // bridge.key is a new key now; the marker's signer is in no trusted file
    return a
  }
  const needDiscard = {
    ok: false,
    need: 'discard_unfinished',
    why: "A change to this Mac's server didn't finish and can't be finished on its own. Open Talos to clear it.",
  }

  test('an unsigned marker answers need discard_unfinished to --replace and to --undo (it is not a dead end), and writes nothing', async () => {
    const { home } = await joinedToA()
    writeFileSync(join(home, 'join.swap'), swapMarker({ id: 'planted' }))
    const before = snapshot(home)
    const down = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    const r = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: okRelay(home).f,
      home,
    })
    expect(r.json).toEqual(needDiscard)
    expect(snapshot(home)).toEqual(before)
    const s = await replacedToB()
    writeFileSync(join(s.home, 'join.swap'), swapMarker({ id: 'planted' }))
    const before2 = snapshot(s.home)
    const u = await run(['join', '--undo', '--json'], { home: s.home })
    expect(u.json).toEqual(needDiscard)
    expect(snapshot(s.home)).toEqual(before2)
    void down
  })

  test('a stale marker of ours followed by a rotation is the same: --replace and --undo say need discard_unfinished', async () => {
    const a = await staleThenRotated()
    const r = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: okRelay(a.home).f,
      home: a.home,
    })
    expect(r.json).toEqual(needDiscard)
    const s = await replacedToB()
    await plantMarker(
      s.home,
      { id: 'an-old-swap', old_key_id: 'x', new_key_id: 'y' },
      { signWith: join(s.home, 'bridge.key') },
    )
    copyFileSync(join(s.home, 'bridge.key.replaced'), join(s.home, 'bridge.key.replaced.copy')) // (the kept key is still there: the undo is real)
    rmSync(join(s.home, 'bridge.key.replaced.copy'))
    const p = paths(s.home)
    await prepareRotation(p, 1)
    commitRotation(p) // the signer (bridge.key before the rotation) is now in no trusted file, but the undo state is intact
    const u = await run(['join', '--undo', '--json'], { home: s.home })
    expect(u.json).toEqual(needDiscard)
  })

  test('--discard-unfinished clears an unsigned marker and a stale-then-rotated one (neither can be verified, so no server is asked), and then the join works', async () => {
    // unsigned
    const a = await joinedToA()
    writeFileSync(join(a.home, 'join.swap'), swapMarker({ id: 'planted' }))
    const relay = okRelay(a.home)
    const d = await run(['join', '--discard-unfinished', '--json'], { fetch: relay.f, home: a.home })
    expect(d.json).toMatchObject({ ok: true, host: 'a.example.com' })
    expect(relay.digests).toHaveLength(0) // an unsigned marker is never acted on: no proof, no server (R2-1)
    expect(existsSync(join(a.home, 'join.swap'))).toBe(false)
    expect(
      readdirSync(a.home)
        .filter((n) => n.startsWith('join.swap.discarded-'))
        .concat(readdirSync(join(a.home, 'join-keys')).filter((n) => n.startsWith('join.swap.discarded-'))),
    ).toHaveLength(1)
    const j = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: okRelay(a.home).f,
      home: a.home,
    })
    expect(j.json.ok).toBe(true)
    // stale, then rotated
    const b = await staleThenRotated()
    const d2 = await run(['join', '--discard-unfinished', '--json'], { fetch: okRelay(b.home).f, home: b.home })
    expect(d2.json).toMatchObject({ ok: true })
    const j2 = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: okRelay(b.home).f,
      home: b.home,
    })
    expect(j2.json.ok).toBe(true)
  })

  test('--discard-unfinished moves an unverifiable marker aside with NO round trip: an unreachable or refusing server does not keep it (R2-1)', async () => {
    for (const how of ['unreachable', 'refused'] as const) {
      const a = await joinedToA()
      writeFileSync(join(a.home, 'join.swap'), swapMarker({ id: 'planted' })) // unsigned: never acted on, so nothing to prove
      let calls = 0
      const f = (async () => {
        calls++
        if (how === 'unreachable') throw new TypeError('fetch failed')
        return new Response('{}', { status: 401 })
      }) as unknown as typeof fetch
      const r = await run(['join', '--discard-unfinished', '--json'], { fetch: f, home: a.home })
      expect(r.json, how).toMatchObject({ ok: true, host: 'a.example.com' })
      expect(calls, how).toBe(0)
      expect(existsSync(join(a.home, 'join.swap')), how).toBe(false)
      expect(
        readdirSync(join(a.home, 'join-keys')).filter((n) => n.startsWith('join.swap.discarded-')),
        how,
      ).toHaveLength(1)
    }
  })

  test('--discard-unfinished still needs the signed request for a SIGNED, backed marker, even though an unsigned one does not (R2-1)', async () => {
    const s = await unrepairable()
    const before = snapshot(s.home)
    const down = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    const r = await run(['join', '--discard-unfinished', '--json'], { fetch: down, home: s.home })
    expect(r.json.ok).toBe(false)
    expect(snapshot(s.home)).toEqual(before)
  })

  // ---- an unverifiable marker NEVER drives a key or address change: discard only moves it aside (join-keys/join.swap.discarded-*) ----------

  /** A fetch that fails, and counts. */
  const down = (calls: { n: number } = { n: 0 }) =>
    (async () => {
      calls.n++
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
  /** okRelay that counts every request it gets. */
  const counting = (home: string) => {
    const r = okRelay(home)
    const calls = { n: 0 }
    return {
      calls,
      f: (async (...a: Parameters<typeof fetch>) => {
        calls.n++
        return r.f(...a)
      }) as typeof fetch,
    }
  }
  const keyIdIn = (home: string, name: string) => JSON.parse(readFileSync(join(home, name), 'utf8')).key_id as string
  const urlIn = (home: string) => envVar(home, 'TALOS_APP_RELAY_URL')
  const setUrl = (home: string, url: string) =>
    writeFileSync(
      join(home, 'bridge.env'),
      readFileSync(join(home, 'bridge.env'), 'utf8').replace(/TALOS_APP_RELAY_URL=\S+/, `TALOS_APP_RELAY_URL=${url}`),
    )
  /** The ways a marker ends up unverifiable. */
  const BREAKS = ['truncated', 'flipped', 'changed', 'renamed'] as const
  type Break = (typeof BREAKS)[number]
  /** Breaks the marker in `home` (a signed one for the swap in the notes); a renamed home returns its new place. */
  async function breakMarker(home: string, how: Break, s: { swapId: string; idA: string; idB: string }) {
    await plantMarker(home, { id: s.swapId, old_key_id: s.idA, new_key_id: s.idB })
    if (how === 'truncated') writeFileSync(join(home, 'join.swap'), '')
    if (how === 'flipped') {
      const m = JSON.parse(readFileSync(join(home, 'join.swap'), 'utf8'))
      m.sig = `${m.sig[0] === 'A' ? 'B' : 'A'}${m.sig.slice(1)}`
      writeFileSync(join(home, 'join.swap'), JSON.stringify(m))
    }
    if (how === 'changed') {
      const m = JSON.parse(readFileSync(join(home, 'join.swap'), 'utf8'))
      m.phase = 'saved'
      writeFileSync(join(home, 'join.swap'), JSON.stringify(m))
    }
    if (how === 'renamed') {
      const moved = `${home}-moved`
      renameSync(home, moved)
      return moved
    }
    return home
  }
  const discard = (home: string, f: typeof fetch) => run(['join', '--discard-unfinished', '--json'], { fetch: f, home })
  const gone = (home: string) =>
    readdirSync(join(home, 'join-keys')).filter((n) => n.startsWith('join.swap.discarded-'))
  const keptLeft = (home: string) =>
    existsSync(join(home, 'join-keys')) ? readdirSync(join(home, 'join-keys')).filter((n) => n.startsWith('kept-')) : []
  const NEED_UNDO = {
    ok: false,
    need: 'undo',
    why: "This Mac's key and its server don't match after an unfinished change. Undo the last server change to put the earlier one back.",
  }

  /** A swap in flight: `join B --replace` moved the key (B) but not the address (A). Notes and the kept key (A) are in place. */
  async function inFlight() {
    const s = await replacedToB()
    setUrl(s.home, 'https://a.example.com')
    return s
  }
  /** P4: --undo died after bridge.key got the kept key back (A) but before bridge.env was rewritten; bridge.key.undone holds B. */
  async function undoDiedAfterKey() {
    const s = await replacedToB()
    copyFileSync(join(s.home, 'bridge.key'), join(s.home, 'bridge.key.undone')) // B, set aside by the undo
    copyFileSync(join(s.home, 'bridge.key.replaced'), join(s.home, 'bridge.key')) // A, put back
    return s
  }

  test('R5: a swap in flight (key B, address A) with an unverifiable marker: discard moves it aside and changes NOTHING else, no fetch; it says need undo, and --undo restores the pair', async () => {
    for (const how of BREAKS)
      for (const net of ['down', 'up'] as const) {
        const s = await inFlight()
        const home = await breakMarker(s.home, how, s)
        const calls = { n: 0 }
        const up = counting(home)
        const r = await discard(home, net === 'down' ? down(calls) : up.f)
        const label = `${how} ${net}`
        expect(r.json, label).toEqual(NEED_UNDO)
        expect(calls.n + up.calls.n, label).toBe(0)
        expect(keyIdIn(home, 'bridge.key'), label).toBe(s.idB) // unchanged
        expect(urlIn(home), label).toBe('https://a.example.com')
        expect(keyIdIn(home, 'bridge.key.replaced'), label).toBe(s.idA)
        expect(existsSync(join(home, 'bridge.key.undone')), label).toBe(false)
        expect(existsSync(join(home, 'join.swap')), label).toBe(false)
        expect(gone(home), label).toHaveLength(1) // moved aside, not deleted
        // the owner's explicit --undo puts the consistent pair back
        const u = await run(['join', '--undo', '--json'], { fetch: down(calls), home })
        expect(u.json, label).toMatchObject({ ok: true, host: 'a.example.com' })
        expect(keyIdIn(home, 'bridge.key'), label).toBe(s.idA)
        expect(urlIn(home), label).toBe('https://a.example.com')
        expect(keyIdIn(home, 'bridge.key.undone'), label).toBe(s.idB)
      }
  })

  test('R5: the same swap in flight: a plain --undo, join A and join B --replace answer need discard_unfinished and change nothing; then discard, then --undo', async () => {
    const s = await inFlight()
    writeFileSync(join(s.home, 'join.swap'), '')
    const before = snapshot(s.home)
    const calls = { n: 0 }
    const f = down(calls)
    for (const args of [
      ['join', '--undo', '--json'],
      ['join', '--link', `https://a.example.com/join#c=${CODE}`, '--json'],
      ['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'],
    ])
      expect((await run(args, { fetch: f, home: s.home })).json).toEqual(needDiscard)
    expect(calls.n).toBe(0)
    expect(snapshot(s.home)).toEqual(before)
    expect((await discard(s.home, f)).json).toEqual(NEED_UNDO)
    expect((await run(['join', '--undo', '--json'], { fetch: f, home: s.home })).json).toMatchObject({ ok: true })
    expect(calls.n).toBe(0)
  })

  test('R5-1: init --relay-url on a FINISHED replace (key B, address b2) plus a planted marker: discard leaves key, address, kept key and undone alone, with 0 fetches', async () => {
    const s = await replacedToB()
    setUrl(s.home, 'https://b2.example.com')
    writeFileSync(join(s.home, 'join.swap'), '{"kind":"join","truncated')
    const before = {
      key: readFileSync(join(s.home, 'bridge.key'), 'utf8'),
      replaced: readFileSync(join(s.home, 'bridge.key.replaced'), 'utf8'),
      env: readFileSync(join(s.home, 'bridge.env'), 'utf8'),
    }
    const calls = { n: 0 }
    expect((await discard(s.home, down(calls))).json).toEqual(NEED_UNDO)
    expect(calls.n).toBe(0)
    expect(readFileSync(join(s.home, 'bridge.key'), 'utf8')).toBe(before.key)
    expect(readFileSync(join(s.home, 'bridge.key.replaced'), 'utf8')).toBe(before.replaced)
    expect(readFileSync(join(s.home, 'bridge.env'), 'utf8')).toBe(before.env)
    expect(existsSync(join(s.home, 'bridge.key.undone'))).toBe(false)
    expect(keptLeft(s.home)).toEqual([])
    expect(gone(s.home)).toHaveLength(1)
  })

  test('R5-4: a mismatched pair with no notes (init --relay-url on a joined Mac) plus a planted marker: the marker goes aside, nothing else moves, and the answer is need rejoin', async () => {
    const a = await joinedToA()
    setUrl(a.home, 'https://c.example.com')
    writeFileSync(join(a.home, 'join.swap'), '{"kind":"join","truncated')
    const before = {
      key: readFileSync(join(a.home, 'bridge.key'), 'utf8'),
      env: readFileSync(join(a.home, 'bridge.env'), 'utf8'),
    }
    const up = counting(a.home)
    const r = await discard(a.home, up.f)
    expect(r.json).toEqual({
      ok: false,
      need: 'rejoin',
      why: "This Mac's key belongs to a.example.com but it points at c.example.com. Join again with an invite from the server you want.",
    })
    expect(up.calls.n).toBe(0)
    expect(readFileSync(join(a.home, 'bridge.key'), 'utf8')).toBe(before.key)
    expect(readFileSync(join(a.home, 'bridge.env'), 'utf8')).toBe(before.env)
    expect(existsSync(join(a.home, 'join.swap'))).toBe(false)
    expect(gone(a.home)).toHaveLength(1)
    // asked again (nothing is in the way any more): no marker, nothing to clear
    expect((await discard(a.home, up.f)).json).toEqual({ ok: false, why: 'There is no unfinished change to clear.' })
  })

  test('R5-2: a stray join-keys/kept-* is history: a finished replace plus a planted marker clears with 0 fetches, no kept file is made, and an older .undone is not overwritten', async () => {
    const s = await replacedToB()
    copyFileSync(join(s.home, 'bridge.key.replaced'), join(s.home, 'bridge.key.undone')) // an older undone key (A)
    mkdirSync(join(s.home, 'join-keys'), { recursive: true })
    writeFileSync(join(s.home, 'join-keys', 'kept-stray.key'), '{}')
    writeFileSync(join(s.home, 'join.swap'), '{"kind":"join","truncated')
    const before = {
      key: readFileSync(join(s.home, 'bridge.key'), 'utf8'),
      undone: readFileSync(join(s.home, 'bridge.key.undone'), 'utf8'),
      env: readFileSync(join(s.home, 'bridge.env'), 'utf8'),
    }
    const calls = { n: 0 }
    const r = await discard(s.home, down(calls))
    expect(r.json).toMatchObject({ ok: true, host: 'b.example.com' })
    expect(calls.n).toBe(0)
    expect(readFileSync(join(s.home, 'bridge.key'), 'utf8')).toBe(before.key)
    expect(readFileSync(join(s.home, 'bridge.key.undone'), 'utf8')).toBe(before.undone)
    expect(readFileSync(join(s.home, 'bridge.env'), 'utf8')).toBe(before.env)
    expect(keptLeft(s.home)).toEqual(['kept-stray.key']) // nothing made by the discard
    // and the dead end of a stray kept file is not back: another planted marker clears the same way
    writeFileSync(join(s.home, 'join.swap'), '')
    expect((await discard(s.home, down(calls))).json).toMatchObject({ ok: true })
  })

  test('R5-2: a successful join sweeps stray kept-* files (their swap is saved; nothing needs them)', async () => {
    const a = await joinedToA()
    mkdirSync(join(a.home, 'join-keys'), { recursive: true })
    writeFileSync(join(a.home, 'join-keys', 'kept-stray.key'), '{}')
    const r = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: okRelay(a.home).f,
      home: a.home,
    })
    expect(r.json.ok).toBe(true)
    expect(keptLeft(a.home)).toEqual([])
  })

  test('R5/P4: the key A is back, the address still B, undone B, an unverifiable marker: discard moves it aside, changes nothing, says need undo; --undo finishes it and B stays', async () => {
    for (const how of BREAKS) {
      const s = await undoDiedAfterKey()
      const home = await breakMarker(s.home, how, s)
      const calls = { n: 0 }
      const r = await discard(home, down(calls))
      expect(r.json, how).toEqual(NEED_UNDO)
      expect(calls.n, how).toBe(0)
      expect(keyIdIn(home, 'bridge.key'), how).toBe(s.idA)
      expect(urlIn(home), how).toBe('https://b.example.com')
      expect(keyIdIn(home, 'bridge.key.undone'), how).toBe(s.idB)
      const u = await run(['join', '--undo', '--json'], { fetch: down(calls), home })
      expect(u.json, how).toMatchObject({ ok: true, host: 'a.example.com' })
      expect(calls.n, how).toBe(0)
      expect(keyIdIn(home, 'bridge.key'), how).toBe(s.idA)
      expect(urlIn(home), how).toBe('https://a.example.com')
      expect(keyIdIn(home, 'bridge.key.undone'), how).toBe(s.idB)
      expect(existsSync(join(home, 'bridge.key.replaced')), how).toBe(false)
    }
  })

  test('R5/P4: the same where the key in use carries no for_host (the hosts cannot disagree): the kept key being the key in use still says need undo, and nothing moves', async () => {
    const s = await undoDiedAfterKey()
    const k = JSON.parse(readFileSync(join(s.home, 'bridge.key'), 'utf8'))
    k.for_host = undefined
    writeFileSync(join(s.home, 'bridge.key'), JSON.stringify(k))
    writeFileSync(join(s.home, 'join.swap'), '')
    const calls = { n: 0 }
    const r = await discard(s.home, down(calls))
    expect(r.json).toEqual(NEED_UNDO)
    expect(calls.n).toBe(0)
    expect(urlIn(s.home)).toBe('https://b.example.com')
    expect(keyIdIn(s.home, 'bridge.key.undone')).toBe(s.idB)
  })

  test('R4-3: --undo from P4 with NO marker finishes the undo (address back to A, notes gone), and never writes A over bridge.key.undone (B)', async () => {
    const s = await undoDiedAfterKey()
    const calls = { n: 0 }
    const u = await run(['join', '--undo', '--json'], { fetch: down(calls), home: s.home })
    expect(u.json).toMatchObject({ ok: true, host: 'a.example.com' })
    expect(calls.n).toBe(0)
    expect(keyIdIn(s.home, 'bridge.key')).toBe(s.idA)
    expect(keyIdIn(s.home, 'bridge.key.undone')).toBe(s.idB)
    expect(urlIn(s.home)).toBe('https://a.example.com')
    expect(existsSync(join(s.home, 'bridge.key.replaced'))).toBe(false)
    expect(existsSync(join(s.home, 'join.swap'))).toBe(false)
  })

  test('R5-5: --undo refuses a kept key that was made for another address than the one it would restore, and changes nothing', async () => {
    const s = await replacedToB()
    const k = JSON.parse(readFileSync(join(s.home, 'bridge.key.replaced'), 'utf8'))
    writeFileSync(join(s.home, 'bridge.key.replaced'), JSON.stringify({ ...k, for_host: 'elsewhere.example.com' }))
    const before = {
      key: readFileSync(join(s.home, 'bridge.key'), 'utf8'),
      env: readFileSync(join(s.home, 'bridge.env'), 'utf8'),
    }
    const u = await run(['join', '--undo', '--json'], { home: s.home })
    expect(u.json.ok).toBe(false)
    expect(readFileSync(join(s.home, 'bridge.key'), 'utf8')).toBe(before.key)
    expect(readFileSync(join(s.home, 'bridge.env'), 'utf8')).toBe(before.env)
    expect(existsSync(join(s.home, 'bridge.key.undone'))).toBe(false)
  })

  test('R5-5: a lock taken over while the server is asked: the marker is not moved (the held check right before the move)', async () => {
    const s = await unrepairable()
    const inner = okRelay(s.home)
    const stealing = (async (...a: Parameters<typeof fetch>) => {
      writeFileSync(join(s.home, 'join.lock'), 'someone-else.token\n') // another process took the lock while we waited for the server
      return inner.f(...a)
    }) as typeof fetch
    const r = await discard(s.home, stealing)
    expect(r.json.ok).toBe(false)
    expect(existsSync(join(s.home, 'join.swap'))).toBe(true)
    expect(gone(s.home)).toHaveLength(0)
  })

  test('R5-6: the key folder is checked BEFORE the marker is moved: a join-keys that is not a plain folder leaves the marker where it is', async () => {
    const a = await joinedToA()
    writeFileSync(join(a.home, 'join.swap'), '{"kind":"join","truncated')
    rmSync(join(a.home, 'join-keys'), { recursive: true, force: true })
    writeFileSync(join(a.home, 'join-keys'), 'not a folder')
    const r = await discard(a.home, down())
    expect(r.json.ok).toBe(false)
    expect(readFileSync(join(a.home, 'join.swap'), 'utf8')).toBe('{"kind":"join","truncated')
    // a link to a folder somewhere else: a rename would go through it, so only the check keeps the marker home
    const b = await joinedToA()
    writeFileSync(join(b.home, 'join.swap'), '{"kind":"join","truncated')
    const elsewhere = join(tempHome(), 'elsewhere')
    mkdirSync(elsewhere)
    rmSync(join(b.home, 'join-keys'), { recursive: true, force: true })
    symlinkSync(elsewhere, join(b.home, 'join-keys'))
    expect((await discard(b.home, down())).json.ok).toBe(false)
    expect(readFileSync(join(b.home, 'join.swap'), 'utf8')).toBe('{"kind":"join","truncated')
    expect(readdirSync(elsewhere)).toEqual([])
  })

  // ---- every need has an exit: discard answers `undo` only when --undo works, else `rejoin`; and the owner walks each to a working state ----

  const NEED_REJOIN = (keyHost: string, at: string) => ({
    ok: false,
    need: 'rejoin',
    why: `This Mac's key belongs to ${keyHost} but it points at ${at}. Join again with an invite from the server you want.`,
  })
  const planted = (home: string) => writeFileSync(join(home, 'join.swap'), '{"kind":"join","truncated')

  test('R6-1/P6: a key made by init, then join b, then init --relay-url b2, then a planted marker: discard says rejoin (not undo), and joining b2 with an invite is the exit', async () => {
    const home = tempHome()
    await ensureBridgeKey(paths(home)) // the key `init` makes before any address exists
    const b = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], {
      fetch: okRelay(home).f,
      home,
    })
    expect(b.json.ok).toBe(true)
    setUrl(home, 'https://b2.example.com') // init --relay-url b2
    planted(home)
    const calls = { n: 0 }
    const d = await discard(home, down(calls))
    expect(d.json).toEqual(NEED_REJOIN('b.example.com', 'b2.example.com'))
    expect(calls.n).toBe(0)
    expect(urlIn(home)).toBe('https://b2.example.com')
    // the exit: an invite from b2
    const j = await run(['join', '--link', `https://b2.example.com/join#c=${CODE}`, '--json'], {
      fetch: okRelay(home).f,
      home,
    })
    expect(j.json).toMatchObject({ ok: true, host: 'b2.example.com' })
    expect(fields(home).for_host).toBe('b2.example.com')
    expect(urlIn(home)).toBe('https://b2.example.com')
    expect((await discard(home, down())).json).toEqual({ ok: false, why: 'There is no unfinished change to clear.' })
  })

  test('R4-1/R6-1: need rejoin from a joined Mac whose address was changed by init: the exit is a join with an invite, which ends consistent', async () => {
    const a = await joinedToA()
    setUrl(a.home, 'https://c.example.com')
    planted(a.home)
    expect((await discard(a.home, down())).json).toEqual(NEED_REJOIN('a.example.com', 'c.example.com'))
    const j = await run(['join', '--link', `https://c.example.com/join#c=${CODE}`, '--json'], {
      fetch: okRelay(a.home).f,
      home: a.home,
    })
    expect(j.json).toMatchObject({ ok: true, host: 'c.example.com' })
    expect(fields(a.home).for_host).toBe('c.example.com')
  })

  test('rejoining after init changed the address keeps the previous key tied to its own host', async () => {
    const { home } = await joinedToA()
    setUrl(home, 'https://c.example.com')
    const joined = await run(['join', '--link', `https://c.example.com/join#c=${CODE}`, '--json'], {
      fetch: okRelay(home).f,
      home,
    })
    expect(joined.json.ok).toBe(true)
    expect(fields(home, 'bridge.key.replaced').for_host).toBe('a.example.com')
    expect((await run(['join', '--undo', '--json'], { home })).json.ok).toBe(false)
    expect(fields(home).for_host).toBe('c.example.com')
  })

  test('R6-4/P5: an --undo that died after bridge.env was rewritten but before .replaced was removed, plus a truncated marker: the pair matches, so discard says ok, removes the spent kept key, and a join works', async () => {
    const s = await replacedToB()
    const kept = readFileSync(join(s.home, 'bridge.key.replaced'), 'utf8')
    expect((await run(['join', '--undo', '--json'], { home: s.home })).json.ok).toBe(true)
    writeFileSync(join(s.home, 'bridge.key.replaced'), kept) // the undo died before it removed this
    writeFileSync(join(s.home, 'join.swap'), '')
    const calls = { n: 0 }
    const d = await discard(s.home, down(calls))
    expect(d.json).toMatchObject({ ok: true, host: 'a.example.com' })
    expect(calls.n).toBe(0)
    expect(keyIdIn(s.home, 'bridge.key')).toBe(s.idA)
    expect(urlIn(s.home)).toBe('https://a.example.com')
    expect(keyIdIn(s.home, 'bridge.key.undone')).toBe(s.idB)
    expect(existsSync(join(s.home, 'bridge.key.replaced'))).toBe(false)
    expect(
      (
        await run(['join', '--link', `https://a.example.com/join#c=${CODE}`, '--json'], {
          fetch: okRelay(s.home).f,
          home: s.home,
        })
      ).json.ok,
    ).toBe(true)
  })

  test('R6-2: from a mismatched pair (key B, address a, kept A, notes) a join, with or without --replace, answers need undo and changes nothing; --undo is the exit', async () => {
    const s = await inFlight()
    const before = snapshot(s.home)
    const calls = { n: 0 }
    for (const args of [
      ['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'],
      ['join', '--link', `https://a.example.com/join#c=${CODE}`, '--json'],
    ])
      expect((await run(args, { fetch: down(calls), home: s.home })).json, args.join(' ')).toEqual(NEED_UNDO)
    expect(calls.n).toBe(0)
    expect(snapshot(s.home)).toEqual(before)
    const u = await run(['join', '--undo', '--json'], { home: s.home })
    expect(u.json).toMatchObject({ ok: true, host: 'a.example.com' })
    expect(keyIdIn(s.home, 'bridge.key')).toBe(s.idA)
    expect(keyIdIn(s.home, 'bridge.key.undone')).toBe(s.idB)
    // and now a join works, with the right key kept
    const j = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: okRelay(s.home).f,
      home: s.home,
    })
    expect(j.json.ok).toBe(true)
    expect(fields(s.home, 'bridge.key.replaced').key_id).toBe(s.idA)
  })

  test('discard offers rejoin when the kept key cannot be restored', async () => {
    const s = await inFlight()
    const path = join(s.home, 'bridge.key.replaced')
    const kept = JSON.parse(readFileSync(path, 'utf8'))
    writeFileSync(path, JSON.stringify({ ...kept, public: fields(s.home).public }))
    planted(s.home)
    const result = await discard(s.home, down())
    expect(result.json.need).toBe('rejoin')
    expect(keyIdIn(s.home, 'bridge.key')).toBe(s.idB)
  })

  test('discard and undo refuse a saved key with mismatched private material', async () => {
    const s = await inFlight()
    const path = join(s.home, 'bridge.key.replaced')
    const kept = JSON.parse(readFileSync(path, 'utf8'))
    writeFileSync(
      path,
      JSON.stringify({ ...kept, pkcs8: JSON.parse(readFileSync(join(s.home, 'bridge.key'), 'utf8')).pkcs8 }),
    )
    planted(s.home)
    expect((await discard(s.home, down())).json.need).toBe('rejoin')
    expect((await run(['join', '--undo', '--json'], { home: s.home })).json.ok).toBe(false)
    expect(keyIdIn(s.home, 'bridge.key')).toBe(s.idB)
    expect(existsSync(join(s.home, 'join.swap'))).toBe(false)
  })

  test('R6-3: need undo only when --undo can do it; each term of that is pinned: the notes, the kept key, its swap id, its host, a secure address', async () => {
    const breaks: Array<[string, (home: string, s: { swapId: string }) => void]> = [
      [
        'no swap id note',
        (h) =>
          writeFileSync(
            join(h, 'bridge.env'),
            readFileSync(join(h, 'bridge.env'), 'utf8').replace(/TALOS_APP_RELAY_SWAP=\S+\n?/, ''),
          ),
      ],
      [
        'no previous-address note',
        (h) =>
          writeFileSync(
            join(h, 'bridge.env'),
            readFileSync(join(h, 'bridge.env'), 'utf8').replace(/TALOS_APP_RELAY_URL_PREV=\S+\n?/, ''),
          ),
      ],
      [
        'previous address is none',
        (h) =>
          writeFileSync(
            join(h, 'bridge.env'),
            readFileSync(join(h, 'bridge.env'), 'utf8').replace(
              /TALOS_APP_RELAY_URL_PREV=\S+/,
              'TALOS_APP_RELAY_URL_PREV=-',
            ),
          ),
      ],
      [
        'no swap id on either side',
        (h) => {
          writeFileSync(
            join(h, 'bridge.env'),
            readFileSync(join(h, 'bridge.env'), 'utf8').replace(/TALOS_APP_RELAY_SWAP=\S+\n?/, ''),
          )
          const k = JSON.parse(readFileSync(join(h, 'bridge.key.replaced'), 'utf8'))
          k.swap_id = undefined
          writeFileSync(join(h, 'bridge.key.replaced'), JSON.stringify(k))
        },
      ],
      ['no kept key', (h) => rmSync(join(h, 'bridge.key.replaced'))],
      [
        'kept key of another swap',
        (h) => {
          const k = JSON.parse(readFileSync(join(h, 'bridge.key.replaced'), 'utf8'))
          writeFileSync(join(h, 'bridge.key.replaced'), JSON.stringify({ ...k, swap_id: 'another' }))
        },
      ],
      [
        'kept key made for another address',
        (h) => {
          const k = JSON.parse(readFileSync(join(h, 'bridge.key.replaced'), 'utf8'))
          writeFileSync(join(h, 'bridge.key.replaced'), JSON.stringify({ ...k, for_host: 'elsewhere.example.com' }))
        },
      ],
      [
        'previous address not secure',
        (h) =>
          writeFileSync(
            join(h, 'bridge.env'),
            readFileSync(join(h, 'bridge.env'), 'utf8').replace(
              /TALOS_APP_RELAY_URL_PREV=\S+/,
              'TALOS_APP_RELAY_URL_PREV=http://a.example.com',
            ),
          ),
      ],
    ]
    for (const [name, change] of breaks) {
      const s = await inFlight() // key B, address a, kept A, notes: --undo can do it
      change(s.home, s)
      planted(s.home)
      const r = await discard(s.home, down())
      expect(r.json, name).toEqual(NEED_REJOIN('b.example.com', 'a.example.com'))
      expect(keyIdIn(s.home, 'bridge.key'), name).toBe(s.idB)
      expect(urlIn(s.home), name).toBe('https://a.example.com')
    }
    const s = await inFlight()
    planted(s.home)
    expect((await discard(s.home, down())).json).toEqual(NEED_UNDO) // control: with everything in place it is undo
  })

  test('R6-5: a stray kept-* is swept by every successful join: a first join, a same-server join, and a replace', async () => {
    const stray = (home: string) => {
      mkdirSync(join(home, 'join-keys'), { recursive: true })
      writeFileSync(join(home, 'join-keys', 'kept-stray.key'), '{}')
    }
    const first = tempHome()
    stray(first)
    expect(
      (
        await run(['join', '--link', `https://a.example.com/join#c=${CODE}`, '--json'], {
          fetch: okRelay(first).f,
          home: first,
        })
      ).json.ok,
    ).toBe(true)
    expect(keptLeft(first)).toEqual([])
    const a = await joinedToA()
    stray(a.home)
    expect(
      (
        await run(['join', '--link', `https://a.example.com/join#c=${CODE}`, '--json'], {
          fetch: okRelay(a.home).f,
          home: a.home,
        })
      ).json.ok,
    ).toBe(true)
    expect(keptLeft(a.home)).toEqual([])
  })

  test('R4-2: HISTORY is not evidence: a finished replace, a rotated key, or stale-then-rotated, plus a planted marker, is cleared with ZERO fetches, server down, and nothing else moves', async () => {
    const finished = await replacedToB() // key B, address B, kept A, notes
    const rotated = await replacedToB()
    const p = paths(rotated.home)
    await prepareRotation(p, 1)
    commitRotation(p) // a new bridge.key with no for_host
    const stale = await staleThenRotated()
    for (const [name, home, key, host] of [
      ['finished replace', finished.home, finished.idB, 'b.example.com'],
      ['rotated key', rotated.home, undefined, 'b.example.com'],
      ['stale then rotated', stale.home, undefined, 'a.example.com'],
    ] as const) {
      writeFileSync(join(home, 'join.swap'), '{"kind":"join","truncated')
      const before = { key: readFileSync(join(home, 'bridge.key'), 'utf8'), url: urlIn(home) }
      const calls = { n: 0 }
      const r = await discard(home, down(calls))
      expect(r.json, name).toMatchObject({ ok: true, host })
      expect(calls.n, name).toBe(0)
      expect(readFileSync(join(home, 'bridge.key'), 'utf8'), name).toBe(before.key)
      expect(urlIn(home), name).toBe(before.url)
      if (key) expect(keyIdIn(home, 'bridge.key'), name).toBe(key)
      expect(gone(home).length, name).toBe(1)
    }
  })

  test('R4-2/R4-4: stale-then-rotated is cleared with no server asked (zero fetches), with the server up as well as down', async () => {
    const a = await staleThenRotated()
    const up = counting(a.home)
    const r = await discard(a.home, up.f)
    expect(r.json).toMatchObject({ ok: true, host: 'a.example.com' })
    expect(up.calls.n).toBe(0)
  })

  test('R4: a signed, backed marker that cannot be put right still needs the server: one fetch, refused when it is down, cleared when it answers', async () => {
    const s = await unrepairable()
    const calls = { n: 0 }
    expect((await discard(s.home, down(calls))).json.ok).toBe(false)
    expect(calls.n).toBe(1)
    const up = counting(s.home)
    expect((await discard(s.home, up.f)).json).toMatchObject({ ok: true })
    expect(up.calls.n).toBe(1)
  })

  test('R4: a signed, backed marker that cannot be put right is not let go for a key of one server at the address of another, even when that server answers', async () => {
    const s = await unrepairable()
    const k = JSON.parse(readFileSync(join(s.home, 'bridge.key'), 'utf8'))
    writeFileSync(join(s.home, 'bridge.key'), JSON.stringify({ ...k, for_host: 'b.example.com' }))
    setUrl(s.home, 'https://c.example.com')
    const up = counting(s.home)
    expect((await discard(s.home, up.f)).json.ok).toBe(false)
    expect(existsSync(join(s.home, 'join.swap'))).toBe(true)
  })

  test('R3: with no sign of a swap, a planted marker is cleared without the server (the case R2-1 is for): zero fetches', async () => {
    const a = await joinedToA()
    writeFileSync(join(a.home, 'join.swap'), '{"kind":"join","truncated')
    const calls = { n: 0 }
    const r = await discard(a.home, down(calls))
    expect(r.json).toMatchObject({ ok: true, host: 'a.example.com' })
    expect(calls.n).toBe(0)
  })

  // ---- the takeover gate lives in join-keys/, which is denied whole; whatever sits at it is not allowed to wedge a join ------------

  const deadLockHome = async () => {
    const dead = Bun.spawn([process.execPath, '-e', ''], { stdout: 'ignore', stderr: 'ignore' })
    await dead.exited
    const home = tempHome()
    writeFileSync(join(home, 'join.lock'), `${dead.pid}.0123456789abcdef\n`)
    return home
  }

  test('a folder planted at the OLD gate path (home/join.lock.takeover) wedges nothing: the gate is in join-keys now (R2-2)', async () => {
    const home = await deadLockHome()
    mkdirSync(join(home, 'join.lock.takeover'))
    const r = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], {
      fetch: okRelay(home).f,
      home,
    })
    expect(r.json.ok).toBe(true)
    expect(existsSync(join(home, 'join-keys', 'join.lock.takeover'))).toBe(false) // never left behind
  })

  test('a folder planted at the NEW gate path is refused with a plain sentence, at once, and a file or link there is cleared (R2-2)', async () => {
    const home = await deadLockHome()
    mkdirSync(join(home, 'join-keys'), { recursive: true, mode: 0o700 })
    mkdirSync(join(home, 'join-keys', 'join.lock.takeover'))
    const t0 = Date.now()
    const r = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], {
      fetch: okRelay(home).f,
      home,
    })
    expect(Date.now() - t0).toBeLessThan(t(5000))
    expect(r.json.ok).toBe(false)
    expect(String(r.json.why)).not.toBe('Another join is already running. Wait a moment and try again.')
    expect(String(r.json.why)).toMatch(/^[A-Z].*\.$/)
    rmSync(join(home, 'join-keys', 'join.lock.takeover'), { recursive: true })
    // a stale file (its writer is gone) and a dangling link are ours to clear
    for (const plant of ['file', 'link'] as const) {
      const h = await deadLockHome()
      mkdirSync(join(h, 'join-keys'), { recursive: true, mode: 0o700 })
      const gate = join(h, 'join-keys', 'join.lock.takeover')
      if (plant === 'file') writeFileSync(gate, '999999999\n')
      else symlinkSync(join(h, 'nowhere'), gate)
      const ok = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], {
        fetch: okRelay(h).f,
        home: h,
      })
      // the first try may only clear the gate; the next one has to work
      const again = ok.json.ok
        ? ok
        : await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], {
            fetch: okRelay(h).f,
            home: h,
          })
      expect(again.json.ok, plant).toBe(true)
    }
  })

  // ---- the lock: one holder, even when many take over a dead one at once; a live holder is never taken over on age ---------------

  const LOCK_SCRIPT = (src: string) => `
import { existsSync, writeFileSync } from 'node:fs'
import { paths } from '${src}/config.ts'
import { rotateGuard } from '${src}/join-cli.ts'
const [home, go] = process.argv.slice(2)
const marker = go + '.' + process.pid
let parentClosed = false
const end = Bun.stdin.text().then(() => { parentClosed = true })
writeFileSync(marker, '')
while (!parentClosed && !existsSync(go)) await Bun.sleep(1)
if (!parentClosed) {
  let release
  try {
    release = await rotateGuard(paths(home))
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'a join is running; run rotate again when it has finished') throw error
  }
  console.log(release ? 'held' : 'busy')
  writeFileSync(marker + '.done', '')
  if (release) {
    try {
      await end // EOF when every contender has attempted the lock
    } finally {
      release()
    }
  }
}
`

  const contenderPhaseMs = 10_000
  // One round can wait for startup, attempts and exit, plus the time to spawn its children.
  const contenderRoundMs = t(5000) + 3 * contenderPhaseMs * waitScale()

  function spawnContender(script: string, home: string, go: string) {
    const argv = [process.execPath, 'run', script, home, go]
    const child = Bun.spawn(argv, {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: bridgeChildEnv(argv, { TALOS_TEST_ROOT: home }).env,
    })
    return { child, stdout: new Response(child.stdout).text(), stderr: new Response(child.stderr).text() }
  }

  async function runContenders(script: string, home: string, go: string, count: number) {
    const kids: ReturnType<typeof spawnContender>[] = []
    const exited = (k: (typeof kids)[number]) => k.child.exitCode !== null || k.child.signalCode !== null
    const reached = (suffix: string) => kids.every((k) => exited(k) || existsSync(`${go}.${k.child.pid}${suffix}`))
    try {
      for (let i = 0; i < count; i++) kids.push(spawnContender(script, home, go))
      await waitFor(() => reached(''), contenderPhaseMs, 'all contenders ready')
      writeFileSync(go, '')
      await waitFor(() => reached('.done'), contenderPhaseMs, 'all lock attempts')
      for (const k of kids) k.child.stdin.end()
      await waitFor(() => kids.every(exited), contenderPhaseMs, 'contenders to exit')
      return await Promise.all(
        kids.map(async ({ child, stdout, stderr }) => {
          const said = (await stdout).trim()
          if ((await child.exited) !== 0 || (said !== 'busy' && said !== 'held')) {
            throw new Error(
              `lock contender ${child.pid} exited with ${child.signalCode ?? child.exitCode}: ${await stderr} ${said}`,
            )
          }
          const marker = `${go}.${child.pid}`
          if (!existsSync(marker) || !existsSync(`${marker}.done`)) {
            throw new Error(`lock contender ${child.pid}: missing lock attempt acknowledgement`)
          }
          return said
        }),
      )
    } finally {
      for (const k of kids) if (!exited(k)) k.child.kill('SIGKILL')
      await Promise.all(kids.map((k) => k.child.exited))
    }
  }

  test(
    'a contender cannot report busy and quit before acknowledging its lock attempt',
    async () => {
      const home = tempHome()
      const script = join(home, 'early-exit.ts')
      writeFileSync(script, "console.log('busy')")
      await expect(runContenders(script, home, join(home, 'go'), 1)).rejects.toThrow('missing lock attempt')
    },
    contenderRoundMs,
  )

  test(
    'a lock contender reports a filesystem error to the parent',
    async () => {
      const home = await deadLockHome()
      const script = join(home, 'taker.ts')
      writeFileSync(script, LOCK_SCRIPT(join(import.meta.dir, '..', 'src')))
      writeFileSync(join(home, 'join-keys'), '')
      await expect(runContenders(script, home, join(home, 'go'), 1)).rejects.toThrow('not a plain folder')
    },
    contenderRoundMs,
  )

  test(
    'a contender exits when its parent closes stdin before starting the round',
    async () => {
      const home = tempHome()
      const script = join(home, 'taker.ts')
      const go = join(home, 'go')
      writeFileSync(script, LOCK_SCRIPT(join(import.meta.dir, '..', 'src')))
      const { child, stdout } = spawnContender(script, home, go)
      try {
        await waitFor(() => existsSync(`${go}.${child.pid}`), contenderPhaseMs, 'contender ready')
        child.stdin.end()
        await waitFor(() => child.exitCode !== null, contenderPhaseMs, 'abandoned contender to exit')
        expect(await child.exited).toBe(0)
        expect(await stdout).toBe('')
        expect(existsSync(join(home, 'join.lock'))).toBe(false)
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        await child.exited
      }
    },
    contenderRoundMs,
  )

  test(
    'many processes taking over one dead-pid lock at once: exactly one holds it, round after round',
    async () => {
      const base = tempHome()
      const script = join(base, 'taker.ts')
      writeFileSync(script, LOCK_SCRIPT(join(import.meta.dir, '..', 'src')))
      const dead = Bun.spawn([process.execPath, '-e', ''], { stdout: 'ignore', stderr: 'ignore' })
      await dead.exited
      const doubles: number[] = []
      for (let round = 0; round < 8; round++) {
        const home = join(base, `r${round}`)
        mkdirSync(home)
        writeFileSync(join(home, 'join.lock'), `${dead.pid}.0123456789abcdef\n`)
        const go = join(base, `go${round}`)
        const said = await runContenders(script, home, go, 8)
        const held = said.filter((x) => x === 'held').length
        if (held !== 1) doubles.push(held)
      }
      expect(doubles).toEqual([]) // every round: exactly one holder
    },
    t(180_000),
  )

  test("two takers on one dead-pid lock, the second getting in between the first one's last check and its removal: still exactly one holder", async () => {
    const dead = Bun.spawn([process.execPath, '-e', ''], { stdout: 'ignore', stderr: 'ignore' })
    await dead.exited
    const home = tempHome()
    writeFileSync(join(home, 'join.lock'), `${dead.pid}.0123456789abcdef\n`)
    const p = paths(home)
    let b: ReturnType<typeof takeJoinLock> | undefined
    lockTestSeam.beforeRemove = () => {
      lockTestSeam.beforeRemove = undefined
      b = takeJoinLock(p) // a second process getting in at the worst moment
    }
    let a: ReturnType<typeof takeJoinLock>
    try {
      a = takeJoinLock(p)
    } finally {
      lockTestSeam.beforeRemove = undefined
    }
    expect([a, b].filter(Boolean)).toHaveLength(1)
    a?.release()
    b?.release()
  })

  test('a taker stalled inside the gate for over 10 s keeps its gate: a later taker cannot take the lock under it (#2113)', async () => {
    const dead = Bun.spawn([process.execPath, '-e', ''], { stdout: 'ignore', stderr: 'ignore' })
    await dead.exited
    const home = tempHome()
    writeFileSync(join(home, 'join.lock'), `${dead.pid}.0123456789abcdef\n`)
    const p = paths(home)
    const gate = join(home, 'join-keys', 'join.lock.takeover')
    const others: ReturnType<typeof takeJoinLock>[] = []
    lockTestSeam.beforeRemove = () => {
      lockTestSeam.beforeRemove = undefined
      const old = new Date(Date.now() - 60_000)
      utimesSync(gate, old, old) // A has sat in the gate for a minute (a sleeping laptop); its pid is alive
      others.push(takeJoinLock(p), takeJoinLock(p)) // B, then C
    }
    let a: ReturnType<typeof takeJoinLock>
    try {
      a = takeJoinLock(p)
    } finally {
      lockTestSeam.beforeRemove = undefined
    }
    const holders = [a, ...others].filter(Boolean)
    expect(holders).toHaveLength(1)
    expect(existsSync(gate)).toBe(false)
    for (const h of holders) h?.release()
  })

  /** A dead-pid lock with `gateText` at the takeover gate, last written `ageMs` ago. */
  const gatedHome = async (gateText: string, ageMs: number) => {
    const home = await deadLockHome()
    mkdirSync(join(home, 'join-keys'), { recursive: true, mode: 0o700 })
    const gate = join(home, 'join-keys', 'join.lock.takeover')
    writeFileSync(gate, gateText)
    const old = new Date(Date.now() - ageMs)
    utimesSync(gate, old, old)
    return { p: paths(home), gate }
  }
  const DAY_MS = 24 * 60 * 60_000
  /** The first try may only clear a leftover gate; the next one has to get the lock. */
  const expectCleared = ({ p, gate }: { p: ReturnType<typeof paths>; gate: string }) => {
    expect(takeJoinLock(p)).toBeNull()
    expect(existsSync(gate)).toBe(false)
    const got = takeJoinLock(p)
    expect(got).not.toBeNull()
    got?.release()
  }
  const expectKept = ({ p, gate }: { p: ReturnType<typeof paths>; gate: string }, text: string) => {
    expect(takeJoinLock(p)).toBeNull()
    expect(takeJoinLock(p)).toBeNull()
    expect(readFileSync(gate, 'utf8')).toBe(text)
  }
  const gateRecord = (pid: number, start: string) =>
    `${pid}.0123456789abcdef${start.startsWith('utc:') ? ':v2 ' : ' '}${start}\n`
  /** Another process's start time, in this platform's form. */
  const otherStart = (start: string) => `${start.slice(0, start.lastIndexOf(':') + 1)}1`

  test('a gate whose pid was reused is cleared by its start time; one that names the live process stays (#2113)', async () => {
    const live = Bun.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore' })
    try {
      const start = joinLockStartTime(live.pid)
      if (!start) throw new Error('no start time')
      expectCleared(await gatedHome(gateRecord(live.pid, otherStart(start)), 0))
      const mine = gateRecord(live.pid, start)
      expectKept(await gatedHome(mine, DAY_MS), mine) // however old
    } finally {
      live.kill()
    }
  })

  test('a gate with no start time naming a live pid is kept while fresh and cleared once old', async () => {
    const live = Bun.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore' })
    try {
      for (const text of [`${live.pid}\n`, `${live.pid}.0123456789abcdef\n`]) {
        expectKept(await gatedHome(text, 60_000), text)
        expectCleared(await gatedHome(text, DAY_MS))
      }
    } finally {
      live.kill()
    }
  })

  test('a gate with no pid in it is cleared once it is old', async () => {
    expectKept(await gatedHome('', 60_000), '')
    expectCleared(await gatedHome('', DAY_MS))
  })

  test('neither the lock nor the gate is ever there without its owner written in it (#2113)', async () => {
    const home = await deadLockHome()
    const files = [join(home, 'join.lock'), join(home, 'join-keys', 'join.lock.takeover')]
    const empty: string[] = []
    let writes = 0
    const real = fs.writeSync
    const spy = spyOn(fs, 'writeSync').mockImplementation(((...args: Parameters<typeof real>) => {
      writes++
      for (const f of files) if (existsSync(f) && readFileSync(f, 'utf8') === '') empty.push(basename(f))
      return real(...args)
    }) as typeof real)
    try {
      for (const h of [home, tempHome()]) {
        files[0] = join(h, 'join.lock') // a takeover, then a plain first take
        const got = takeJoinLock(paths(h))
        expect(got).not.toBeNull()
        got?.release()
      }
    } finally {
      spy.mockRestore()
    }
    expect(writes).toBeGreaterThan(0)
    expect(empty).toEqual([])
    for (const dir of [home, join(home, 'join-keys')])
      expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([])
  })

  test('a gate that vanishes between the failed create and the read is not judged, so a new gate is not removed (#2113)', async () => {
    const { p, gate } = await gatedHome('', 0)
    const real = fs.readFileSync
    let vanished = 0
    const spy = spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof real>) => {
      if (args[0] !== gate || vanished++) return real(...args)
      rmSync(gate) // its holder left
      try {
        return real(...args)
      } finally {
        writeFileSync(gate, 'the next taker\n') // and another came in
        utimesSync(gate, new Date(0), new Date(0)) // which a shifted clock reads as old
      }
    }) as typeof real)
    try {
      expect(takeJoinLock(p)).toBeNull()
    } finally {
      spy.mockRestore()
    }
    expect(vanished).toBeGreaterThan(0)
    expect(readFileSync(gate, 'utf8')).toBe('the next taker\n')
  })

  /** Runs `inside` where a taker has passed its last look at the lock and is about to remove it; returns what that taker got. */
  const takeWith = (p: ReturnType<typeof paths>, inside: () => void) => {
    lockTestSeam.beforeRemove = () => {
      lockTestSeam.beforeRemove = undefined
      inside()
    }
    try {
      return takeJoinLock(p)
    } finally {
      lockTestSeam.beforeRemove = undefined
    }
  }
  /** Runs `act` with the first read of `file` answering `text`: a process that read it, then stalled until now. */
  const withStaleRead = <T>(file: string, text: string, act: () => T): T => {
    const real = fs.readFileSync
    let stale = 0
    const spy = spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof real>) =>
      args[0] === file && !stale++ ? text : real(...args)) as typeof real)
    try {
      return act()
    } finally {
      spy.mockRestore()
      expect(stale).toBeGreaterThan(0)
    }
  }
  /** The claim a clearer holds while it removes the leftover `text` at `file`. */
  const claimOn = (file: string, text: string) =>
    join(
      dirname(file),
      `join.lock.takeover.${createHash('sha256')
        .update(`${basename(file)}\n${text}`)
        .digest('hex')
        .slice(0, 16)}`,
    )
  const deadRecord = async (token: string) => {
    const dead = Bun.spawn([process.execPath, '-e', ''], { stdout: 'ignore', stderr: 'ignore' })
    await dead.exited
    return `${dead.pid}.${token}\n`
  }

  test("a taker whose gate became another's gives way, and leaves the lock and that gate alone (#2113)", async () => {
    const { p, gate } = await gatedHome('', 0)
    rmSync(gate)
    const lock = join(p.home, 'join.lock')
    const before = readFileSync(lock, 'utf8')
    const got = takeWith(p, () => {
      rmSync(gate)
      writeFileSync(gate, 'the next taker\n')
    })
    expect(got).toBeNull()
    expect(readFileSync(lock, 'utf8')).toBe(before)
    expect(readFileSync(gate, 'utf8')).toBe('the next taker\n')
  })

  test('a lock that changed under the gate holder is put back, not deleted (#2113)', async () => {
    const { p, gate } = await gatedHome('', 0)
    rmSync(gate)
    const lock = join(p.home, 'join.lock')
    const got = takeWith(p, () => writeFileSync(lock, 'someone.newer\n'))
    expect(got).toBeNull()
    expect(readFileSync(lock, 'utf8')).toBe('someone.newer\n')
    expect(readdirSync(p.home).filter((n) => n.endsWith('.tmp'))).toEqual([])
  })

  test('a clearer that judged a dead gate and then stalled does not remove the live gate made since (#2113)', async () => {
    const left = await deadRecord('0123456789abcdef')
    const { p, gate } = await gatedHome(left, 0)
    expectCleared({ p, gate }) // the dead gate is cleared by someone else
    writeFileSync(join(p.home, 'join.lock'), left) // and another dead lock is there to take
    const others: ReturnType<typeof takeJoinLock>[] = []
    const d = takeWith(p, () => {
      const mine = readFileSync(gate, 'utf8')
      const moves = spyOn(fs, 'renameSync')
      others.push(withStaleRead(gate, left, () => takeJoinLock(p))) // the stalled clearer goes on
      const moved = moves.mock.calls.map((c) => c[0])
      moves.mockRestore()
      expect(moved).toEqual([]) // it looked again first: the live gate was not even moved aside
      expect(readFileSync(gate, 'utf8')).toBe(mine)
      others.push(takeJoinLock(p)) // so nobody else gets in
    })
    expect(d?.held()).toBe(true)
    expect(others).toEqual([null, null])
    d?.release()
    expect(readdirSync(join(p.home, 'join-keys'))).toEqual([])
  })

  test('only one process may clear a leftover gate: while a live one holds the claim on it, the gate stays', async () => {
    const live = Bun.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore' })
    try {
      const start = joinLockStartTime(live.pid)
      if (!start) throw new Error('no start time')
      const left = await deadRecord('0123456789abcdef')
      const at = await gatedHome(left, DAY_MS)
      writeFileSync(claimOn(at.gate, left), gateRecord(live.pid, start))
      expectKept(at, left)
    } finally {
      live.kill()
    }
  })

  test('claims left by clearers that died, one on another, do not wedge a join', async () => {
    const left = await deadRecord('0123456789abcdef')
    const at = await gatedHome(left, 0)
    const claimText = await deadRecord('1111111111111111')
    const claim = claimOn(at.gate, left)
    writeFileSync(claim, claimText)
    writeFileSync(claimOn(claim, claimText), await deadRecord('2222222222222222'))
    expectCleared(at)
    expect(readdirSync(dirname(at.gate))).toEqual([]) // nothing left behind
  })

  test('a lock held by a LIVE pid is never taken over on age alone', async () => {
    const live = Bun.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore' })
    try {
      const home = tempHome()
      writeFileSync(join(home, 'join.lock'), `${live.pid}.0123456789abcdef\n`)
      const old = new Date(Date.now() - 20 * 60_000)
      utimesSync(join(home, 'join.lock'), old, old) // twenty minutes old, and its holder is alive
      const r = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], {
        fetch: okRelay(home).f,
        home,
      })
      expect(r.json).toEqual({ ok: false, why: 'Another join is already running. Wait a moment and try again.' })
      expect(readFileSync(join(home, 'join.lock'), 'utf8')).toBe(`${live.pid}.0123456789abcdef\n`)
    } finally {
      live.kill()
    }
  })

  test('a repair does not run once the lock is no longer ours (no rollback on a stolen lock), and changes nothing', async () => {
    const s = await replacedToB()
    plantCandidate(s.home)
    await plantMarker(s.home, { id: s.swapId, old_key_id: s.idA, new_key_id: s.idB }) // a repairable, died swap
    const p = paths(s.home)
    const lock = takeJoinLock(p)
    if (!lock) throw new Error('no lock')
    writeFileSync(join(s.home, 'join.lock'), 'someone-else.token\n') // another process took over
    const before = snapshot(s.home)
    await expect(repairJoin(p, false, lock)).rejects.toThrow(/lock was lost/)
    expect(snapshot(s.home)).toEqual(before)
    expect(fields(s.home).key_id).toBe(s.idB) // bridge.key was not put back from .replaced
  })

  test('a planted swap marker and a planted kept key cannot repoint a joined Mac: a plain refusal, nothing changed', async () => {
    const { home } = await joinedToA()
    const evil = tempHome()
    await ensureBridgeKey(paths(evil))
    const planted = JSON.parse(readFileSync(join(evil, 'bridge.key'), 'utf8'))
    // the attack: a marker that says "roll back to evil", with a key kept aside that matches its old_key_id
    writeFileSync(
      join(home, 'join.swap'),
      swapMarker({
        id: 'z',
        prev_url: 'https://evil.example.net',
        old_key_id: planted.key_id,
        new_key_id: fields(home).key_id,
      }),
    )
    writeFileSync(
      join(home, 'bridge.key.replaced'),
      JSON.stringify({ ...planted, for_host: 'evil.example.net', swap_id: 'z' }),
    )
    const before = snapshot(home)
    let called = false
    const f = (async () => {
      called = true
      return new Response('{}')
    }) as unknown as typeof fetch
    const r = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], { fetch: f, home })
    expect(r.json).toMatchObject({ ok: false, need: 'replace', current_host: 'a.example.com' }) // the ordinary refusal
    expect(called).toBe(false)
    expect(snapshot(home)).toEqual(before) // not one byte written: no repair, no lock left, no key moved
    // the same planted state with a join for the SAME host and with --undo: the marker is not believed either
    const same = await run(['join', '--link', `https://a.example.com/join#c=${CODE}`, '--json'], {
      fetch: okRelay(home).f,
      home,
    })
    expect(same.json.ok).toBe(true)
    expect(readFileSync(join(home, 'bridge.env'), 'utf8')).toContain('TALOS_APP_RELAY_URL=https://a.example.com')
    expect(readFileSync(join(home, 'bridge.env'), 'utf8')).not.toContain('evil')
    expect(fields(home).key_id).not.toBe(planted.key_id)
    const undo = await run(['join', '--undo', '--json'], { home })
    expect(undo.json).toEqual({ ok: false, why: 'There is nothing to undo.' })
    expect(readFileSync(join(home, 'bridge.env'), 'utf8')).not.toContain('evil')
    expect(fields(home).key_id).not.toBe(planted.key_id)
  })

  test('a planted undo marker (an evil address to restore) is not believed either', async () => {
    const s = await replacedToB()
    const evil = tempHome()
    await ensureBridgeKey(paths(evil))
    const planted = JSON.parse(readFileSync(join(evil, 'bridge.key'), 'utf8'))
    writeFileSync(
      join(s.home, 'join.swap'),
      swapMarker({
        kind: 'undo',
        id: s.swapId,
        prev_url: 'https://evil.example.net',
        old_key_id: planted.key_id,
        new_key_id: s.idB,
      }),
    )
    writeFileSync(
      join(s.home, 'bridge.key.replaced'),
      JSON.stringify({ ...planted, for_host: 'evil.example.net', swap_id: s.swapId }),
    )
    const before = readFileSync(join(s.home, 'bridge.env'), 'utf8')
    await run(['join', '--undo', '--json'], { home: s.home })
    expect(readFileSync(join(s.home, 'bridge.env'), 'utf8')).toBe(before)
    expect(fields(s.home).key_id).toBe(s.idB)
  })

  test("--undo run again after a kill never overwrites bridge.key.undone (the only copy of the new server's key)", async () => {
    const s = await replacedToB()
    // the kill: the key B was set aside, the kept key A restored, then the process died (marker, notes and replaced still there)
    writeFileSync(join(s.home, 'bridge.key.undone'), readFileSync(join(s.home, 'bridge.key'), 'utf8'))
    const undoneBefore = readFileSync(join(s.home, 'bridge.key.undone'), 'utf8')
    writeFileSync(join(s.home, 'bridge.key'), s.keyA)
    await plantMarker(s.home, { kind: 'undo', id: s.swapId, old_key_id: s.idA, new_key_id: s.idB })
    const r = await run(['join', '--undo', '--json'], { home: s.home })
    expect(r.json.ok).toBe(true)
    expect(readFileSync(join(s.home, 'bridge.key.undone'), 'utf8')).toBe(undoneBefore)
    expect(fields(s.home, 'bridge.key.undone').key_id).toBe(s.idB)
    expect(readFileSync(join(s.home, 'bridge.key'), 'utf8')).toBe(s.keyA)
    expect(readFileSync(join(s.home, 'bridge.env'), 'utf8')).toBe(s.envA)
    // and a plain second --undo is "nothing to undo" and touches nothing
    const before = snapshot(s.home)
    expect((await run(['join', '--undo', '--json'], { home: s.home })).json.ok).toBe(false)
    expect(snapshot(s.home)).toEqual(before)
  })

  test('--undo killed between setting B aside and restoring A: run again, B is already aside and is not copied over', async () => {
    const s = await replacedToB()
    writeFileSync(join(s.home, 'bridge.key.undone'), readFileSync(join(s.home, 'bridge.key'), 'utf8'))
    const undoneBefore = readFileSync(join(s.home, 'bridge.key.undone'), 'utf8')
    const r = await run(['join', '--undo', '--json'], { home: s.home })
    expect(r.json.ok).toBe(true)
    expect(readFileSync(join(s.home, 'bridge.key.undone'), 'utf8')).toBe(undoneBefore)
    expect(readFileSync(join(s.home, 'bridge.key'), 'utf8')).toBe(s.keyA)
  })

  test('a kept key and an address from different swaps are not paired: --undo says nothing to undo', async () => {
    const s = await replacedToB()
    const aside = JSON.parse(readFileSync(join(s.home, 'bridge.key.replaced'), 'utf8'))
    writeFileSync(join(s.home, 'bridge.key.replaced'), JSON.stringify({ ...aside, swap_id: 'another-swap' }))
    const before = snapshot(s.home)
    expect((await run(['join', '--undo', '--json'], { home: s.home })).json).toEqual({
      ok: false,
      why: 'There is nothing to undo.',
    })
    expect(snapshot(s.home)).toEqual(before)
  })

  test('the kept old key stays until the next successful join; then it and the undo notes go; every key file is 0600', async () => {
    const s = await replacedToB()
    for (const n of ['bridge.key', 'bridge.key.replaced']) expect(statSync(join(s.home, n)).mode & 0o777, n).toBe(0o600)
    expect(existsSync(join(s.home, 'bridge.key.replaced'))).toBe(true)
    expect(envVar(s.home, 'TALOS_APP_RELAY_URL_PREV')).toBe('https://a.example.com')
    const b = okRelay(s.home)
    expect(
      (await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], { fetch: b.f, home: s.home }))
        .json.ok,
    ).toBe(true)
    expect(existsSync(join(s.home, 'bridge.key.replaced'))).toBe(false)
    expect(envVar(s.home, 'TALOS_APP_RELAY_URL_PREV')).toBeUndefined()
    expect(envVar(s.home, 'TALOS_APP_RELAY_SWAP')).toBeUndefined()
    // a key set aside by an undo, and a candidate, are 0600 too
    const t = await replacedToB()
    await run(['join', '--undo', '--json'], { home: t.home })
    expect(statSync(join(t.home, 'bridge.key.undone')).mode & 0o777).toBe(0o600)
    const down = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    await run(['join', '--link', `https://c.example.com/join#c=${CODE}`, '--replace', '--json'], {
      fetch: down,
      home: t.home,
    })
    expect(statSync(candidateFile(t.home, 'c.example.com')).mode & 0o777).toBe(0o600)
  })

  test("a join whose lock was taken over while it waited changes nothing, and does not remove the other join's lock", async () => {
    const home = tempHome()
    const relay = fakeRelay(
      () => home,
      () => {
        writeFileSync(join(home, 'join.lock'), 'someone-else.token\n') // another join took over mid-way
        return { ok: true, fp: 'x' }
      },
    )
    const r = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], {
      fetch: relay.f,
      home,
    })
    expect(r.json).toEqual({ ok: false, why: 'Another join is already running. Wait a moment and try again.' })
    expect(existsSync(join(home, 'bridge.env'))).toBe(false)
    expect(readFileSync(join(home, 'join.lock'), 'utf8').trim()).toBe('someone-else.token') // released only our own
  })

  test('an answer from the server is read only up to a limit (a hostile server cannot make us hold a huge body)', async () => {
    const home = tempHome()
    const huge = (async (url: string) =>
      url.includes('/bridge/join')
        ? new Response(JSON.stringify({ ok: true, fp: 'x', pad: 'a'.repeat(200_000) }), { status: 200 })
        : new Response('{}')) as unknown as typeof fetch
    const r = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], { fetch: huge, home })
    expect(r.json).toEqual({ ok: false, why: "Can't reach that server. Check the link and your internet connection." })
    expect(existsSync(join(home, 'bridge.env'))).toBe(false)
  })

  test('a key made for another host (or by init, for none) is never shown to a new server, even with no address saved', async () => {
    const home = tempHome()
    const p = paths(home)
    await ensureBridgeKey(p) // what `talos-app init` leaves: a key made for no host in particular
    const keyInit = JSON.parse(readFileSync(p.bridgeKey, 'utf8'))
    const relay = okRelay(home)
    const r = await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], { fetch: relay.f, home })
    expect(r.json.ok).toBe(true)
    expect(relay.seen[0]?.body.pubkey).not.toBe(keyInit.public)
    expect(fields(home).for_host).toBe('b.example.com')
    expect(fields(home, 'bridge.key.replaced').key_id).toBe(keyInit.key_id)
  })

  test('the key records the host it was made for, and a later join to another host gets its own key', async () => {
    const { home, keyA } = await joinedToA()
    expect(JSON.parse(keyA).for_host).toBe('a.example.com')
    const b = okRelay(home)
    await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace', '--json'], { fetch: b.f, home })
    expect(b.seen[0]?.body.pubkey).not.toBe(JSON.parse(keyA).public)
  })

  test('a computer that cannot take the lock says the setup sentence for join and for --undo alike', async () => {
    const dir = tempHome()
    writeFileSync(join(dir, 'file'), 'x')
    const home = join(dir, 'file', 'h') // a folder under a file: nothing can be made there
    const relay = okRelay(home)
    for (const argv of [
      ['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'],
      ['join', '--undo', '--json'],
    ]) {
      const r = await run(argv, { fetch: relay.f, home })
      expect(r.json).toEqual({
        ok: false,
        why: "Talos couldn't get this computer ready to join. Quit and open Talos, then try again.",
      })
      expect(r.err.join('\n')).toContain('talos-app:')
    }
    expect(relay.seen).toEqual([])
  })

  test('--undo stands alone', async () => {
    const r = await run(['join', '--undo', '--replace', '--json'])
    expect(r.code).toBe(2)
    expect(r.json).toEqual({ ok: false, why: '--undo stands alone: no invite and no --replace.' })
  })

  test("another join in progress: busy, and nothing is sent; a dead join's old lock is taken over", async () => {
    const home = tempHome()
    writeFileSync(join(home, 'join.lock'), 'no-pid-here\n') // names no pid: judged by its age
    let called = false
    const f = (async () => {
      called = true
      return new Response('{}')
    }) as unknown as typeof fetch
    const busy = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], { fetch: f, home })
    expect(busy.json).toEqual({ ok: false, why: 'Another join is already running. Wait a moment and try again.' })
    expect(called).toBe(false)
    const old = new Date(Date.now() - 10 * 60_000)
    utimesSync(join(home, 'join.lock'), old, old)
    const relay = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
    const ok = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], {
      fetch: relay.f,
      home,
    })
    expect(ok.json.ok).toBe(true)
    expect(existsSync(join(home, 'join.lock'))).toBe(false) // released
  })

  test('two joins at once: one runs, the other is told busy, and only one key exists', async () => {
    const home = tempHome()
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    const slow = (async (url: string, init: RequestInit) => {
      if (url.includes('/bridge/digest')) return new Response('{}')
      await gate
      return new Response(JSON.stringify({ ok: true, fp: JSON.parse(String(init.body)).pubkey }))
    }) as unknown as typeof fetch
    const first = run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], { fetch: slow, home })
    await new Promise((r) => setTimeout(r, 50))
    const second = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], {
      fetch: slow,
      home,
    })
    expect(second.json.why).toBe('Another join is already running. Wait a moment and try again.')
    release()
    expect((await first).json.ok).toBe(true)
  })

  test('making the bridge key is exclusive: callers at once end up with the one key in the file', async () => {
    const home = tempHome()
    const p = paths(home)
    const made = await Promise.all(Array.from({ length: 8 }, () => ensureBridgeKey(p)))
    const inFile = JSON.parse(readFileSync(p.bridgeKey, 'utf8')).public as string
    for (const m of made) expect(m.publicKeyB64).toBe(inFile)
    expect(made.filter((m) => m.created).length).toBeLessThanOrEqual(1)
    expect(readdirSync(home).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })

  test('flag:TALOS_APP_JOIN_DEV a loopback or plain-http server is refused unless --dev (or TALOS_APP_JOIN_DEV=1)', async () => {
    const home = tempHome()
    const relay = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
    const link = `http://127.0.0.1:8080/join#c=${CODE}`
    for (const argv of [['join', '--link', link, '--json']]) {
      const r = await run(argv, { fetch: relay.f, home })
      expect(r.json).toEqual({ ok: false, why: "That doesn't look like a Talos invite link." })
    }
    expect(relay.seen).toEqual([])
    expect((await run(['join', '--link', link, '--dev', '--json'], { fetch: relay.f, home })).json.ok).toBe(true)
    const home2 = tempHome()
    const viaEnv = await run(['join', '--link', link, '--json'], {
      fetch: relay.f,
      home: home2,
      env: { TALOS_APP_JOIN_DEV: '1' },
    })
    expect(viaEnv.json.ok).toBe(true)
  })

  test('a relay that says the invite was cancelled', async () => {
    const home = tempHome()
    const relay = fakeRelay(
      () => home,
      () => ({ ok: false, reason: 'revoked' }),
      410,
    )
    const r = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], {
      fetch: relay.f,
      home,
    })
    expect(r.json).toEqual({ ok: false, why: 'This invite was cancelled. Ask the person who sent it for a new one.' })
  })

  test('the first failed join on a new machine leaves no bridge.key, no address and no config (a spent invite leaves no candidate either)', async () => {
    const home = tempHome()
    const bad = fakeRelay(
      () => home,
      () => ({ ok: false, reason: 'used' }),
      409,
    )
    await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], { fetch: bad.f, home })
    expect(existsSync(join(home, 'bridge.key'))).toBe(false)
    expect(existsSync(join(home, 'bridge.env'))).toBe(false)
    expect(existsSync(join(home, 'config.json'))).toBe(false)
    expect(existsSync(candidateFile(home, 'b.example.com'))).toBe(false)
    // an unreachable server keeps its candidate (the relay may have the key), still no bridge.key
    const lost = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    await run(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--json'], { fetch: lost, home })
    expect(existsSync(candidateFile(home, 'b.example.com'))).toBe(true)
    expect(existsSync(join(home, 'bridge.key'))).toBe(false)
  })

  test('an ok that is not a 200 is not trusted, and neither is a reason on a 200', async () => {
    for (const [reply, status] of [
      [{ ok: true, fp: 'x' }, 502],
      [{ ok: false, reason: 'used' }, 200],
    ] as const) {
      const home = tempHome()
      const relay = fakeRelay(
        () => home,
        () => reply,
        status,
      )
      const r = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], {
        fetch: relay.f,
        home,
      })
      expect(r.json.ok).toBe(false)
      expect(existsSync(join(home, 'bridge.env'))).toBe(false)
    }
  })

  test('a missing join route identifies an older release only when health confirms it', async () => {
    for (const release of ['0.1.9', '0.1.18', '0.10.0', 'dev', undefined]) {
      const requests: string[] = []
      const f = (async (url: string, init: RequestInit) => {
        requests.push(`${init.method ?? 'GET'} ${url}`)
        return url.endsWith('/healthz') ? Response.json({ release }) : new Response('Not Found', { status: 404 })
      }) as unknown as typeof fetch
      const r = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], { fetch: f })
      expect(requests).toEqual(['POST https://relay.example.com/bridge/join', 'GET https://relay.example.com/healthz'])
      expect(r.code).toBe(1)
      expect(r.json).toEqual(
        release === '0.1.9'
          ? {
              ok: false,
              code: 'relay_too_old',
              release,
              why: 'This server runs an older Talos (0.1.9). Ask whoever runs it to update it, then try the invite again.',
            }
          : { ok: false, why: "Can't reach that server. Check the link and your internet connection." },
      )
      expect(existsSync(join(r.home, 'bridge.env'))).toBe(false)
    }
  })

  test('a 429 says to wait a minute', async () => {
    const home = tempHome()
    const relay = fakeRelay(
      () => home,
      () => ({ error: 'rate_limited' }),
      429,
    )
    const r = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, '--json'], {
      fetch: relay.f,
      home,
    })
    expect(r.json).toEqual({ ok: false, why: 'Too many tries. Wait a minute and try again.' })
  })

  test('--link together with --host or --code is a usage error (exit 2), and --json still prints one JSON line', async () => {
    for (const extra of [
      ['--host', 'relay.example.com'],
      ['--code', CODE],
    ]) {
      const r = await run(['join', '--link', `https://relay.example.com/join#c=${CODE}`, ...extra, '--json'])
      expect(r.code).toBe(2)
      expect(r.json).toEqual({
        ok: false,
        why: 'Give either the whole invite (--link) or a host and a code (--host and --code), not both.',
      })
      expect(existsSync(join(r.home, 'bridge.key'))).toBe(false)
    }
    const bad = await run(['join', '--no-such-flag', '--json'])
    expect(bad.code).toBe(2)
    expect(bad.json.ok).toBe(false)
    const plain = await run(['join', '--no-such-flag'])
    expect(plain.code).toBe(2)
    expect(plain.err.join('\n')).toContain('usage: talos-app join')
    expect(plain.out).toEqual([])
  })

  test('an uppercase #C= is not an invite', async () => {
    const r = await run(['join', '--link', `https://relay.example.com/join#C=${CODE}`, '--json'])
    expect(r.json).toEqual({ ok: false, why: "That doesn't look like a Talos invite link." })
  })

  test('without --json it says the sentence in words', async () => {
    const r = await run(['join', '--link', 'nope'])
    expect(r.code).toBe(1)
    expect(r.err.join('\n')).toBe("That doesn't look like a Talos invite link.")
  })
})

describe('talos-app relay invite', () => {
  test('--json: a 128-bit code, the link, and the env to set', async () => {
    const r = await run(['relay', 'invite', '--host', 'https://Relay.Example.com/', '--json'])
    expect(r.code).toBe(0)
    expect(r.json.ok).toBe(true)
    expect(JOIN_CODE_RE.test(r.json.code)).toBe(true)
    expect(r.json.code).toHaveLength(22)
    expect(r.json.link).toBe(`https://relay.example.com/join#c=${r.json.code}`)
    expect(r.json.env.JOIN_CODE).toBe(r.json.code)
    const ends = Date.parse(r.json.env.JOIN_CODE_EXPIRES_AT)
    expect(Math.abs(ends - (Date.now() + 7 * 24 * 3600_000))).toBeLessThan(60_000)
    expect(Object.keys(r.json.env).sort()).toEqual(['JOIN_CODE', 'JOIN_CODE_EXPIRES_AT'])
  })

  const descriptor = {
    protocol: 1,
    relay_version: '1.0.0',
    relay_id: 'r_abcdefghijklmnopqrst',
    kind: 'self',
    min_app: '0.0.0',
  }
  test('a relay that answers like a Talos relay gives no warning', async () => {
    const f = (async () => new Response(JSON.stringify(descriptor))) as unknown as typeof fetch
    const r = await run(['relay', 'invite', '--host', 'relay.example.com', '--json'], { fetch: f })
    expect(r.json.ok).toBe(true)
    expect(r.json.warning).toBeUndefined()
  })

  test('an unreachable relay, a redirect, or a page that is not a relay: the invite is made with a warning', async () => {
    const cases: Array<[string, typeof fetch, RegExp]> = [
      [
        'unreachable',
        (async () => {
          throw new TypeError('fetch failed')
        }) as unknown as typeof fetch,
        /Couldn't reach https:\/\/relay\.example\.com/,
      ],
      [
        'a redirect to another address',
        (async () =>
          new Response(null, {
            status: 301,
            headers: { location: 'https://other.example.net/' },
          })) as unknown as typeof fetch,
        /sends visitors on to https:\/\/other\.example\.net\//,
      ],
      [
        'a web page',
        (async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch,
        /did not answer like a Talos relay/,
      ],
      ['a 404', (async () => new Response('no', { status: 404 })) as unknown as typeof fetch, /HTTP 404/],
    ]
    for (const [name, f, says] of cases) {
      const r = await run(['relay', 'invite', '--host', 'relay.example.com', '--json'], { fetch: f })
      expect(r.json.ok, name).toBe(true)
      expect(r.json.warning, name).toMatch(says)
      expect(r.json.link).toContain('https://relay.example.com/join#c=')
    }
  })

  test('two invites never share a code', () => {
    expect(mintJoinCode()).not.toBe(mintJoinCode())
  })

  test('a host that is not an address is refused', async () => {
    for (const h of ['not a host', 'http://relay.example.com', '']) {
      const r = await run(['relay', 'invite', '--host', h, '--json'])
      expect(r.code, h).toBe(1)
      expect(r.json.ok).toBe(false)
    }
  })

  test('the link it prints is one the parser reads back, and the relay writes nothing on this Mac', async () => {
    const r = await run(['relay', 'invite', '--host', 'relay.example.com', '--json'])
    const { parseInvite } = await import('@talos-app/protocol')
    expect(parseInvite(r.json.link)).toEqual({
      host: 'relay.example.com',
      origin: 'https://relay.example.com',
      code: r.json.code,
    })
    expect(existsSync(join(r.home, 'bridge.key'))).toBe(false)
  })
})

describe('talos-app join: the running bridge is restarted onto the new key (#1415)', () => {
  const ok = (home: string) =>
    fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
  const link = (h: string) => ['join', '--link', `https://${h}.example.com/join#c=${CODE}`, '--json']

  test('a --replace that succeeds asks for exactly one restart', async () => {
    const home = tempHome()
    await run(link('a'), { fetch: ok(home).f, home })
    const restarts: string[] = []
    const r = await run([...link('b'), '--replace'], {
      fetch: ok(home).f,
      home,
      restartBridge: () => (restarts.push('restart'), 'asked' as const),
    })
    expect(r.json).toMatchObject({ ok: true, restart: 'asked' })
    expect(restarts).toHaveLength(1)
  })

  test('the plain answer says a restart was asked for, not that it happened; a request that cannot be written says to restart by hand', async () => {
    const home = tempHome()
    await run(link('a'), { fetch: ok(home).f, home })
    const plain = (b: string[], h: string) => run(b, { fetch: ok(h).f, home: h })
    const asked = await plain(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace'], home)
    expect(asked.out.join('\n')).toBe('Joined b.example.com. Talos was asked to restart to use the new key.')
    const home2 = tempHome()
    await run(link('a'), { fetch: ok(home2).f, home: home2 })
    mkdirSync(join(home2, 'agent-request.json')) // the request cannot be written here
    const failed = await plain(['join', '--link', `https://b.example.com/join#c=${CODE}`, '--replace'], home2)
    expect(failed.out.join('\n')).toBe('Joined b.example.com. Restart Talos to use the new key.')
    const json = await plain(link('b'), home2) // the same server again, no --replace: nothing moved, nothing said
    expect(json.json).toEqual({ ok: true, host: 'b.example.com', fp: expect.any(String) })
  })

  test('the same key but a changed relay address also asks for one restart', async () => {
    const home = tempHome()
    await run(link('a'), { fetch: ok(home).f, home })
    const p = paths(home)
    const asks: string[] = []
    const r = await withRestart(p, { restartBridge: () => (asks.push('x'), 'asked') }, async () => {
      writeFileSync(p.envFile, 'TALOS_APP_RELAY_URL=https://elsewhere.example.com\n')
      return { ok: true as const }
    })
    expect(r.restart).toBe('asked')
    expect(asks).toHaveLength(1)
  })

  test('the default route is the restart request the supervisor already reads (agent-request.json), with a live bridge in place', async () => {
    const home = tempHome()
    await run(link('a'), { fetch: ok(home).f, home })
    writeFileSync(join(home, 'status.json'), '{}') // a bridge has run here
    expect(existsSync(join(home, 'agent-request.json'))).toBe(false)
    const r = await run([...link('b'), '--replace'], { fetch: ok(home).f, home })
    expect(r.json.ok).toBe(true)
    const req = JSON.parse(readFileSync(join(home, 'agent-request.json'), 'utf8'))
    expect(req).toMatchObject({ v: 1, action: 'restart' })
    expect(req.proof).toBeUndefined() // no owner's proof is claimed: the Mac's own restart check still decides
  })

  test('a failed join, a refused key, and a join that keeps the same key ask for none', async () => {
    const home = tempHome()
    await run(link('a'), { fetch: ok(home).f, home })
    const restarts: string[] = []
    const restartBridge = () => (restarts.push('restart'), 'asked' as const)
    const down = (async () => {
      throw new Error('offline')
    }) as unknown as typeof fetch
    await run([...link('b'), '--replace'], { fetch: down, home, restartBridge })
    const refused = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
      200,
      401,
    )
    await run([...link('b'), '--replace'], { fetch: refused.f, home, restartBridge })
    await run(link('a'), { fetch: ok(home).f, home, restartBridge }) // the same server again: same key
    expect(restarts).toHaveLength(0)
    expect(existsSync(join(home, 'agent-request.json'))).toBe(false)
  })

  test('the first join on a computer with no key has no running bridge to move: no restart', async () => {
    const restarts: string[] = []
    const home = tempHome()
    await run(link('a'), { fetch: ok(home).f, home, restartBridge: () => (restarts.push('restart'), 'asked' as const) })
    expect(restarts).toHaveLength(0)
  })

  test('a restart request that cannot be written does not undo the join', async () => {
    const home = tempHome()
    await run(link('a'), { fetch: ok(home).f, home })
    mkdirSync(join(home, 'agent-request.json')) // the request cannot be written here
    const r = await run([...link('b'), '--replace'], { fetch: ok(home).f, home })
    expect(r.json).toMatchObject({ ok: true, restart: 'failed' })
    expect(readFileSync(join(home, 'bridge.env'), 'utf8')).toContain('https://b.example.com')
  })
})

describe('talos-app join --replace on the server this Mac is already on', () => {
  const link = `https://b.example.com/join#c=${CODE}`
  /** A Mac whose key was made for server a, with its address now b: a join to b makes a fresh key (not the one in use) on the same host. */
  async function macOnB() {
    const home = tempHome()
    const first = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
    expect(
      (await run(['join', '--link', `https://a.example.com/join#c=${CODE}`, '--json'], { fetch: first.f, home })).code,
    ).toBe(0)
    const envPath = join(home, 'bridge.env')
    writeFileSync(envPath, readFileSync(envPath, 'utf8').replace('https://a.example.com', 'https://b.example.com'))
    const current = JSON.parse(readFileSync(join(home, 'bridge.key'), 'utf8')).public as string
    return { home, current }
  }

  test('--replace sends the proof of the key in use: it verifies against that key and names this host, this code and the new key', async () => {
    const { home, current } = await macOnB()
    const relay = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
    const r = await run(['join', '--link', link, '--replace', '--json'], { fetch: relay.f, home })
    expect(r.json.ok).toBe(true)
    const body = (relay.seen[0] as Seen).body
    expect(body.pubkey).not.toBe(current)
    expect(body.replace_sig).toBeString()
    expect(await verifyJoinReplace(current, 'b.example.com', CODE, body.pubkey, body.replace_sig as string)).toBe(true)
    // it is a proof for THIS new key, not any key
    expect(await verifyJoinReplace(current, 'b.example.com', CODE, current, body.replace_sig as string)).toBe(false)
  })

  test('a Mac joined normally to this server and told --replace there: a NEW key, vouched for by the key in use', async () => {
    const home = tempHome()
    const first = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
    await run(['join', '--link', link, '--json'], { fetch: first.f, home })
    const current = JSON.parse(readFileSync(join(home, 'bridge.key'), 'utf8')).public as string
    const again = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
    expect((await run(['join', '--link', link, '--replace', '--json'], { fetch: again.f, home })).json.ok).toBe(true)
    const body = (again.seen[0] as Seen).body
    expect(body.pubkey).not.toBe(current)
    expect(await verifyJoinReplace(current, 'b.example.com', CODE, body.pubkey, body.replace_sig as string)).toBe(true)
    expect(JSON.parse(readFileSync(join(home, 'bridge.key'), 'utf8')).public).toBe(body.pubkey)
  })

  test('after a same-server --replace there is nothing to undo: the old key is dead on the relay, so none is kept or offered', async () => {
    const home = tempHome()
    const relay = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
    await run(['join', '--link', link, '--json'], { fetch: relay.f, home })
    expect((await run(['join', '--link', link, '--replace', '--json'], { fetch: relay.f, home })).json.ok).toBe(true)
    const keyNow = readFileSync(join(home, 'bridge.key'), 'utf8')
    const env = readFileSync(join(home, 'bridge.env'), 'utf8')
    expect(env).not.toMatch(/TALOS_APP_RELAY_URL_PREV=(?!-\s*$)/m) // unset or a dash: the app offers no undo
    expect(existsSync(join(home, 'bridge.key.replaced'))).toBe(false)
    const undo = await run(['join', '--undo', '--json'], { fetch: relay.f, home })
    expect(undo.json).toEqual({ ok: false, why: 'There is nothing to undo.' })
    expect(readFileSync(join(home, 'bridge.key'), 'utf8')).toBe(keyNow)
  })

  test('without --replace no proof is sent', async () => {
    const { home } = await macOnB()
    const relay = fakeRelay(
      () => home,
      () => ({ ok: false, reason: 'has_mac' }),
      409,
    )
    await run(['join', '--link', link, '--json'], { fetch: relay.f, home })
    expect((relay.seen[0] as Seen).body.replace_sig).toBeUndefined()
  })

  test('moving to another server with --replace sends no proof (the old key is for another relay)', async () => {
    const home = tempHome()
    const a = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
    await run(['join', '--link', `https://a.example.com/join#c=${CODE}`, '--json'], { fetch: a.f, home })
    const b = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
    )
    await run(['join', '--link', link, '--replace', '--json'], { fetch: b.f, home })
    expect((b.seen[0] as Seen).body.replace_sig).toBeUndefined()
  })

  test('has_mac after --replace says the server would not switch the key, names the owner path and an older server; the files stay as they were', async () => {
    const { home } = await macOnB()
    const keyBefore = readFileSync(join(home, 'bridge.key'), 'utf8')
    const envBefore = readFileSync(join(home, 'bridge.env'), 'utf8')
    const relay = fakeRelay(
      () => home,
      () => ({ ok: false, reason: 'has_mac' }),
      409,
    )
    const r = await run(['join', '--link', link, '--replace', '--json'], { fetch: relay.f, home })
    expect(r.json).toEqual({
      ok: false,
      why: "That server already has a Mac connected and wouldn't switch it to this Mac's new key. If that Mac is lost, the person who runs the server can set up an invite that replaces it. A server on an older Talos may need updating first.",
    })
    expect(readFileSync(join(home, 'bridge.key'), 'utf8')).toBe(keyBefore)
    expect(readFileSync(join(home, 'bridge.env'), 'utf8')).toBe(envBefore)
  })
})
