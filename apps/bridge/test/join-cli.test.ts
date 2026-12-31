// `talos-app join` and `talos-app relay invite`: the JSON the Mac screen reads. The relay is a fake that checks the real signature
// with the protocol's own verifier, so the bytes the CLI signs are the bytes the relay reads.
import { describe, expect, test } from 'bun:test'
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
import { basename, join } from 'node:path'
import {
  bridgeKeyFingerprintFromB64,
  createExtractableDeviceKeyForTests,
  importBridgePrivateKey,
  newMacWords,
  signJoinMarker,
  verifyJoin,
  verifyJoinReplace,
  verifyNewMac,
} from '@talos-app/protocol'
import { runCli } from '../src/cli.ts'
import { loadEnv, paths } from '../src/config.ts'
import { DeviceStore } from '../src/devices.ts'
import { buildGuardConfig, denyRules, guardDecision } from '../src/guards/rules.ts'
import { candidatePath, joinServer, repairSwap } from '../src/join-cli.ts'
import { takeLock } from '../src/join-lock.ts'
import { JOIN_WHY, ownJoinWhy } from '../src/join-text.ts'
import { commitRotation, ensureBridgeKey, keyWriteTestSeam, prepareRotation, writeKeyFile } from '../src/keys.ts'
import { tempHome } from './helpers.ts'

const CODE = 'AbCdEfGhIjKlMnOpQrSt_-'

type Seen = {
  url: string
  body: { v: number; host: string; code: string; pubkey: string; sig: string; replace_sig?: string }
  envFileAtCall: string
}

/** A good descriptor (never the network). */
const info = { protocol: 1, relay_version: '1.0.0', relay_id: 'r_abcdefghijklmnopqrst', kind: 'self', min_app: '0.0.0' }
const relayDescriptor = (async () => new Response(JSON.stringify(info))) as unknown as typeof fetch

