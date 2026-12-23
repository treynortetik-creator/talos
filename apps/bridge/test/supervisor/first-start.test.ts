// Main's first start with nobody at the pane (supervisor/first-start.ts), on the real Claude Code 2.1.322 captures
// (apps/desktop/Tests/Fixtures/real-first-start-2.1.322, README). Nothing is built by hand unless the test says SYNTHETIC.
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  decideFirstStart,
  type FirstStartContext,
  type FirstStartScreen,
  firstStartScreen,
} from '../../src/supervisor/first-start.ts'
import { parseCapture } from '../../src/supervisor/tmux-commands.ts'

const FIX = resolve(import.meta.dir, '../../../desktop/Tests/Fixtures')
const rows = (name: string, dir = 'real-first-start-2.1.322') =>
  parseCapture(readFileSync(resolve(FIX, dir, `${name}.txt`), 'utf8'))

const ctx = (over: Partial<FirstStartContext> = {}): FirstStartContext => ({
  agentDir: '/home/talos/talos-agent',
  talosFolder: true,
  approved: true,
  launchChannels: ['server:talos-app'],
  clients: [],
  sinceSpawnMs: 5_000,
  startKind: 'cold',
  answered: new Set(),
  moves: new Map(),
  ...over,
})

type Listed = Extract<FirstStartScreen, { rows: string[] }>

/** The screen after `key`, for a list whose cursor moves one row (SYNTHETIC: the cursor moved by hand, nothing else changed). */
function moved(s: Listed, key: 'Up' | 'Down'): Listed {
  const h = s.rows.findIndex((r) => r.startsWith('❯'))
  const to = key === 'Down' ? h + 1 : h - 1
  const out = [...s.rows]
  out[h] = `  ${(out[h] as string).slice(1).trim()}`
  out[to] = `❯ ${(out[to] as string).trim()}`
  return { ...s, rows: out } as Listed
}

describe('what is answered, and how', () => {
  it('trust: not without the root approval, the .talos-version mark, or for another folder', () => {
    const s = firstStartScreen(rows('trust'))
    expect(decideFirstStart(s, ctx({ approved: false }))).toMatchObject({ wait: 'trust' })
    expect(decideFirstStart(s, ctx({ talosFolder: false }))).toMatchObject({ wait: 'trust' })
    expect(decideFirstStart(s, ctx({ agentDir: '/home/talos/other' }))).toMatchObject({ wait: 'trust' })
  })
  it('MCP consent: Up twice to "Use this MCP server", then Enter; only for exactly talos-app', () => {
    const s = firstStartScreen(rows('mcp-consent')) as Listed
    expect(decideFirstStart(s, ctx())).toEqual({ key: 'Up', kind: 'mcp_consent' })
    const once = moved(s, 'Up')
    expect(decideFirstStart(once, ctx())).toEqual({ key: 'Up', kind: 'mcp_consent' })
    expect(decideFirstStart(moved(once, 'Up'), ctx())).toEqual({ key: 'Enter', kind: 'mcp_consent' })
    expect(decideFirstStart({ ...s, servers: ['talos-app2'] } as FirstStartScreen, ctx())).toMatchObject({
      wait: 'mcp_consent',
    })
    expect(decideFirstStart({ ...s, servers: null } as FirstStartScreen, ctx())).toMatchObject({ wait: 'mcp_consent' })
    expect(decideFirstStart(s, ctx({ approved: false }))).toMatchObject({ wait: 'mcp_consent' })
  })
})
