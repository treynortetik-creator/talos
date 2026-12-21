// gate-reads: apps/bridge/src/*
// The "Sign in to <server>" card and the thread's "from Main" note (src/mcp-signin-cards.ts): raised by the bridge only, once per (Main epoch,
// server), with no sign-in address in the row. Main's host is played by the test: it writes the list (session/mcp-signin-needs.ts).
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MessageAction } from '@talos-app/protocol'
import { MCP_CARD_RETRY_MS, raiseMcpSignInCards } from '../src/mcp-signin-cards.ts'
import { writeMcpNeeds, writeThreadNeeds } from '../src/session/mcp-signin-needs.ts'

const E1 = '11111111-2222-3333-4444-555555555551'
const E2 = '11111111-2222-3333-4444-555555555552'
const homes: string[] = []
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})

function rig(mainSdk = true) {
  const home = mkdtempSync(join(tmpdir(), 'talos-mcpcards-'))
  homes.push(home)
  mkdirSync(join(home, 'run'), { recursive: true })
  let at = 1_700_000_000_000
  const rows: { text?: string; thread_id?: string; actions?: unknown }[] = []
  const logs: string[] = []
  let failPost = false
  const live = (epoch: string) =>
    writeFileSync(join(home, 'run/main-sdk-live'), JSON.stringify({ session: 'main-sdk', at, epoch, busy: false }))
  const ctx = {
    paths: { home },
    env: { mainSdk },
    clock: { now: () => at, setTimeout() {}, clearTimeout() {} },
    log: {
      debug() {},
      info() {},
      warn: (...a: unknown[]) => void logs.push(JSON.stringify(a)),
      error() {},
      security() {},
    },
    config: { config: { default_thread: 'general' }, thread: (id: string) => ({ id, name: id }) },
    schedules: undefined,
    store: {
      addMessage: (m: { text?: string; thread_id?: string; actions?: unknown }) => {
        if (failPost) throw new Error('store down')
        rows.push(m)
      },
      outboxGet: () => undefined,
      deleteMessage() {},
    },
    transport: { sendDurable: async () => undefined },
  } as never
  live(E1)
  return {
    home,
    rows,
    logs,
    ctx,
    live: (e: string) => live(e),
    needs: (epoch: string, servers: { name: string; host?: string }[]) => writeMcpNeeds(home, { epoch, at, servers }),
    tick: () => raiseMcpSignInCards(ctx),
    // a long jump on the fake clock, and the live file kept fresh (it goes stale after a minute)
    set: (ms: number, epoch = E1) => {
      at = ms
      live(epoch)
    },
    now: () => at,
    failPost: (v: boolean) => {
      failPost = v
    },
  }
}

const docs = [{ name: 'docs', host: 'mcp.example.com' }]

describe('the sign-in card (R1-4, R1-7)', () => {
  test('a server that needs a sign-in at init gets one card, with its name and host and no address', async () => {
    const r = rig()
    r.needs(E1, docs)
    await r.tick()
    expect(r.rows).toHaveLength(1)
    expect(r.rows[0]).toMatchObject({
      text: 'Sign in to docs',
      thread_id: 'general',
      actions: [{ kind: 'mcp_signin', server: 'docs', host: 'mcp.example.com' }],
    })
    const row = JSON.stringify(r.rows[0])
    expect(row).not.toContain('url')
    expect(row).not.toContain('authorize')
    // the action is one the app's own schema takes
    expect(MessageAction.safeParse(((r.rows[0]?.actions ?? []) as unknown[])[0]).success).toBe(true)
  })

  test('a second look in the same epoch raises nothing; a new epoch (Main restarted) raises it again', async () => {
    const r = rig()
    r.needs(E1, docs)
    await r.tick()
    await r.tick()
    r.needs(E1, docs)
    await r.tick()
    expect(r.rows).toHaveLength(1)
    r.live(E2)
    await r.tick() // the list is still the old epoch's: nothing yet
    expect(r.rows).toHaveLength(1)
    r.needs(E2, docs)
    await r.tick()
    expect(r.rows).toHaveLength(2)
    await r.tick()
    expect(r.rows).toHaveLength(2)
  })

  test('a list from another epoch than Main is running never raises a card', async () => {
    const r = rig()
    r.needs(E2, docs)
    await r.tick()
    expect(r.rows).toHaveLength(0)
  })

  test('without SDK Main nothing is read or posted', async () => {
    const r = rig(false)
    r.needs(E1, docs)
    await r.tick()
    expect(r.rows).toHaveLength(0)
  })

  test('a card the store would not take is tried again after a short wait, not at every look', async () => {
    const r = rig()
    r.needs(E1, docs)
    r.failPost(true)
    await r.tick()
    expect(r.rows).toHaveLength(0)
    r.failPost(false)
    await r.tick()
    expect(r.rows).toHaveLength(0)
    r.set(r.now() + MCP_CARD_RETRY_MS + 1)
    await r.tick()
    expect(r.rows).toHaveLength(1)
  })
})

