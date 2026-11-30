// The thread-session manager (P3d2) on a fake host and a fake clock: start, ready, live, park, stop, crash, wakes, the
// session-not-saved rule. Temp Talos home for the shared files; nothing is launched.
// Scenarios: what the pane tells the owner, the status workers.json carries and the turn look. Each one's effects are compared with its golden trace (trace.ts); the hooks are scenario-hooks.ts.
import { expect } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CLAIM_DEADLINE_MS,
  DIALOG_CARD_WAIT_MS,
  WORKER_POINTER,
  WORKER_POINTER_TEXT,
  WORKER_TIMING,
  type WorkerEntryT,
} from '@talos-app/protocol'
import { parseCapture } from '../../src/supervisor/tmux-commands.ts'
import { workerDir, workersJsonPath, writeControl, writeWake } from '../../src/worker/files.ts'
import { restored } from '../../src/worker-lifecycle/owed-pointer.ts'
import { adoptedGone, stoppedWhy, turnLook, withTurnLost } from '../../src/worker-lifecycle/worker-status.ts'
import { live, setup, TRIP } from './harness.ts'
import { useScenarioHooks } from './scenario-hooks.ts'
import { describe, it } from './trace.ts'

useScenarioHooks()

describe('what a worker’s pane tells the owner (P3d3, part 4b-i)', () => {
  const FIX = join(import.meta.dir, '../../../desktop/Tests/Fixtures')
  const cap = (dir: string, name: string) => parseCapture(readFileSync(join(FIX, dir, `${name}.txt`), 'utf8'))
  const TRUST = cap('real-2.1.319/needs-you-capture', '01-trust-first')
  const BASH = cap('real-2.1.318', 'bash-permission')
  const NAMED = [{ ...TRIP, name: 'Trip' }]
  const wake = (x: ReturnType<typeof setup>) =>
    writeWake(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: ['m_01HZZZZZZZZZZZZZZZZZZZZZZZ'],
      at: new Date(Date.parse('2026-11-10T12:00:00.000Z')).toISOString(),
      reason: 'message',
      action: 'pointer',
    })
  const ticks = async (x: ReturnType<typeof setup>, n: number) => {
    for (let i = 0; i < n; i++) await x.tick()
  }

  it('a dialog at start: its line, the ready timer waits on it, and after start_dialog_s the start fails needs_mac with its line', async () => {
    const x = setup({ threads: NAMED })
    await x.tick()
    await x.m.start('trip')
    x.host().screen = TRUST
    await ticks(x, WORKER_TIMING.dialog_settle_s + 2)
    expect(x.posts).toEqual([
      [
        'trip',
        "This thread's session is waiting on a 'trust this folder' prompt; attach on devbox to answer: talos-app supervise attach trip",
      ],
    ])
    await x.tick(WORKER_TIMING.ready_s + 10)
    expect(x.m.state('trip')).toBe('starting') // the ready timer waits while the dialog is on screen
    await x.tick(WORKER_TIMING.start_dialog_s)
    expect(x.m.state('trip')).toBe('failed')
    expect(x.m.entry('trip')?.error).toMatchObject({ code: 'needs_mac', detail: 'trust this folder' })
    expect(x.host().signals).toContain('SIGKILL')
    expect(x.posts.at(-1)?.[1]).toBe(
      "This thread's session stopped at a question only devbox can answer ('trust this folder'): nobody answered it in 15 minutes. To answer it, run `talos-app supervise restart-thread trip` on devbox, then `talos-app supervise attach trip`.",
    )
    await ticks(x, 3)
    expect(x.posts).toHaveLength(2)
  })
  const freshWake = (x: ReturnType<typeof setup>, id: string) =>
    writeWake(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: [id],
      at: new Date(x.wall()).toISOString(), // a message sent now
      reason: 'message',
      action: 'pointer',
    })
  const failAt = async (x: ReturnType<typeof setup>, screen: string[]) => {
    await x.tick()
    await x.m.start('trip')
    x.host().screen = screen
    await ticks(x, WORKER_TIMING.dialog_settle_s + 2)
    await x.tick(WORKER_TIMING.start_dialog_s + 5)
    x.host().screen = null
  }
  it('a start that met the sign-in screen (failed needs_mac): once Main is signed in, the next message starts it (a Linux box)', async () => {
    let signedIn = false
    const x = setup({ threads: NAMED, mainSignedIn: () => signedIn })
    await failAt(x, cap('real-2.1.318', 'login-not-logged-in'))
    expect(x.m.state('trip')).toBe('failed')
    expect(x.m.entry('trip')?.error).toMatchObject({ code: 'needs_mac', detail: 'sign in' })
    // Main still not signed in: a message is not taken (Main answers), as before
    freshWake(x, 'm_01HZZZZZZZZZZZZZZZZZZZZZZY')
    await ticks(x, 2)
    expect(x.m.state('trip')).toBe('failed')
    // the owner signs Main in: the next message starts the thread, and the old failure is gone
    signedIn = true
    freshWake(x, 'm_01HZZZZZZZZZZZZZZZZZZZZZZX')
    await ticks(x, 2)
    expect(x.m.state('trip')).toBe('starting')
    expect(x.m.entry('trip')?.error ?? null).toBeNull()
  })
  it('signed in or not, nothing else that failed starts on a message: a trust question stays failed', async () => {
    const x = setup({ threads: NAMED, mainSignedIn: () => true })
    await failAt(x, TRUST)
    expect(x.m.entry('trip')?.error).toMatchObject({ code: 'needs_mac', detail: 'trust this folder' })
    freshWake(x, 'm_01HZZZZZZZZZZZZZZZZZZZZZZW')
    await ticks(x, 2)
    expect(x.m.state('trip')).toBe('failed')
  })
  it('a known dialog read exactly is offered in workers.json; the line is the fallback after DIALOG_CARD_WAIT_MS, never with a card', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    x.host().screen = TRUST
    x.host().screenEscaped = cap('real-2.1.319/needs-you-capture', '01-trust-first.ansi')
    await ticks(x, WORKER_TIMING.dialog_settle_s + 1)
    const offered = x.file()?.threads.trip?.dialog
    expect(offered).toMatchObject({ kind: 'trust', options: ['No, exit', 'Yes, I trust this folder'], cursor: 0 })
    expect(x.posts).toHaveLength(0)
    await ticks(x, DIALOG_CARD_WAIT_MS / 1000)
    expect(x.posts).toHaveLength(1)
    // the bridge made a card for the next dialog: its line never goes from here
    x.host().screen = null
    await ticks(x, WORKER_TIMING.dialog_settle_s + 2)
    expect(x.file()?.threads.trip?.dialog).toBeUndefined()
    await x.tick(WORKER_TIMING.notice_debounce_s)
    x.host().screen = TRUST
    await ticks(x, WORKER_TIMING.dialog_settle_s + 1)
    const next = x.file()?.threads.trip?.dialog
    expect(next?.id).not.toBe(offered?.id)
    writeFileSync(
      join(workerDir(x.home, 'trip'), 'dialog-card.json'),
      JSON.stringify({
        v: 1,
        dialog_id: next?.id,
        card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T403',
        at: '2026-11-10T12:00:00Z',
      }),
    )
    await ticks(x, DIALOG_CARD_WAIT_MS / 1000 + 5)
    expect(x.posts).toHaveLength(1)
  })
  it('after the owner’s "No, exit" on the trust question the session ends as that answer: failed with its own words, no crash, no restart', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    x.host().screen = TRUST
    await ticks(x, WORKER_TIMING.dialog_settle_s + 1)
    // what the tap's answer sets (worker-dialogs.ts, tested there): the Enter on "No, exit" was sent
    const w = (x.m as unknown as { workers: Map<string, { offer: { declinedTrust: boolean } }> }).workers.get('trip')
    if (!w) throw new Error('no worker')
    w.offer.declinedTrust = true
    x.host().exit(1)
    await ticks(x, 3)
    expect(x.m.state('trip')).toBe('failed')
    expect(x.m.entry('trip')?.error?.code).toBe('start_failed')
    expect(x.m.entry('trip')?.error?.detail).toContain('chose not to trust')
    expect(x.m.entry('trip')?.restarts ?? []).toEqual([])
    await ticks(x, 30)
    expect(x.m.state('trip')).toBe('failed') // never restarted by itself
  })
  it('the bypass disclaimer and the development-channels question on a thread: offered as cards; with no card the line names no terminal and no command', async () => {
    const BYPASS = cap('real-2.1.318', 'bypass-disclaimer')
    const DEVCH = cap('real-dev-channels', 'dev-channels-capture')
    for (const [screen, kind, name] of [
      [BYPASS, 'bypass', 'bypass permissions'],
      [DEVCH, 'dev_channels', 'development channels'],
    ] as const) {
      const x = setup({ threads: NAMED })
      await live(x)
      x.host().screen = screen
      // as Claude Code draws it: the cursor row coloured (the real 2.1.318 capture is plain text only)
      x.host().screenEscaped = screen.map((r) =>
        r.includes('❯ ') ? r.replace(/❯ (.*)$/, '\u001b[38;5;153m❯ $1\u001b[39m') : r,
      )
      await ticks(x, WORKER_TIMING.dialog_settle_s + 1)
      expect(x.file()?.threads.trip?.dialog, kind).toMatchObject({ kind })
      expect(x.posts, kind).toHaveLength(0) // the card gets its time first
      await ticks(x, DIALOG_CARD_WAIT_MS / 1000)
      expect(x.posts).toHaveLength(1)
      const line = x.posts[0]?.[1] ?? ''
      expect(line).toContain(`'${name}' prompt`)
      expect(line).not.toMatch(/attach|ssh|tmux|Terminal|talos-app supervise/i)
    }
  })
  it('a partial disclaimer on a thread (a row missing) gets no card, only the line, and it still names no terminal', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    x.host().screen = cap('real-2.1.318', 'bypass-disclaimer').filter((r) => !r.includes('Yes, I accept'))
    await ticks(x, WORKER_TIMING.dialog_settle_s + 2)
    expect(x.file()?.threads.trip?.dialog).toBeUndefined()
    expect(x.posts).toHaveLength(1)
    expect(x.posts[0]?.[1]).not.toMatch(/attach|ssh|tmux|Terminal|talos-app supervise/i)
  })
  it('after the owner’s "No, exit" on the bypass disclaimer the session ends as that answer, in its own words, never a crash', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    x.host().screen = cap('real-2.1.318', 'bypass-disclaimer')
    await ticks(x, WORKER_TIMING.dialog_settle_s + 1)
    const w = (x.m as unknown as { workers: Map<string, { offer: { declinedExit: string | null } }> }).workers.get(
      'trip',
    )
    if (!w) throw new Error('no worker')
    w.offer.declinedExit = 'bypass'
    x.host().exit(1)
    await ticks(x, 3)
    expect(x.m.state('trip')).toBe('failed')
    expect(x.m.entry('trip')?.error?.detail).toContain('permission checks off')
    expect(x.m.entry('trip')?.restarts ?? []).toEqual([])
  })
  it('a "No" that was pressed but did not end the session is forgotten once the session runs: a later crash is a crash', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    const w = (x.m as unknown as { workers: Map<string, { offer: { declinedTrust: boolean } }> }).workers.get('trip')
    if (!w) throw new Error('no worker')
    w.offer.declinedTrust = true
    x.host().exit(1) // the session runs again after its next start
    await ticks(x, 3)
    expect(x.m.entry('trip')?.error?.detail).toContain('chose not to trust')
    w.offer.declinedTrust = true
    freshWake(x, 'm_01HZZZZZZZZZZZZZZZZZZZZZZW')
    await live(x)
    expect(w.offer.declinedTrust).toBe(false)
    x.host().exit(1)
    await ticks(x, 3)
    expect(x.m.entry('trip')?.error?.detail ?? '').not.toContain('chose not to trust')
  })
  it('a start with no dialog still times out at ready_s (the hold is only for what is on screen)', async () => {
    const x = setup()
    await x.tick()
    await x.m.start('trip')
    await x.tick(WORKER_TIMING.ready_s)
    expect(x.m.entry('trip')?.error?.code).toBe('start_failed')
    expect(x.posts).toHaveLength(0)
  })
  it('a prompt nobody named on a live worker: one line, however long it stays', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    x.host().screen = BASH
    await ticks(x, 20)
    expect(x.posts).toHaveLength(1)
    expect(x.posts[0]?.[1]).toContain(`waiting on a 'Bash command' prompt;`)
    expect(x.posts[0]?.[1]).not.toContain('Do you want to proceed?') // screen text never speaks in Talos's voice
  })
  it('a pointer held by the owner’s draft until its claim deadline: no line of its own (the hub says why), never typed onto the draft', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    x.host().box = 'half a thought'
    wake(x)
    await x.tick()
    await x.tick(WORKER_TIMING.draft_notice_after_s + 5)
    await ticks(x, 5)
    expect(x.posts).toHaveLength(0)
    await x.tick(CLAIM_DEADLINE_MS / 1000)
    await ticks(x, 5)
    expect(x.posts).toHaveLength(0)
    expect(x.host().box).toBe('half a thought')
    expect(x.host().submitted).toEqual([])
  })
  it('a restored pointer whose line may be mixed with the owner’s text: the left-over line after draft_notice_after_s', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    // a supervisor before this one typed our line and went; the owner has since added to it, at the pane (a client attached)
    const raw = JSON.parse(readFileSync(workersJsonPath(x.home), 'utf8'))
    raw.threads.trip.pointer_owed_until = '2026-11-10T11:59:00.000Z'
    raw.threads.trip.enter_owed = true
    await x.m.detach()
    writeFileSync(workersJsonPath(x.home), JSON.stringify(raw))
    const host = x.host()
    host.box = `${WORKER_POINTER_TEXT} and more`
    host.clients = [Date.parse('2026-11-10T11:00:00.000Z')]
    const again = setup({ threads: NAMED, home: x.home, hosts: x.hosts })
    await again.tick()
    await again.tick()
    await again.tick(WORKER_TIMING.draft_notice_after_s)
    await again.tick()
    expect(again.posts.map((p) => p[1])).toEqual([
      "This thread's session has text in its input box that may include an old line from Talos, so Talos left it alone. Attach on devbox to clear it: talos-app supervise attach trip",
    ])
    expect(host.submitted).toEqual([])
  })
  it('a pointer the key guard refused: the audit row says why, with the row it would not type over (Fable R4-3)', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    const h = x.host()
    h.sendText = async () => 'refused' as const
    h.lastKeyRefusal = () => ({ why: 'row_under_box', row: '⏺ Buy $50 of credits' })
    wake(x)
    await x.tick()
    await x.tick()
    const held = x.audit.filter(([e]) => e === 'worker_pointer_held')
    expect(held).toHaveLength(1)
    expect(held[0]?.[1]).toMatchObject({ why: 'refused', guard: 'row_under_box', row: '⏺ Buy $50 of credits' })
  })
  it('an Enter that did not submit the line (a prompt may have taken it): audited with the classes, never the text; held', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    const h = x.host()
    h.sendEnterKey = async () => 'sent' as const // the line stays in the box: something else took the key
    wake(x)
    await x.tick()
    await x.tick()
    const row = x.audit.find(([e]) => e === 'enter_may_have_answered')
    expect(row?.[1]).toEqual({
      thread: 'trip',
      pre: 'box_ours',
      after: 'box_ours',
      later: 'box_ours',
      latest: 'box_ours',
      why: 'line_still_in_box',
    })
    expect(x.audit.filter(([e, f]) => e === 'worker_pointer_held' && f?.why === 'enter_uncertain')).toHaveLength(1)
  })
  /** workers.json's record of the thread, read back the way a next supervisor would. */
  const diskRecord = (x: ReturnType<typeof setup>) =>
    JSON.parse(readFileSync(workersJsonPath(x.home), 'utf8')).threads.trip as Record<string, unknown>
  it('an app gone right after the Enter does not type the line again: the file says done before the check reads the pane', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    const h = x.host()
    // the crash: the file as it is when the Enter's check reads the pane, before the tick's end
    let crashed: Record<string, unknown> | null = null
    const read = h.visibleRowsEscaped.bind(h)
    h.visibleRowsEscaped = async () => {
      if (h.submitted.length > 0 && crashed === null) crashed = diskRecord(x)
      return read()
    }
    wake(x)
    await x.tick()
    await x.tick()
    expect(h.submitted).toEqual([WORKER_POINTER_TEXT])
    expect(crashed).not.toBeNull()
    expect(crashed).not.toHaveProperty('pointer_owed_until')
    expect(crashed).not.toHaveProperty('enter_owed')
    // the relaunch reads nothing owed, so nothing is typed onto the empty box
    expect(restored(crashed ?? {}).pending).toBe(false)
  })
  it('an app gone right after the Enter keeps the running turn: the file has its start and conversation, and the relaunch reads it busy', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    const h = x.host()
    let crashed: Record<string, unknown> | null = null
    const read = h.visibleRowsEscaped.bind(h)
    h.visibleRowsEscaped = async () => {
      if (h.submitted.length > 0 && crashed === null) crashed = diskRecord(x)
      return read()
    }
    wake(x)
    await x.tick()
    await x.tick()
    const rec = crashed as Record<string, unknown> | null
    expect(rec?.turn_started_at).toBe(x.m.entry('trip')?.turn_started_at) // the relaunch's turnSeenBusy reads it
    expect(rec?.turn_started_at).toBeTruthy()
    expect(rec?.turn_session).toBe(x.m.entry('trip')?.session_id)
  })
  it('a flagged Enter is on disk at once, before anything else of that tick runs', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    const h = x.host()
    h.sendEnterKey = async () => 'sent' as const // the line stays in the box: something else took the key
    let atAudit: Record<string, unknown> | null = null
    const push = x.audit.push.bind(x.audit)
    x.audit.push = (...e) => {
      if (e[0][0] === 'enter_may_have_answered' && atAudit === null) atAudit = diskRecord(x)
      return push(...e)
    }
    wake(x)
    await x.tick()
    await x.tick()
    expect(atAudit).toMatchObject({ enter_uncertain: true })
  })
  it('a pointer held by a pane with no input box until its claim deadline: one line then', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    x.host().screen = ['', 'Loading…', '']
    wake(x)
    await x.tick()
    await x.tick(CLAIM_DEADLINE_MS / 1000)
    await x.tick()
    expect(x.posts.map((p) => p[1])).toEqual([
      "This thread's session isn't showing its input box yet. Attach on devbox to see what it's waiting on: talos-app supervise attach trip",
    ])
  })
  describe('pointer_hold in workers.json (why the session cannot take the message now)', () => {
    const hold = (x: ReturnType<typeof setup>) =>
      diskRecord(x).pointer_hold as { reason: string; since: string } | undefined
    it('a draft in the box: written as soon as the hold starts, with a wall-clock `since` that stays fixed', async () => {
      const x = setup({ threads: NAMED })
      await live(x)
      expect(hold(x)).toBeUndefined()
      x.host().box = 'half a thought'
      wake(x)
      await x.tick()
      await x.tick()
      const first = hold(x)
      expect(first?.reason).toBe('draft')
      expect(Number.isFinite(Date.parse(first?.since ?? ''))).toBe(true)
      await x.tick(30)
      await x.tick(30)
      expect(hold(x)).toEqual(first) // the same hold: the same time
    })
    it('scrolled back (copy mode) is `scrolled`; a draft on top of it wins; a refusal alone is `refused`, from the first one', async () => {
      const a = setup({ threads: NAMED })
      await live(a)
      a.host().mode = true
      wake(a)
      await a.tick()
      await a.tick()
      expect(hold(a)?.reason).toBe('scrolled')
      a.host().box = 'half a thought' // the box is still on the pane under the scroll
      await a.tick()
      await a.tick()
      expect(hold(a)?.reason).toBe('draft')
      const b = setup({ threads: NAMED })
      await live(b)
      b.host().sendText = async () => 'refused' as const
      wake(b)
      await b.tick()
      await b.tick()
      expect(hold(b)?.reason).toBe('refused')
    })
    it('typed and never seen in the box is `typed_unseen`', async () => {
      const x = setup({ threads: NAMED })
      await live(x)
      x.host().sendText = async () => 'sent' as const // swallowed: the box never shows it
      wake(x)
      await x.tick()
      await x.tick(WORKER_POINTER.screen_lag_s + 2)
      await x.tick()
      expect(hold(x)?.reason).toBe('typed_unseen')
    })
    it('a different reason is a new hold with its own `since`', async () => {
      const x = setup({ threads: NAMED })
      await live(x)
      x.host().box = 'half a thought'
      wake(x)
      await x.tick()
      await x.tick()
      const draft = hold(x)
      x.host().box = ''
      x.host().mode = true
      await x.tick(20)
      await x.tick()
      expect(hold(x)?.reason).toBe('scrolled')
      expect(hold(x)?.since).not.toBe(draft?.since)
    })
    it('cleared as soon as the pointer is no longer owed (the owner cleared the draft and it was typed)', async () => {
      const x = setup({ threads: NAMED })
      await live(x)
      x.host().box = 'half a thought'
      wake(x)
      await x.tick()
      await x.tick()
      expect(hold(x)?.reason).toBe('draft')
      x.host().box = ''
      await ticks(x, 4)
      expect(x.host().submitted).toEqual([WORKER_POINTER_TEXT])
      expect(hold(x)).toBeUndefined()
    })
    it('cleared as soon as the session has no pane (it crashed while held)', async () => {
      const x = setup({ threads: NAMED })
      await live(x)
      x.host().box = 'half a thought'
      wake(x)
      await x.tick()
      await x.tick()
      expect(hold(x)?.reason).toBe('draft')
      x.host().exit(1)
      await x.tick()
      expect(diskRecord(x).state).not.toBe('live')
      expect(hold(x)).toBeUndefined()
    })
  })
})