async function run(
  argv: string[],
  opts: {
    fetch?: typeof fetch
    env?: Record<string, string>
    home?: string
    stdin?: string
    terminal?: boolean
    restartBridge?: () => 'asked' | 'failed'
  } = {},
) {
  const home = opts.home ?? tempHome()
  const out: string[] = []
  const err: string[] = []
  const code = await runCli(
    argv,
    {
      isTerminal: opts.terminal ?? false, // the Mac app has no terminal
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

// A relay that answers `reply` to a join and keeps what it was asked. The signed request that proves the key (GET /bridge/digest) is answered `verifyStatus` (200: accepted) and kept in `digests`.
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

const okRelay = (home: string) =>
  fakeRelay(
    () => home,
    () => ({ ok: true, fp: 'x' }),
  )
/** No answer at all: the relay may still have taken the key. */
const offline = (async () => {
  throw new TypeError('fetch failed')
}) as unknown as typeof fetch
const link = (host: string, ...more: string[]) => [
  'join',
  '--link',
  `https://${host}.example.com/join#c=${CODE}`,
  ...more,
  '--json',
]
const UNDO = ['join', '--undo', '--json']

describe('talos-app join', () => {
  test('only a Railway server sends the owner to Variables to fix a code', () => {
    for (const why of [JOIN_WHY.notInvite, JOIN_WHY.expired, JOIN_WHY.revoked]) {
      expect(ownJoinWhy(why, 'example.up.railway.app')).toMatch(/talos, then Variables, JOIN_CODE.*Deploy/)
      expect(ownJoinWhy(why, 'example.org')).toContain('your host asks for JOIN_CODE')
    }
  })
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
    expect(call.body.code).toBe(CODE)
    expect(await verifyJoin(call.body.pubkey, 'relay.example.com', CODE, call.body.sig)).toBe(true)
    expect(await verifyJoin(call.body.pubkey, 'other.example.com', CODE, call.body.sig)).toBe(false)
    expect(r.json).toEqual({ ok: true, host: 'relay.example.com', fp: bridgeKeyFingerprintFromB64(call.body.pubkey) })
    // the key was made, and nothing in the output carries key material
    const key = JSON.parse(readFileSync(join(home, 'bridge.key'), 'utf8')) as { pkcs8: string }
    expect(r.out.join('\n') + r.err.join('\n')).not.toContain(key.pkcs8)
  })

  test('--ask: four words made from its own key, and it joins only after a yes; never from an agent session', async () => {
    const id = 'i'.repeat(22)
    const k = await createExtractableDeviceKeyForTests()
    const phone = { id: k.deviceId, name: 'Phone', pubkey_jwk: k.publicJwk }
    for (const end of ['yes', 'no']) {
      const seen: Array<{ id: string; pubkey: string }> = []
      const relay = (async (url: string, init?: RequestInit) => {
        if (String(url).includes('/bridge/digest')) return new Response('{}')
        const b = JSON.parse(String(init?.body))
        expect(await verifyNewMac(b, b.sig)).toBe(true)
        seen.push(b)
        // after a yes the connected devices come along; one whose id is not its key's is not trusted
        const devices = [phone, { ...phone, id: `d_${'a'.repeat(20)}` }]
        return Response.json({ ok: true, id, nonce: 'n', state: ['new', 'asking'][seen.length - 1] ?? end, devices })
      }) as unknown as typeof fetch
      const r = await run(['join', '--ask', '--host', 'relay.example.com', '--json'], { fetch: relay })
      const pubkey = seen[0]?.pubkey ?? ''
      expect(JSON.parse(r.out[0] as string).ask).toMatchObject({
        url: `https://relay.example.com/new-mac#${id}.${pubkey}`,
        words: newMacWords({ id, nonce: 'n', pubkey }),
      })
      expect([r.json.ok, existsSync(paths(r.home).bridgeKey)]).toEqual([end === 'yes', end === 'yes'])
      const trusted = new DeviceStore(paths(r.home).devicesJson).list().map((d) => d.id)
      expect(trusted).toEqual(end === 'yes' ? [phone.id] : [])
    }
    const byAgent = await run(['join', '--ask', '--host', 'relay.example.com', '--json'], { env: { CLAUDECODE: '1' } })
    expect(byAgent.json).toEqual({ ok: false, why: JOIN_WHY.agent })
  })

  test('--ask: after the yes this Mac trusts the devices that are connected now, when it was told all of them', async () => {
    const k = await createExtractableDeviceKeyForTests()
    const phone = { id: k.deviceId, name: 'Phone', pubkey_jwk: k.publicJwk }
    const old = { ...phone, id: `d_${'b'.repeat(20)}` }
    const removed = { ...phone, id: `d_${'c'.repeat(20)}`, revoked_at: '2026-01-01T00:00:00Z' }
    for (const [devices, left] of [
      [[phone], [removed, phone]],
      [[], [phone, old, removed]],
      [Array(100).fill(phone), [phone, old, removed]], // cut there, so not all of them
      [[{ ...phone, pubkey_jwk: 'x' }], [phone, removed]], // named, though its key can't be read
      [
        [phone, null],
        [phone, old, removed],
      ],
    ] as const) {
      const home = tempHome()
      writeFileSync(paths(home).devicesJson, JSON.stringify({ version: 1, devices: [phone, old, removed] }))
      const relay = (async (url: string) =>
        Response.json(String(url).includes('/digest') ? {} : { ok: true, state: 'yes', devices })) as typeof fetch
      const r = await run(['join', '--ask', '--host', 'relay.example.com', '--json'], { fetch: relay, home })
      const ids = new DeviceStore(paths(home).devicesJson).list().map((d) => d.id)
      expect([r.json.ok, ids.sort()]).toEqual([true, left.map((d) => d.id).sort()])
    }
  })

  test('an agent session may not join (the app does)', async () => {
    const home = tempHome()
    const r = await run(link('relay'), {
      env: { CLAUDECODE: '1' },
      fetch: okRelay(home).f,
      home,
    })
    expect(r.json).toEqual({ ok: false, why: JOIN_WHY.agent })
    expect(existsSync(join(r.home, 'bridge.key'))).toBe(false)
  })

  test('a failed join leaves a working machine alone: relay A stays relay A, and a lost answer is recovered by the same key', async () => {
    const home = tempHome()
    const good = okRelay(home)
    const first = await run(link('a'), { fetch: good.f, home })
    expect(first.json.ok).toBe(true)
    const envBefore = readFileSync(join(home, 'bridge.env'), 'utf8')
    const keyBefore = readFileSync(join(home, 'bridge.key'), 'utf8')
    expect(envBefore).toContain('TALOS_APP_RELAY_URL=https://a.example.com')
    await run(link('b', '--replace'), { fetch: offline, home })
    expect(readFileSync(join(home, 'bridge.env'), 'utf8')).toBe(envBefore)
    expect(readFileSync(join(home, 'bridge.key'), 'utf8')).toBe(keyBefore) // the key is never replaced
    // the answer to a join that DID succeed was lost: the same invite again, from the same key, gets ok again and saves the URL
    const retry = await run(link('b', '--replace'), { fetch: good.f, home })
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
    const attacker = okRelay(home)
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
    // a different port on the same name is another server too
    const port = await run(['join', '--link', `https://a.example.com:8443/join#c=${CODE}`, '--json'], { home })
    expect(port.json).toMatchObject({ ok: false, need: 'replace', current_host: 'a.example.com' })
  })

  test('the relay says ok but does not accept the key: nothing is saved, and a retry reaches the same key', async () => {
    const home = tempHome()
    const relay = fakeRelay(
      () => home,
      () => ({ ok: true, fp: 'x' }),
      200,
      401,
    )
    const r = await run(link('relay'), { fetch: relay.f, home })
    expect(r.json).toEqual({
      ok: false,
      why: "That server took the invite but didn't accept this Mac's key, so nothing was changed. Try again in a minute.",
    })
    expect(existsSync(join(home, 'bridge.env'))).toBe(false)
    expect(existsSync(join(home, 'config.json'))).toBe(false)
    expect(relay.digests).toHaveLength(1)
    expect(relay.digests[0]?.authorization).toContain('TalosBridge') // a signed request, not a bare one
    const again = okRelay(home)
    const ok = await run(link('relay'), { fetch: again.f, home })
    expect(ok.json.ok).toBe(true)
    expect(again.seen[0]?.body.pubkey).toBe(relay.seen[0]?.body.pubkey)
  })

  test('--replace gives the new server a FRESH key, keeps the old key and address, and --undo puts them back', async () => {
    const home = tempHome()
    const a = okRelay(home)
    await run(link('a'), { fetch: a.f, home })
    const keyA = readFileSync(join(home, 'bridge.key'), 'utf8')
    const pubA = JSON.parse(keyA).public as string
    const b = okRelay(home)
    const r = await run(link('b', '--replace'), {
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

    const undo = await run(UNDO, { home })
    expect(undo.json).toEqual({ ok: true, host: 'a.example.com', fp: bridgeKeyFingerprintFromB64(pubA) })
    expect(readFileSync(join(home, 'bridge.key'), 'utf8')).toBe(keyA)
    const after = readFileSync(join(home, 'bridge.env'), 'utf8')
    expect(after).toContain('TALOS_APP_RELAY_URL=https://a.example.com')
    expect(after).not.toContain('PREV')
    expect(existsSync(join(home, 'bridge.key.replaced'))).toBe(false)
    expect((await run(UNDO, { home })).json).toEqual({ ok: false, why: 'There is nothing to undo.' })
  })

  /** Joins a.example.com on a fresh home with a good fake relay; returns what the next steps compare with. */
  async function joinedToA() {
    const home = tempHome()
    const a = okRelay(home)
    await run(link('a'), { fetch: a.f, home })
    return {
      home,
      keyA: readFileSync(join(home, 'bridge.key'), 'utf8'),
      envA: readFileSync(join(home, 'bridge.env'), 'utf8'),
    }
  }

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
    await run(link('b', '--replace'), { fetch: b.f, home: a.home })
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

  // Plants a signed marker the way the CLI writes one, signed by the key in `bridge.key.replaced` (in effect before the swap) unless `signWith` names another key file.
  async function plantMarker(
    home: string,
    fields: Record<string, unknown>,
    o: { signWith?: string; strip?: boolean; alter?: Record<string, unknown> } = {},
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
    const sig = await signJoinMarker(await importBridgePrivateKey(k.pkcs8), bytes)
    const out = { ...m, ...(o.alter ?? {}), signer: k.public, ...(o.strip ? {} : { sig }) }
    writeFileSync(join(home, 'join.swap'), JSON.stringify(out))
  }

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
    const r = await run(link('b'), { fetch: b.f, home: s.home })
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

  test('R3-1 a marker signed with a DIFFERENT key, with the signature stripped, or altered after signing is ignored', async () => {
    const s = await replacedToB()
    plantCandidate(s.home)
    const other = tempHome()
    await ensureBridgeKey(paths(other))
    const base = { id: s.swapId, old_key_id: s.idA, new_key_id: s.idB }
    const cases: Array<[string, () => Promise<void>]> = [
      ['signed by another key', () => plantMarker(s.home, base, { signWith: join(other, 'bridge.key') })],
      ['signature stripped', () => plantMarker(s.home, base, { strip: true })],
      [
        'signed, then the address changed',
        () => plantMarker(s.home, base, { alter: { prev_url: 'https://evil.example.net' } }),
      ],
      [
        'well signed, but for another swap than the one in bridge.env',
        () => plantMarker(s.home, { ...base, id: 'an-earlier-swap' }),
      ],
      [
        'never signed, an undo to an address of its own',
        async () =>
          writeFileSync(
            join(s.home, 'join.swap'),
            swapMarker({ ...undoMarker(s), prev_url: 'https://evil.example.net' }),
          ),
      ],
    ]
    for (const [name, plant] of cases) {
      await plant()
      const before = snapshot(s.home)
      const r = await run(link('b'), {
        fetch: offline,
        home: s.home,
      })
      expect(r.json.ok, name).toBe(false)
      expect(snapshot(s.home), name).toEqual(before) // not rolled back, not cleaned, not removed
      expect(fields(s.home).key_id, name).toBe(s.idB)
    }
  })

  test('R3-1 a real signed marker copied to ANOTHER home (same keys, same notes) is ignored there, and believed at home', async () => {
    const s = await diedMidSwap()
    const clone = tempHome()
    for (const n of readdirSync(s.home)) cpSync(join(s.home, n), join(clone, n), { recursive: true })
    const invite = link('b')
    // at home the marker is believed: the swap is rolled back first, so the address is A again and B is another server
    const home = await run(invite, { fetch: offline, home: s.home })
    expect(home.json).toMatchObject({ ok: false, need: 'replace', current_host: 'a.example.com' })
    // in the copy the very same bytes are not signed for that home: nothing is rolled back
    const before = snapshot(clone)
    const copy = await run(invite, { fetch: offline, home: clone })
    expect(copy.json.why).toStartWith("Can't reach that server. Check the link and your internet connection.")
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
    for (const argv of [link('b'), link('c', '--replace'), link('c')]) {
      const r = await run(argv, { fetch: f, home: s.home })
      expect(r.json).toEqual({
        ok: false,
        why: "A change to this Mac's server didn't finish. Open Talos to finish it.",
      })
      expect(snapshot(s.home)).toEqual(before)
    }
    expect(called).toBe(false)
  })

  // ---- R3-2, R3-3, R3-4, R3-5 ---------------------------------------------------------------------------------------------

  test('R3-2 a join-keys that is a symlink (or not a folder) is refused before anything is made or written through it', async () => {
    const { home } = await joinedToA()
    const elsewhere = tempHome()
    rmSync(join(home, 'join-keys'), { recursive: true })
    symlinkSync(elsewhere, join(home, 'join-keys'))
    const relay = okRelay(home)
    const r = await run(link('b', '--replace'), {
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
    const r2 = await run(link('b', '--replace'), {
      fetch: okRelay(h2).f,
      home: h2,
    })
    expect(r2.json.ok).toBe(false)
    expect(readFileSync(join(h2, 'join-keys'), 'utf8')).toBe('x')
  })

  test('R4-1 private-key bytes never exist under a name outside the denied ones: not during join, replace, undo, rotate or init', async () => {
    const allowed = /^(bridge\.key(\.(next|prev|replaced|undone))?|join-keys)$/ // the guards, the OS sandbox and the media check deny these
    const home = tempHome()
    const p = paths(home)
    const leaks = new Set<string>()
    let staged = 0
    const scan = () => {
      for (const [n, text] of Object.entries(snapshot(home)))
        if (!allowed.test(n) && text.includes('"pkcs8"')) leaks.add(n)
    }
    keyWriteTestSeam.afterStage = (dir) => {
      staged++
      expect(basename(dir)).toBe('join-keys')
      scan()
    }
    try {
      await run(link('a'), { fetch: okRelay(home).f, home })
      await run(link('b', '--replace'), { fetch: okRelay(home).f, home })
      await run(UNDO, { home })
      await prepareRotation(p, 1)
      scan()
      commitRotation(p)
      scan()
    } finally {
      keyWriteTestSeam.afterStage = undefined
    }
    expect([...leaks]).toEqual([])
    expect(staged).toBeGreaterThan(4)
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
    const run2 = () => run(['rotate'], { home: s.home, terminal: true })
    // a join is running (its lock is held)
    writeFileSync(join(s.home, 'join.lock'), 'someone.token\n')
    const before = snapshot(s.home)
    const busy = await run2()
    expect(busy.code).toBe(1)
    expect(snapshot(s.home)).toEqual(before)
    rmSync(join(s.home, 'join.lock'))
    // a change that did not finish: a signed marker that bridge.env backs
    plantCandidate(s.home)
    await plantMarker(s.home, { id: s.swapId, old_key_id: s.idA, new_key_id: s.idB })
    const before2 = snapshot(s.home)
    const open = await run2()
    expect(open.code).toBe(1)
    expect(snapshot(s.home)).toEqual(before2)
    expect(existsSync(join(s.home, 'bridge.key.next'))).toBe(false)
    expect(existsSync(join(s.home, 'join.lock'))).toBe(false) // the guard let go of its lock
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
    const undo = await run(UNDO, { home: s.home })
    expect(undo.json).toMatchObject({ ok: true, host: 'a.example.com' })
    expect(readFileSync(join(s.home, 'bridge.env'), 'utf8')).toBe(s.envA)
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
      const r = await run(link('b'), {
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
    const r = await run(link('b'), { fetch: racing, home })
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
    const relay = okRelay(home)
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
    const r2 = await run(link('relay'), {
      fetch: relay2.f,
      home: home2,
    })
    expect(r2.json.ok).toBe(true)
  })

  test('a lock whose pid is alive (this process, or one of another user) is still held, however old it is', async () => {
    for (const pid of [process.pid, 1]) {
      // pid 1 is alive and, for a user that is not root, not ours to signal (EPERM): still a holder
      const home = tempHome()
      writeFileSync(join(home, 'join.lock'), `${pid}.0123456789abcdef\n`)
      const old = new Date(Date.now() - 20 * 60_000)
      utimesSync(join(home, 'join.lock'), old, old)
      const relay = okRelay(home)
      const r = await run(link('relay'), { fetch: relay.f, home })
      expect(r.json, `pid ${pid}`).toEqual({
        ok: false,
        why: 'Another join is already running. Wait a moment and try again.',
      })
      expect(relay.seen).toEqual([])
      expect(readFileSync(join(home, 'join.lock'), 'utf8')).toBe(`${pid}.0123456789abcdef\n`) // not removed
    }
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
    const j = await run(link('b'), {
      fetch: okRelay(s.home).f,
      home: s.home,
    })
    expect(j.json.ok).toBe(true)
  })

  test('a failed server check leaves the unfinished change alone', async () => {
    const s = await unrepairable()
    const before = snapshot(s.home)
    const relay = fakeRelay(
      () => s.home,
      () => ({ ok: true }),
      200,
      401,
    )
    const r = await run(['join', '--discard-unfinished', '--json'], { fetch: relay.f, home: s.home })
    expect(r.json.ok).toBe(false)
    expect(snapshot(s.home)).toEqual(before)
  })

  test('an agent session cannot discard an unfinished join', async () => {
    const agent = await run(['join', '--discard-unfinished', '--json'], { env: { CLAUDECODE: '1' } })
    expect(agent.json).toEqual({ ok: false, why: JOIN_WHY.agent })
  })

  // ---- an unverifiable marker NEVER drives a key or address change: discard only moves it aside (join-keys/join.swap.discarded-*) ----------

  /** A fetch that fails, and counts. */
  const down = (calls: { n: number } = { n: 0 }) =>
    (async () => {
      calls.n++
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
  const keyIdIn = (home: string, name: string) => JSON.parse(readFileSync(join(home, name), 'utf8')).key_id as string
  const setUrl = (home: string, url: string) =>
    writeFileSync(
      join(home, 'bridge.env'),
      readFileSync(join(home, 'bridge.env'), 'utf8').replace(/TALOS_APP_RELAY_URL=\S+/, `TALOS_APP_RELAY_URL=${url}`),
    )
  const discard = (home: string, f: typeof fetch) => run(['join', '--discard-unfinished', '--json'], { fetch: f, home })

  /** A swap in flight: `join B --replace` moved the key (B) but not the address (A). Notes and the kept key (A) are in place. */
  async function inFlight() {
    const s = await replacedToB()
    setUrl(s.home, 'https://a.example.com')
    return s
  }

  // ---- every need has an exit: discard answers `undo` only when --undo works, else `rejoin`; and the owner walks each to a working state ----

  const planted = (home: string) => writeFileSync(join(home, 'join.swap'), '{"kind":"join","truncated')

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
    expect((await run(UNDO, { home: s.home })).json.ok).toBe(false)
    expect(keyIdIn(s.home, 'bridge.key')).toBe(s.idB)
    expect(existsSync(join(s.home, 'join.swap'))).toBe(false)
  })

  test("--undo run again after a kill never overwrites bridge.key.undone (the only copy of the new server's key)", async () => {
    const s = await replacedToB()
    // the kill: the key B was set aside, the kept key A restored, then the process died (marker, notes and replaced still there)
    writeFileSync(join(s.home, 'bridge.key.undone'), readFileSync(join(s.home, 'bridge.key'), 'utf8'))
    const undoneBefore = readFileSync(join(s.home, 'bridge.key.undone'), 'utf8')
    writeFileSync(join(s.home, 'bridge.key'), s.keyA)
    await plantMarker(s.home, { kind: 'undo', id: s.swapId, old_key_id: s.idA, new_key_id: s.idB })
    const r = await run(UNDO, { home: s.home })
    expect(r.json.ok).toBe(true)
    expect(readFileSync(join(s.home, 'bridge.key.undone'), 'utf8')).toBe(undoneBefore)
    expect(fields(s.home, 'bridge.key.undone').key_id).toBe(s.idB)
    expect(readFileSync(join(s.home, 'bridge.key'), 'utf8')).toBe(s.keyA)
    expect(readFileSync(join(s.home, 'bridge.env'), 'utf8')).toBe(s.envA)
    // and a plain second --undo is "nothing to undo" and touches nothing
    const before = snapshot(s.home)
    expect((await run(UNDO, { home: s.home })).json.ok).toBe(false)
    expect(snapshot(s.home)).toEqual(before)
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
    const r = await run(link('relay'), {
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
    const r = await run(link('relay'), { fetch: huge, home })
    expect(r.json).toEqual({ ok: false, why: "Can't reach that server. Check the link and your internet connection." })
    expect(existsSync(join(home, 'bridge.env'))).toBe(false)
  })

  test('a repair does not run once the lock is no longer ours (no rollback on a stolen lock), and changes nothing', async () => {
    const s = await replacedToB()
    plantCandidate(s.home)
    await plantMarker(s.home, { id: s.swapId, old_key_id: s.idA, new_key_id: s.idB }) // a repairable, died swap
    const p = paths(s.home)
    const lock = takeLock(p)
    if (!lock) throw new Error('no lock')
    writeFileSync(join(s.home, 'join.lock'), 'someone-else.token\n') // another process took over
    const before = snapshot(s.home)
    await expect(repairSwap(p, false, lock)).rejects.toThrow(/lock was lost/)
    expect(snapshot(s.home)).toEqual(before)
    expect(fields(s.home).key_id).toBe(s.idB) // bridge.key was not put back from .replaced
  })

  test('a key made for another host (or by init, for none) is never shown to a new server, even with no address saved', async () => {
    const home = tempHome()
    const p = paths(home)
    await ensureBridgeKey(p) // what `talos-app init` leaves: a key made for no host in particular
    const keyInit = JSON.parse(readFileSync(p.bridgeKey, 'utf8'))
    const relay = okRelay(home)
    const r = await run(link('b'), { fetch: relay.f, home })
    expect(r.json.ok).toBe(true)
    expect(relay.seen[0]?.body.pubkey).not.toBe(keyInit.public)
    expect(fields(home).for_host).toBe('b.example.com')
    expect(fields(home, 'bridge.key.replaced').key_id).toBe(keyInit.key_id)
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
    const relay = okRelay(home)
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
})

describe('talos-app join: the running bridge is restarted onto the new key (#1415)', () => {
  test('a --replace that succeeds requests a restart', async () => {
    const home = tempHome()
    await run(link('a'), { fetch: okRelay(home).f, home })
    const r = await run(link('b', '--replace'), {
      fetch: okRelay(home).f,
      home,
      restartBridge: () => 'asked',
    })
    expect(r.json).toMatchObject({ ok: true, restart: 'asked' })
  })
})

describe('talos-app join --replace on the server this Mac is already on', () => {
  test('a Mac joined normally to this server and told --replace there: a NEW key, vouched for by the key in use', async () => {
    const home = tempHome()
    const first = okRelay(home)
    await run(link('b'), { fetch: first.f, home })
    const current = JSON.parse(readFileSync(join(home, 'bridge.key'), 'utf8')).public as string
    const again = okRelay(home)
    expect((await run(link('b', '--replace'), { fetch: again.f, home })).json.ok).toBe(true)
    const body = (again.seen[0] as Seen).body
    expect(body.pubkey).not.toBe(current)
    expect(await verifyJoinReplace(current, 'b.example.com', CODE, body.pubkey, body.replace_sig as string)).toBe(true)
    expect(await verifyJoinReplace(current, 'b.example.com', CODE, current, body.replace_sig as string)).toBe(false) // for THIS new key
    expect(JSON.parse(readFileSync(join(home, 'bridge.key'), 'utf8')).public).toBe(body.pubkey)
  })

  test('after a same-server --replace there is nothing to undo: the old key is dead on the relay, so none is kept or offered', async () => {
    const home = tempHome()
    const relay = okRelay(home)
    await run(link('b'), { fetch: relay.f, home })
    expect((await run(link('b', '--replace'), { fetch: relay.f, home })).json.ok).toBe(true)
    const keyNow = readFileSync(join(home, 'bridge.key'), 'utf8')
    const env = readFileSync(join(home, 'bridge.env'), 'utf8')
    expect(env).not.toMatch(/TALOS_APP_RELAY_URL_PREV=(?!-\s*$)/m) // unset or a dash: the app offers no undo
    expect(existsSync(join(home, 'bridge.key.replaced'))).toBe(false)
    const undo = await run(UNDO, { fetch: relay.f, home })
    expect(undo.json).toEqual({ ok: false, why: 'There is nothing to undo.' })
    expect(readFileSync(join(home, 'bridge.key'), 'utf8')).toBe(keyNow)
  })

  test('moving to another server with --replace sends no proof (the old key is for another relay)', async () => {
    const home = tempHome()
    const a = okRelay(home)
    await run(link('a'), { fetch: a.f, home })
    const b = okRelay(home)
    await run(link('b', '--replace'), { fetch: b.f, home })
    expect((b.seen[0] as Seen).body.replace_sig).toBeUndefined()
  })
})
