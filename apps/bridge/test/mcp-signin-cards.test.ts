// gate-reads: apps/bridge/src/*
// The "Sign in to <server>" card and the thread's note (src/mcp-signin-cards.ts): raised by the bridge only, once while a
// server needs it, with no sign-in address in the row. Main's host is played by the test: it writes the list (session/mcp-signin-needs.ts).
import { describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { nullLogger } from '../src/log.ts'
import { MCP_CARD_RETRY_MS, raiseMcpSignInCards } from '../src/mcp-signin-cards.ts'
import { unsettledOf, writeMcpNeeds, writeThreadNeeds } from '../src/session/mcp-signin-needs.ts'
import { testTempDir } from './temp-dirs.ts'

const E1 = '11111111-2222-3333-4444-555555555551'
const E2 = '11111111-2222-3333-4444-555555555552'

function rig() {
  const home = testTempDir('talos-mcpcards-')
  mkdirSync(join(home, 'run'), { recursive: true })
  let at = 1_700_000_000_000
  const rows: { text?: string; thread_id?: string; actions?: unknown }[] = []
  let failPost = false
  const live = (epoch: string) =>
    writeFileSync(join(home, 'run/main-sdk-live'), JSON.stringify({ session: 'main-sdk', at, epoch, busy: false }))
  const ctx = {
    paths: { home },
    env: { mainSdk: true },
    clock: { now: () => at, setTimeout() {}, clearTimeout() {} },
    log: nullLogger,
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
    ctx,
    needs: (epoch: string, servers: { name: string; host?: string }[], unsettled?: string[]) =>
      writeMcpNeeds(home, { epoch, at, servers, unsettled }),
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

const docs = ['claude.ai Canva', 'Team Docs'].map((name) => ({ name, host: 'mcp.example.com' }))

describe('the sign-in card', () => {
  test('the card hides the address and neither it nor the thread note repeats after restart', async () => {
    const r = rig()
    r.needs(E1, docs)
    await r.tick()
    expect(r.rows).toHaveLength(1)
    expect(r.rows[0]).toMatchObject({
      thread_id: 'general',
      actions: [{ kind: 'mcp_signin', server: 'Team Docs', host: 'mcp.example.com' }],
    })
    const row = JSON.stringify(r.rows[0])
    expect(row).not.toContain('url')
    expect(row).not.toContain('authorize')
    writeThreadNeeds(r.home, 'work', ['claude.ai Canva', 'Team Docs'])
    await r.tick()
    expect(r.rows[1]?.thread_id).toBe('work')
    const restarted = { ...(r.ctx as object) } as never
    await raiseMcpSignInCards(restarted)
    r.set(r.now() + 1, E2) // Main's next turn: a new epoch, the same server
    r.needs(E2, [], unsettledOf([{ name: 'Team Docs', status: 'pending' }])) // Main restarted and it still connects
    await r.tick()
    r.needs(E2, docs)
    await r.tick()
    expect(r.rows).toHaveLength(2)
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