describe('status that tells the truth: stopped_why, needs_you and the turn fields in workers.json (the Mac’s 2d18db28)', () => {
  const TRUST = parseCapture(
    readFileSync(
      join(import.meta.dir, '../../../desktop/Tests/Fixtures/real-2.1.319/needs-you-capture/01-trust-first.txt'),
      'utf8',
    ),
  )
  const NAMED = [{ ...TRIP, name: 'Trip' }]
  const ticks = async (x: ReturnType<typeof setup>, n: number) => {
    for (let i = 0; i < n; i++) await x.tick()
  }
  const fileEntry = (x: ReturnType<typeof setup>) =>
    JSON.parse(readFileSync(workersJsonPath(x.home), 'utf8')).threads.trip as Record<string, unknown>
  it('every end records why: the owner’s park and stop, the idle limit, a restart, a crash; a start clears it', async () => {
    const x = setup()
    await live(x)
    await x.m.park('trip', 'idle')
    expect(x.m.entry('trip')?.stopped_why).toBe('idle')
    x.host().exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('parked')
    expect(fileEntry(x).stopped_why).toBe('idle')
    // a start: none of the three describes the new session
    await x.m.start('trip')
    expect(x.m.entry('trip')?.stopped_why).toBeUndefined()
    x.ready()
    await x.tick()
    await x.m.stop('trip')
    expect(x.m.entry('trip')?.stopped_why).toBe('owner')
    x.host().exit(0)
    await x.tick()
    await x.m.start('trip')
    x.ready()
    await x.tick()
    await x.m.restart('trip')
    expect(x.m.entry('trip')?.stopped_why).toBe('restart')
    x.host().exit(0)
    await x.tick()
    x.ready()
    await x.tick()
    expect(x.m.state('trip')).toBe('live')
    expect(x.m.entry('trip')?.stopped_why).toBeUndefined()
    // an exit nobody asked for: a crash
    x.host().exit(1)
    await x.tick()
    expect(x.m.state('trip')).toBe('parked')
    expect(x.m.entry('trip')?.stopped_why).toBe('crash')
  })
  it('a park that waits for the turn keeps the reason it was asked for when the turn ends (the governor’s, not the owner’s)', async () => {
    const x = setup()
    await live(x)
    writeControl(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: [],
      at: new Date(x.wall()).toISOString(),
      reason: 'governor',
      action: 'park',
    })
    x.host().output = x.wall() // a turn is running
    // the turn runs on past the wait's cap: it is cut (stop_limit), and the reason is still the governor's, not the owner's
    for (let i = 0; i <= WORKER_TIMING.turn_wait_cap_s + 2 && x.m.state('trip') !== 'parking'; i++) {
      x.host().output = x.wall()
      await x.tick(1)
    }
    expect(x.m.state('trip')).toBe('parking')
    expect(x.events()).toContain('worker_parked')
    expect(x.m.entry('trip')?.stopped_why).toBe('governor')
    x.host().exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('parked')
    expect(x.m.entry('trip')?.stopped_why).toBe('governor')
  })
  const governorPark = (x: ReturnType<typeof setup>) =>
    writeControl(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: [],
      at: new Date(x.wall()).toISOString(),
      reason: 'governor',
      action: 'park',
    })
  it('a turn that finishes while a park waits for it moves last_turn_at (Fable R1-1)', async () => {
    const x = setup()
    await live(x)
    const began = new Date(x.wall()).toISOString()
    Object.assign(x.m.entry('trip') as object, { turn_started_at: began }) // a turn running, as a typed pointer leaves it
    x.host().output = x.wall()
    governorPark(x)
    await x.tick()
    expect(x.m.state('trip')).toBe('stopping')
    expect(x.m.entry('trip')?.turn_started_at).toBe(began)
    // the turn ends (the pane goes quiet): the park goes on, and the turn's end is recorded
    for (let i = 0; i <= WORKER_TIMING.busy_window_s + 1 && x.m.state('trip') === 'stopping'; i++) await x.tick(1)
    expect(x.m.state('trip')).toBe('parking')
    expect(x.m.entry('trip')?.turn_started_at).toBeUndefined()
    expect(Date.parse(x.m.entry('trip')?.last_turn_at ?? '')).toBeGreaterThan(Date.parse(began))
    x.host().exit(0)
    await x.tick()
    expect(x.m.entry('trip')?.last_turn_at).not.toBeNull() // the exit does not drop a finished turn
  })
  it('the owner’s stop always wins: on a parked session, during a park, a governor’s wait, a queued restart (Fable R1-2)', async () => {
    // (a) parked for idle, then stopped
    const a = setup()
    await live(a)
    await a.m.park('trip', 'idle')
    a.host().exit(0)
    await a.tick()
    await a.m.stop('trip')
    expect(a.m.entry('trip')).toMatchObject({ state: 'off', stopped_why: 'owner' })
    // (b) parking for the cap, then stopped
    const b = setup()
    await live(b)
    await b.m.park('trip', 'cap')
    await b.m.stop('trip')
    expect(b.m.entry('trip')?.stopped_why).toBe('owner')
    // (c) a governor's park waiting for the turn, then stopped
    const c = setup()
    await live(c)
    c.host().output = c.wall()
    governorPark(c)
    await c.tick()
    expect(c.m.entry('trip')?.stopped_why).toBe('governor')
    await c.m.stop('trip')
    expect(c.m.entry('trip')?.stopped_why).toBe('owner')
    // (d) a restart queued on a session going down, then stopped: it ends off, the owner's
    const d = setup()
    await live(d)
    d.host().output = d.wall()
    governorPark(d)
    await d.tick()
    await d.m.restart('trip')
    expect(d.m.entry('trip')?.stopped_why).toBe('restart')
    await d.m.stop('trip')
    expect(d.m.entry('trip')?.stopped_why).toBe('owner')
    d.host().exit(0)
    await d.tick()
    expect(d.m.entry('trip')).toMatchObject({ state: 'off', stopped_why: 'owner' })
  })
  it('the reasons by name: cap, a launch change, fresh, a tap’s park, a queued restart (Fable R1-3)', async () => {
    expect(stoppedWhy('cap', false)).toBe('cap')
    expect(stoppedWhy('config', false)).toBe('restart')
    expect(stoppedWhy('fresh', false)).toBe('restart')
    expect(stoppedWhy('control', false)).toBe('owner')
    expect(stoppedWhy('stop_limit', false)).toBe('owner')
    expect(stoppedWhy('idle', true)).toBe('restart')
    // a tap's park (control) waits for the turn and records the owner
    const x = setup()
    await live(x)
    x.host().output = x.wall()
    writeControl(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: [],
      at: new Date(x.wall()).toISOString(),
      reason: 'control',
      action: 'park',
    })
    await x.tick()
    expect(x.m.entry('trip')).toMatchObject({ state: 'stopping', stopped_why: 'owner' })
  })
  it('the usage-limit screen at a start: its own line (never "answer"), needs_you with the reset, and no needs_mac at the limit', async () => {
    const LIMIT = parseCapture(
      readFileSync(join(import.meta.dir, '../../../desktop/Tests/Fixtures/synthetic/usage-limit.txt'), 'utf8'),
    )
    const x = setup({ threads: NAMED })
    await x.tick()
    await x.m.start('trip')
    x.host().screen = LIMIT
    await ticks(x, WORKER_TIMING.dialog_settle_s + 2)
    expect(x.posts).toHaveLength(1)
    const line = x.posts[0]?.[1] ?? ''
    expect(line).toContain(
      'hit the usage limit for Fable. It resets 4pm (Europe/Paris). Talos pressed nothing on that screen',
    )
    expect(line).toContain('talos-app supervise attach trip')
    for (const w of ['answer', 'approve', 'accept', 'confirm']) expect(line.toLowerCase()).not.toContain(w)
    const needs = fileEntry(x).needs_you as { kind: string; since: string; resets_at?: string }
    expect(needs.kind).toBe('usage limit')
    expect(Date.parse(needs.resets_at ?? '')).toBeGreaterThan(x.wall())
    // never answered, so never a start that failed for want of an answer: still starting past the dialog limit
    await x.tick(WORKER_TIMING.start_dialog_s + 5)
    await x.tick()
    expect(x.m.state('trip')).toBe('starting')
    expect(x.m.entry('trip')?.error ?? null).toBeNull()
    // the owner pressed Esc: once the screen has settled without it, needs_you goes from the file (Fable R1-3)
    x.host().screen = null
    await ticks(x, WORKER_TIMING.dialog_settle_s + 2)
    expect(fileEntry(x).needs_you).toBeUndefined()
    // it comes back within the hour: needs_you again, but no second line in the thread
    x.host().screen = LIMIT
    await ticks(x, WORKER_TIMING.dialog_settle_s + 2)
    expect((fileEntry(x).needs_you as { kind: string }).kind).toBe('usage limit')
    expect(x.posts).toHaveLength(1)
  })
  it('a gone session the last supervisor was stopping: interrupted; a turn with no pane is no finished turn', () => {
    const base = { state: 'stopping', tmux: 't-trip', cwd: '/home/alex/trip' } as unknown as WorkerEntryT
    expect(adoptedGone({ ...base, state: 'parked' }, base).stopped_why).toBe('interrupted')
    const lost = withTurnLost({
      ...base,
      last_turn_at: '2026-11-10T11:00:00.000Z',
      turn_started_at: '2026-11-10T11:58:00.000Z',
    })
    expect(lost.turn_started_at).toBeUndefined()
    expect(lost.last_turn_at).toBe('2026-11-10T11:00:00.000Z')
    // an idle live session found gone: no reason of its own (noted for the Mac and Linux alike, docs/OPTION-C.md)
    expect(adoptedGone({ ...base, state: 'parked' }, { ...base, state: 'live' }).stopped_why).toBeUndefined()
  })
  it('needs_you: raised with the dialog (its kind, since when), in the file at once, and gone with it', async () => {
    const x = setup({ threads: NAMED })
    await x.tick()
    await x.m.start('trip')
    x.host().screen = TRUST
    await ticks(x, WORKER_TIMING.dialog_settle_s + 2)
    const needs = fileEntry(x).needs_you as { kind: string; since: string }
    expect(needs.kind).toBe('trust this folder')
    expect(Date.parse(needs.since)).toBeLessThanOrEqual(x.wall())
    x.host().screen = null
    await ticks(x, WORKER_TIMING.dialog_settle_s + 2)
    expect(fileEntry(x).needs_you).toBeUndefined()
  })
  it('a session found gone after a supervisor restart mid-turn: interrupted, and its unfinished turn is not a finished one', async () => {
    const x = setup()
    writeFileSync(
      workersJsonPath(x.home),
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: '2026-11-10T11:59:00.000Z' },
        threads: {
          trip: {
            state: 'busy',
            session_id: '11111111-2222-3333-4444-999999999999',
            tmux: 't-trip',
            pane_pid: 5001,
            cwd: '/home/alex/trip',
            last_turn_at: '2026-11-10T11:00:00.000Z',
            turn_started_at: '2026-11-10T11:58:00.000Z',
          },
        },
      }),
    )
    await x.tick()
    expect(x.m.entry('trip')).toMatchObject({ state: 'parked', stopped_why: 'interrupted' })
    expect(x.m.entry('trip')?.turn_started_at).toBeUndefined()
    expect(x.m.entry('trip')?.last_turn_at).toBe('2026-11-10T11:00:00.000Z')
  })
})

