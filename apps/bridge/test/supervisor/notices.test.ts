// What the owner is told, and how: the notice text and the phone line.
import { describe, expect, it } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { fakeClock } from '@talos-app/testkit'
import {
  cleanAgentName,
  type Notice,
  noticeFor,
  ownerTeller,
  phoneThread,
  readAppConfig,
  viewCommand,
} from '../../src/supervisor/notices.ts'

const VIEW = viewCommand('talos', '/h/tmux.conf', 'agent')
const must = (n: Notice | null) => {
  if (!n) throw new Error('no notice')
  return n
}

describe('the notices', () => {
  it('a stop that needs the owner tells the phone too; the owner’s own stop tells nobody', () => {
    const loop = noticeFor({ kind: 'stopped', reason: 'crash_loop' }, 'Ada', '14:05', VIEW)
    expect(loop).toMatchObject({ notice: 'crash_loop', phone: "Ada's session stopped restarting at 14:05" })
    const clean = noticeFor({ kind: 'stopped', reason: 'clean_exit_loop' }, null, '14:05', VIEW)
    expect(clean?.phone).toBe('Your agent keeps exiting cleanly, so Talos stopped it at 14:05')
    expect(noticeFor({ kind: 'stopped', reason: 'user' }, 'Ada', '14:05', VIEW)).toBeNull()
    expect(noticeFor({ kind: 'stopped', reason: 'resume_missing' }, 'Ada', '14:05', VIEW)?.phone).toBe(
      "Ada's last conversation can't be resumed, so Talos stopped it and changed nothing. Start a new conversation on the computer it runs on (14:05)",
    )
  })
  it('needs-you says what and where; after an unattended restart the phone hears it too', () => {
    const n = must(noticeFor({ kind: 'needs_you', needs: { kind: 'dialog', dialog: 'trust' } }, 'Ada', '9:00', VIEW))
    expect(n.body).toContain('folder-trust')
    expect(n.body).toContain(VIEW)
    expect(n.phone).toBeNull()
    const away = must(
      noticeFor({ kind: 'needs_you', needs: { kind: 'confirm_cold_start' }, unattended: true }, 'Ada', '09:00', VIEW),
    )
    expect(away.phone).toBe('Ada restarted after a crash and is waiting for you on the computer (09:00)')
  })
  it('Main on the usage-limit screen: what kind of limit, the reset and the way on; never "answer"', () => {
    const n = must(
      noticeFor(
        {
          kind: 'needs_you',
          needs: { kind: 'usage_limit', model: 'Fable', limit: 'model', resets: '4pm (Europe/Paris)' },
        },
        'Ada',
        '9:00',
        VIEW,
      ),
    )
    expect(n.body).toBe(
      `Ada hit the usage limit for Fable. It resets 4pm (Europe/Paris). Talos pressed nothing on that screen: some of its options spend money or change your plan. To go on now, press Esc in its pane (${VIEW}), then /model <another model>.`,
    )
    for (const w of ['answer', 'approve', 'accept', 'confirm']) expect(n.body.toLowerCase()).not.toContain(w)
    // a limit for every model: says so, and never advises another model
    const weekly = must(
      noticeFor(
        { kind: 'needs_you', needs: { kind: 'usage_limit', model: null, limit: 'weekly', resets: null } },
        'Ada',
        '9:00',
        VIEW,
      ),
    )
    expect(weekly.body).toContain('Ada hit its weekly limit, which covers every model.')
    expect(weekly.body).not.toContain('/model')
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
    expect(bridge.body).toBe('Ada is running but its Talos bridge did not start. See why: talos-app supervise status')
    expect(cleanAgentName('A\nB\u0007C')).toBe('A B C')
    expect(cleanAgentName('x'.repeat(60))).toHaveLength(40)
    expect(cleanAgentName(null)).toBe('Your agent')
  })
  it('a restart that gave up tells the phone; a plain failed start does not', () => {
    const gave = noticeFor({ kind: 'stopped', reason: 'start_failed', gaveUp: true }, 'Ada', '14:05', VIEW)
    expect(gave?.phone).toBe('Ada stopped and could not be restarted, so Talos gave up at 14:05')
    expect(noticeFor({ kind: 'stopped', reason: 'start_failed' }, 'Ada', '14:05', VIEW)?.phone).toBe(
      "Talos couldn't start Ada (14:05). The reason is on the computer it runs on",
    )
  })
  it('a start that stalls is a line in the thread, with no attach command and no terminal', () => {
    const n = must(noticeFor({ kind: 'needs_you', needs: { kind: 'start_stalled' } }, 'Ada', '14:05', VIEW))
    expect(n.phone).toBe(
      "Ada hasn't finished starting after 2 minutes. Talos left it as it is, so it needs a restart on the computer it runs on (14:05)",
    )
    for (const e of [
      { kind: 'needs_you', needs: { kind: 'start_stalled' } },
      { kind: 'stopped', reason: 'resume_missing' },
      { kind: 'stopped', reason: 'start_failed' },
    ] as const) {
      const phone = must(noticeFor(e, 'Ada', '14:05', VIEW)).phone ?? ''
      expect(phone).not.toMatch(/tmux|attach|terminal|pane|ssh/i)
      expect(phone).not.toContain(VIEW)
    }
  })
  it('a blocked crash restart tells the phone; a blocked owner start does not', () => {
    const b = [{ resource: 'channels' as const, holderPid: 9, sessionPid: 9, folder: '/x' }]
    expect(noticeFor({ kind: 'blocked', blockers: b, afterCrash: true }, 'Ada', '14:05', VIEW)?.phone).toContain(
      'could not restart it',
    )
    expect(noticeFor({ kind: 'blocked', blockers: b }, 'Ada', '14:05', VIEW)?.phone).toBeNull()
  })
  it('restarted says "resumed" only when it resumed', () => {
    expect(noticeFor({ kind: 'restarted_after_crash', resumed: false }, 'Ada', '', VIEW)?.body).toBe(
      'Ada restarted after a crash',
    )
  })
  it('the view command names this supervisor’s socket and quotes a path with a space', () => {
    expect(viewCommand('talos-live', '/home/alex/My Talos/tmux.conf', 'agent')).toBe(
      "tmux -L talos-live -f '/home/alex/My Talos/tmux.conf' -u attach-session -t =agent",
    )
  })
  it('reads the agent’s name and default thread from config.json, nothing else', () => {
    expect(readAppConfig({ agent: { name: 'Ada' }, default_thread: 'general' })).toEqual({
      agentName: 'Ada',
      defaultThread: 'general',
    })
    expect(readAppConfig({ agent: { name: 3 } })).toEqual({ agentName: null, defaultThread: null })
    expect(readAppConfig(undefined)).toEqual({ agentName: null, defaultThread: null })
  })
  // the sandbox breaker's #3: a damaged config.json crash-looped Main and the phone line was skipped ("no default thread")
  it('the phone line goes to the default thread, and to the inbox when config.json has none or cannot be read', () => {
    expect(phoneThread({ defaultThread: 'general' })).toBe('general')
    expect(phoneThread({ defaultThread: null })).toBe('inbox')
    expect(phoneThread({ defaultThread: '--relay-url' })).toBe('inbox') // never a value that is not a thread id
  })
})