describe('the open-card map does not go stale (R1-2)', () => {
  test('signed in elsewhere: the server leaves the list, and a later need gets a new card', async () => {
    const r = rig()
    r.needs(E1, docs)
    await r.tick()
    r.needs(E1, []) // the host looked again: connected
    await r.tick()
    r.needs(E1, docs) // its login ran out later
    await r.tick()
    expect(r.rows).toHaveLength(2)
  })

  test('after a Main restart the old entry is gone and the new epoch gets its own card', async () => {
    const r = rig()
    r.needs(E1, docs)
    await r.tick()
    r.live(E2)
    r.needs(E2, docs)
    await r.tick()
    expect(r.rows).toHaveLength(2)
  })

  test('a server left signed out gets ONE card for the whole run, however long it runs (never re-raised by age)', async () => {
    const r = rig()
    r.needs(E1, docs)
    const t0 = r.now()
    await r.tick()
    for (const h of [1, 6, 24]) {
      r.set(t0 + h * 3_600_000)
      r.needs(E1, docs) // the host republishes the same list
      await r.tick()
    }
    expect(r.rows).toHaveLength(1)
  })
})

describe('a thread points at Main (R1-8)', () => {
  test('a thread whose session reports a needs-auth server shows one URL-less note, naming Main', async () => {
    const r = rig()
    writeThreadNeeds(r.home, 'trip', ['docs'])
    await r.tick()
    await r.tick()
    expect(r.rows).toHaveLength(1)
    expect(r.rows[0]).toMatchObject({
      text: 'Sign in to docs from Main',
      thread_id: 'trip',
      actions: [{ kind: 'mcp_signin', server: 'docs', thread: 'trip' }],
    })
    expect(JSON.stringify(r.rows[0])).not.toContain('http')
  })

  test('the note comes again only after the thread stopped reporting the server', async () => {
    const r = rig()
    writeThreadNeeds(r.home, 'trip', ['docs'])
    await r.tick()
    writeThreadNeeds(r.home, 'trip', [])
    await r.tick()
    writeThreadNeeds(r.home, 'trip', ['docs'])
    await r.tick()
    expect(r.rows).toHaveLength(2)
  })

  test('the thread list and Main raise separately: the card for Main is not the thread note', async () => {
    const r = rig()
    r.needs(E1, docs)
    writeThreadNeeds(r.home, 'trip', ['docs'])
    await r.tick()
    expect(r.rows.map((x) => x.thread_id).sort()).toEqual(['general', 'trip'])
  })
})

describe('only the bridge raises this card (R1-4 item 5)', () => {
  const srcDir = join(import.meta.dir, '..', 'src')
  const files = (d: string): string[] =>
    readdirSync(d).flatMap((n) =>
      statSync(join(d, n)).isDirectory() ? files(join(d, n)) : n.endsWith('.ts') ? [join(d, n)] : [],
    )
  test("no other source file of the bridge names the 'mcp_signin' action kind, so no agent tool can build the row", () => {
    const named = files(srcDir).filter((f) => readFileSync(f, 'utf8').includes("'mcp_signin'"))
    expect(named.map((f) => f.slice(srcDir.length + 1))).toEqual(['mcp-signin-cards.ts'])
  })
})