describe('turnLook: a turn is seen busy only by output in a later second than its Enter (Fable R2-5, R3-7)', () => {
  const base = { state: 'live', tmux: 't-trip', cwd: '/home/alex/trip' } as unknown as WorkerEntryT
  const enterAt = Date.parse('2026-11-13T12:00:00.600Z')
  const w = (seen: number | null) => ({
    entry: { ...base, turn_started_at: '2026-11-13T12:00:00.600Z' } as WorkerEntryT,
    turnTypedAtMs: enterAt,
    turnSeenBusy: undefined as boolean | undefined,
    busyWatch: { seen },
  })
  it('tmux gives whole seconds: output reported in the Enter own second is its echo; the next second is the turn', () => {
    const echo = w(Date.parse('2026-11-13T12:00:00.000Z'))
    turnLook(echo, true, '2026-11-13T12:00:05.000Z')
    expect(echo.turnSeenBusy ?? false).toBe(false)
    const next = w(Date.parse('2026-11-13T12:00:01.000Z'))
    turnLook(next, true, '2026-11-13T12:00:05.000Z')
    expect(next.turnSeenBusy).toBe(true)
    // and then quiet: the turn is over
    expect(turnLook(next, false, '2026-11-13T12:00:09.000Z')).toBe(true)
    expect(next.entry.last_turn_at).toBe('2026-11-13T12:00:09.000Z')
  })
})
