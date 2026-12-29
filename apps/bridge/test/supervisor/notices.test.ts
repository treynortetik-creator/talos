// What the owner is told, and how: the notice text and the phone line.
import { describe, expect, it } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { SIGN_IN_HERE_LINE } from '../../src/local-lines.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import {
  cleanAgentName,
  type Notice,
  noticeFor,
  ownerTeller,
  phoneThread,
  viewCommand,
} from '../../src/supervisor/notices.ts'

const VIEW = viewCommand('talos', '/h/tmux.conf', 'agent')
const must = (n: Notice | null) => {
  if (!n) throw new Error('no notice')
  return n
}

describe('the notices', () => {
  it('a stop that needs the owner tells the phone too; the owner’s own stop tells nobody', () => {
    const real = superviseHost.platform
    superviseHost.platform = 'linux' // a Mac has the app's own words
    const loop = noticeFor({ kind: 'stopped', reason: 'crash_loop' }, 'Ada', '14:05', VIEW)
    superviseHost.platform = real
    expect(loop).toMatchObject({ notice: 'crash_loop', phone: "Ada's session stopped restarting at 14:05" })
    const clean = noticeFor({ kind: 'stopped', reason: 'clean_exit_loop' }, null, '14:05', VIEW)
    expect(clean?.phone).toBe('Your agent keeps exiting cleanly, so Talos stopped it at 14:05')
    expect(noticeFor({ kind: 'stopped', reason: 'user' }, 'Ada', '14:05', VIEW)).toBeNull()
    expect(noticeFor({ kind: 'stopped', reason: 'resume_missing' }, 'Ada', '14:05', VIEW)?.phone).toBe(
      "Ada's last conversation can't be resumed, so Talos stopped it and changed nothing. Start a new conversation on the computer it runs on (14:05)",
    )
  })
  it('the bridge reason (log text) never goes into a banner, and a name is cleaned', () => {
    const bridge = must(
      noticeFor(
        { kind: 'needs_you', needs: { kind: 'bridge_not_live', reason: '<a href="x">click</a>' } },
        'Ada',
        '',
        VIEW,
      ),
    )
    expect(bridge.body).toBe(
      'Ada is running but cannot reach your Talos app. To see why, run this on the computer Talos runs on:\ntalos-app supervise status',
    )
    expect(cleanAgentName('A\nB\u0007C')).toBe('A B C')
    expect(cleanAgentName('x'.repeat(60))).toHaveLength(40)
    expect(cleanAgentName(null)).toBe('Your agent')
  })
})

it('with no server, a signed-out Claude is told once in the chat on this Mac, without a command', async () => {
  const { paths } = await import('../../src/config.ts')
  const { openHistory } = await import('../../src/history-store.ts')
  const home = (await import('../helpers.ts')).tempHome()
  mkdirSync(home, { recursive: true })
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
