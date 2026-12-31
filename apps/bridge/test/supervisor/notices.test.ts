// What the owner is told, and how: the notice text and the phone line.
import { describe, expect, it } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeClock } from '@talos-app/testkit'
import { SIGN_IN_HERE_LINE } from '../../src/local-lines.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import { cleanAgentName, noticeFor, ownerTeller, phoneThread, viewCommand } from '../../src/supervisor/notices.ts'
import { tempHome } from '../helpers.ts'

const VIEW = viewCommand('talos', '/h/tmux.conf', 'agent')

describe('the notices', () => {
  it('a stop that needs the owner tells the phone too; the owner’s own stop tells nobody', () => {
    const home = tempHome()
    writeFileSync(join(home, 'config.json'), JSON.stringify({ default_thread: 'general', agent: { name: 'A\nB' } }))
    const clock = fakeClock(new Date(2026, 0, 1, 14, 5).toISOString())
    const stop = { kind: 'stopped', reason: 'user' } as const
    expect(noticeFor(stop, null, '', VIEW)).toBeNull()
    const real = superviseHost.platform
    try {
      const crash = { kind: 'stopped', reason: 'crash_loop' } as const
      expect(noticeFor(crash, null, '', VIEW)?.notice).toBe('crash_loop')
      for (const platform of ['linux', 'darwin']) {
        superviseHost.platform = platform
        const sent: unknown[] = []
        const tell = ownerTeller({
          home,
          view: VIEW,
          clock,
          audit: () => {},
          postFrame: async (f) => sent.push(f.message),
        })
        tell(stop)
        expect(sent).toEqual([])
        tell(crash)
        const words = platform === 'darwin' ? /stopped.*Mac.*start/i : /A B.*stopped restart.*14:05/i
        expect(sent).toMatchObject([{ author: 'system', thread_id: 'general', text: expect.stringMatching(words) }])
      }
    } finally {
      superviseHost.platform = real
    }
    const missing = noticeFor({ kind: 'stopped', reason: 'resume_missing' }, 'A', '14:05', VIEW)
    expect(missing?.notice).toBe('resume_failed')
    expect(missing?.phone).toMatch(/A.*can.t be resumed.*stopped.*14:05/)
    expect(missing?.phone).toMatch(/changed nothing.*new conversation.*computer/i)
  })
  it('the bridge reason (log text) never goes into a banner, and a name is cleaned', () => {
    const needs = { kind: 'bridge_not_live', reason: '<a href="x">click</a>' } as const
    const bridge = noticeFor({ kind: 'needs_you', needs }, 'A\nB', '', VIEW)
    expect(bridge?.notice).toBe('needs_you')
    expect(bridge?.body).toMatch(/A B.*cannot reach.*\ntalos-app supervise status/)
    expect(bridge?.body).not.toMatch(/href|click|<a/)
    expect(cleanAgentName('A\nB\u0007C')).toBe('A B C')
    expect(cleanAgentName('x'.repeat(60))).toHaveLength(40)
    expect(cleanAgentName(null)).toBe('Your agent')
  })
})

it('with no server, a signed-out Claude is told once in the chat on this Mac, without a command', async () => {
  const { paths } = await import('../../src/config.ts')
  const { openHistory } = await import('../../src/history-store.ts')
  const home = tempHome()
  const relay = process.env.TALOS_APP_RELAY_URL
  delete process.env.TALOS_APP_RELAY_URL
  try {
    const tell = ownerTeller({ home, view: VIEW, audit: () => {}, mainRunning: () => false })
    for (let i = 0; i < 2; i++) {
      tell({ kind: 'sdk_line', text: 'Sign in using `claude auth login`.', stopped: true, signIn: true })
      for (let j = 0; j < 20; j++) await Promise.resolve()
    }
    const store = openHistory(paths(home).historyDb)
    const rows = store.page({ thread_id: phoneThread({ defaultThread: null }), limit: 5 }).messages
    store.close()
    expect(rows.map((r) => [r.author, r.text])).toEqual([['system', SIGN_IN_HERE_LINE]])
    expect(SIGN_IN_HERE_LINE).not.toContain('claude auth')
  } finally {
    if (relay !== undefined) process.env.TALOS_APP_RELAY_URL = relay
  }
})