describe('a stopped sdk line (#2090)', () => {
  it('maps to could_not_start with the same words for the banner and the phone; a plain one is still restored', () => {
    const n = must(
      noticeFor(
        { kind: 'sdk_line', text: 'Main could not find its configured Claude executable', stopped: true },
        'Ada',
        '14:05',
        VIEW,
      ),
    )
    expect(n).toEqual({
      notice: 'could_not_start',
      title: "Talos couldn't start",
      body: 'Main could not find its configured Claude executable',
      phone: 'Main could not find its configured Claude executable',
    })
    expect(must(noticeFor({ kind: 'sdk_line', text: 'API is back' }, 'Ada', '14:05', VIEW))).toEqual({
      notice: 'restored',
      title: 'Talos',
      body: 'API is back',
      phone: 'API is back',
    })
  })

  it('ownerTeller sends the phone line again after a failed post, with the same frame, and says the clock time from its clock', async () => {
    const home = (await import('../helpers.ts')).tempHome()
    mkdirSync(home, { recursive: true })
    const clock = fakeClock('2026-03-02T10:00:00.000Z')
    const frames: Array<Parameters<NonNullable<Parameters<typeof ownerTeller>[0]['postFrame']>>[0]> = []
    let down = true
    const audits: string[] = []
    const tell = ownerTeller({
      home,
      view: VIEW,
      audit: (e, f) => audits.push(`${e} ${JSON.stringify(f)}`),
      clock,
      mainRunning: () => false,
      postFrame: async (f) => {
        frames.push(f)
        if (down) throw new Error('getaddrinfo EAI_AGAIN relay.example.com')
      },
    })
    tell({ kind: 'stopped', reason: 'start_failed' })
    for (let i = 0; i < 20; i++) await Promise.resolve()
    expect(frames).toHaveLength(1)
    const hhmm = `${String(new Date(clock.now()).getHours()).padStart(2, '0')}:${String(new Date(clock.now()).getMinutes()).padStart(2, '0')}`
    expect(frames[0]?.message.text).toContain(`(${hhmm})`)
    down = false
    clock.advance(5000)
    for (let i = 0; i < 20; i++) await Promise.resolve()
    expect(frames).toHaveLength(2)
    expect(frames[1]).toBe(frames[0])
    expect(audits.at(-1)).toBe('post {"ok":"1","try":"2"}')
    expect(clock.pending).toBe(0)
  })
})
