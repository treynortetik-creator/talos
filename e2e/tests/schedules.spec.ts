import type { BrowserContext, Page } from '@playwright/test'
import type { ChannelNote, FakeClaude } from '@talos-app/testkit'
import {
  test as base,
  card,
  cardIdFrom,
  enrollDevice,
  expect,
  openThread,
  rawSocket,
  receivedFrames,
  recordWire,
  sendText,
  sentFrames,
  waitUntil,
} from '../harness/fixtures.ts'
import { ChronosMac, chronosStart, localHHMM, pinBrowserClock, plusMin } from '../harness/schedules.ts'
import type { Stack } from '../harness/stack.ts'

const test = base.extend<{ mac: ChronosMac }>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright requires the destructuring form
  worldAt: async ({}, use) => use(chronosStart()),
  mac: async ({ context, stack, worldAt }, use, testInfo) => {
    const mac = new ChronosMac(worldAt as string)
    // The browser (which groups rows by "today" and expires cards) goes wherever the stack's clock went.
    if (stack.movedClock) await pinBrowserClock(context, mac.now)
    try {
      await use(mac)
    } finally {
      if (testInfo.status !== testInfo.expectedStatus)
        await testInfo.attach('chronos.log', { body: mac.logs(), contentType: 'text/plain' })
      // The bridge runs Chronos (`due` writes its beat) into this box while it is up, and this fixture ends before the stack's: stop the
      // bridge first, so nothing writes while the box goes (red 53e81e635: rmSync ENOTEMPTY). stack.stop() later finds it gone.
      await stack.stopBridge().catch(() => {})
      if (!process.env.E2E_KEEP) mac.dispose()
    }
  },
})

/** The bridge on this Chronos, a pinned device, and the Schedules tab open with the rows of `ids` drawn (see openSchedules). */
async function onSchedules(
  stack: Stack,
  mac: ChronosMac,
  page: Page,
  context: BrowserContext,
  ids: string[] = [],
  env = {},
) {
  recordWire(page)
  await stack.startBridge({ env: { ...mac.bridgeEnv(), ...env } })
  await enrollDevice(stack, page, context)
  await openSchedules(page, ...ids)
}

type ListedJob = { id: string; paused?: boolean }
/**
 * Waits until the newest list the Mac sent the page (`schedules.snapshot`) satisfies `ok`. Every list is the end of a chain:
 * a change, then the bridge reading Chronos again, then the app's own `schedules.list` after `schedule.status`, each read a
 * Python Chronos run on the Mac. On a loaded machine that chain alone has taken longer than an assertion's 10 s, so the
 * test waits for the frame first and gives the screen its usual 10 s after it.
 */
const LIST_MS = 30_000
async function listed(page: Page, ok: (jobs: ListedJob[]) => boolean, what: string) {
  await waitUntil(
    () => {
      const snap = receivedFrames(page, 'schedules.snapshot').at(-1)?.json.snapshot as
        | { schedules?: ListedJob[] }
        | undefined
      return Array.isArray(snap?.schedules) && ok(snap.schedules)
    },
    what,
    LIST_MS,
  )
}
/**
 * Opens the Schedules tab and its groups. Groups start shut and only an open group draws its rows, so with `ids` (the jobs
 * read next) it waits for a list that holds them, then opens the shut groups until those rows are drawn. A single pass after
 * a fixed wait that gave up quietly left a slower list's groups shut for good, and its rows were never found.
 */
async function openSchedules(page: Page, ...ids: string[]) {
  // the phone's tab, or the sidebar menu's item on a computer
  if ((page.viewportSize()?.width ?? 0) >= 768) await page.getByTestId('utility-trigger').hover()
  await page
    .getByRole('link', { name: 'Schedules' })
    .or(page.getByRole('menuitem', { name: /^Schedules/ }))
    .first()
    .click()
  await expect(page.getByRole('heading', { level: 1, name: 'Schedules' })).toBeVisible()
  if (ids.length > 0)
    await listed(page, (jobs) => ids.every((id) => jobs.some((j) => j.id === id)), `a list with ${ids.join(', ')}`)
  // groups start shut on the organized page; the rows below are read inside them
  await page
    .locator('[data-testid^="group-toggle-"]')
    .first()
    .waitFor({ timeout: 4000 })
    .catch(() => {})
  const shut = page.locator('[data-testid^="group-toggle-"][aria-expanded="false"]')
  await expect(async () => {
    for (let i = 0; i < 50 && (await shut.count()) > 0; i++) await shut.first().click()
    for (const id of ids) await expect(row(page, id)).toBeAttached({ timeout: 500 })
  }).toPass({ timeout: 10_000 })
}

const row = (page: Page, id: string) => page.getByTestId(`schedule-row-${id}`)
// The list is grouped by the thread a job runs in; a job with no thread (or the default one) is in Main's group.
const MAIN = '__main__'
const inGroup = (page: Page, key: string, id: string) =>
  page.getByTestId(`thread-group-${key}`).getByTestId(`schedule-row-${id}`)

/** The agent's side of a fired job (S6.2): claim, hand the job to a sub-agent, post the result, finish. */
async function runAsAgent(
  claude: FakeClaude,
  note: ChannelNote,
  o: { ok?: boolean; summary?: string; post?: string } = {},
): Promise<{ start: string; subAgentPrompt: string }> {
  const runId = note.meta.run_id as string
  const start = (await claude.callTool('schedule_run_start', { run_id: runId })).content[0]?.text ?? ''
  if (!start.startsWith('GO')) return { start, subAgentPrompt: '' }
  // The sub-agent step: the standing rules, then the job text, exactly as the notification carries them.
  const guard = /--- standing rules \(guard\) ---\n([\s\S]*?)--- job ---\n/.exec(note.content)?.[1] ?? ''
  const job = note.content.split('--- job ---\n')[1] ?? ''
  const subAgentPrompt = `${guard}${job}`
  await claude.callTool('reply', { thread_id: note.meta.thread_id as string, text: o.post ?? 'Digest: 3 commits.' })
  await claude.callTool('schedule_run_done', {
    run_id: runId,
    ok: o.ok ?? true,
    summary: o.summary ?? 'Posted the digest.',
    report: 'Fake report: all good.',
  })
  return { start, subAgentPrompt }
}

/** `after` is a stamp from this process's Date.now(), the clock FakeClaude stamps `at` with: an order, not a time of day. */
const runNote = (claude: FakeClaude, id: string, ms = 20_000, after = 0) =>
  claude.waitForNotification((n) => n.meta.kind === 'schedule_run' && n.meta.schedule_id === id && n.at >= after, ms)

test('happy path: created from chat, approved with step-up, fires on the clock, runs in the session, shows Ran', async ({
  stack,
  mac,
  page,
  context,
}) => {
  test.setTimeout(180_000)
  await onSchedules(stack, mac, page, context)
  await expect(page.getByText('No scheduled jobs yet.')).toBeVisible()

  // The owner asks in chat; the agent (FakeClaude) proposes the job. Nothing is written yet.
  await openThread(page, 'General')
  const fire = plusMin(mac.now, 3)
  await sendText(page, `Every day at ${localHHMM(fire)}, summarise yesterday's commits into General.`)
  const proposed = await stack.claude.callTool('schedule_propose', {
    op: 'create',
    thread_id: 'general',
    reason: 'The owner asked for a daily commit digest.',
    name: 'Commit digest',
    when: { type: 'daily', time: localHHMM(fire) },
    prompt: "Summarise yesterday's commits and post them.\n",
  })
  expect(proposed.isError).toBeFalsy()
  const cardId = cardIdFrom(proposed)
  expect(mac.job('commit-digest')).toBeUndefined()

  // A create is high-risk: the passkey step-up (virtual authenticator) runs, then the bridge applies the card itself.
  const c = card(page, cardId)
  await expect(c).toContainText('New scheduled job: Commit digest')
  await expect(c).toContainText('Proposed by')
  await c.getByRole('button', { name: 'Create job' }).click()
  await expect(c.getByTestId('collapse-line')).toContainText('Saved')
  await c.getByTestId('collapse-line').click()
  await expect(c).toContainText(/Saved\. Next run \w{3} \d{1,2}:\d\d [AP]M/)
  expect(mac.job('commit-digest')).toMatchObject({ enabled: true, runner: 'session', today: 'pending' })
  const told = await stack.claude.waitForNotification((n) => n.content.includes(`Card ${cardId}`), 10_000)
  expect(told.content).toContain('Nothing for you to do')
  expect(sentFrames(page, 'card.resolve')).toHaveLength(1)

  // The row appears with Chronos's own words.
  await openSchedules(page, 'commit-digest')
  await expect(row(page, 'commit-digest')).toContainText('Pending')
  await expect(row(page, 'commit-digest')).toContainText(/Every day at \d{1,2}:\d\d [AP]M/)
  await expect(inGroup(page, MAIN, 'commit-digest')).toContainText('Commit digest')

  // The fire time passes on Chronos's clock; the live bridge's 60 s runner loop offers it to the session.
  const t0 = Date.now()
  mac.setNow(plusMin(fire, 1))
  const note = await runNote(stack.claude, 'commit-digest', 75_000, t0)
  expect(note.meta).toMatchObject({ trust: 'owner', thread_id: 'general', schedule_id: 'commit-digest' })
  expect(note.meta.ds).toMatch(/^\d{4}-\d\d-\d\d$/)
  expect(note.content).toContain('Scheduled job {"id":"commit-digest","name":"Commit digest"} is due')
  const { start, subAgentPrompt } = await runAsAgent(stack.claude, note)
  expect(start).toBe('GO')
  expect(subAgentPrompt).toBe("Summarise yesterday's commits and post them.\n")

  // The result lands in the thread, and the row flips to Ran through schedule.status → re-fetch.
  await expect(row(page, 'commit-digest')).toContainText('Ran', { timeout: 20_000 })
  expect(mac.job('commit-digest')).toMatchObject({ today: 'ran' })
  await row(page, 'commit-digest').getByRole('link').click()
  const runs = page.getByRole('list', { name: 'Recent runs' })
  await expect(runs).toContainText('Agent')
  // the run's report, through schedule.get{report_run_id}
  await runs.getByRole('button', { name: /Ran/ }).first().click()
  await expect(page.getByTestId('report-sheet')).toContainText('Fake report: all good.')
  expect(sentFrames(page, 'schedule.get').at(-1)?.json).toMatchObject({ report_run_id: note.meta.run_id })
  await page.keyboard.press('Escape')
  await openThread(page, 'General')
  await expect(page.getByText('Digest: 3 commits.', { exact: true })).toBeVisible()

  // A second start for the same run is refused by the claim: exactly once.
  const again = await stack.claude.callTool('schedule_run_start', { run_id: note.meta.run_id as string })
  expect(again.content[0]?.text).toMatch(/^SKIP/)
})

// ---- list, pause/resume, run now ------------------------------------------------------------------------------------

// ---- edit through a card ---------------------------------------------------------------------------------------------

// ---- failures, alerts, the quiet window ------------------------------------------------------------------------------

// ---- the session isn't there at fire time (S7.4) ---------------------------------------------------------------------

// ---- a headless launch stall (S7.1, S7.2) ----------------------------------------------------------------------------

// ---- changed outside the app: held, then adopted through a card (S8.2) ----------------------------------------------

// ---- more than the app shows: a truncated snapshot (S2.4) -----------------------------------------------------------

// ---- the Mac goes offline (S5.2, S5.6) ------------------------------------------------------------------------------

// ---- the wire: what the relay and the bridge refuse (S2.2, S8.4) ------------------------------------------------------
// A frame the app signs is held back in the page (it never reaches the relay), then sent later or altered over a second
// socket: the relay has not seen its id, and nothing is re-signed. (Contributed by the independent review of this PR.)

/** From now on, the next frame of `type` the app sends is kept in the page instead of going out. */
async function holdNext(page: Page, type: string) {
  await page.evaluate((type) => {
    const w = window as unknown as { __held?: string[]; __holdType?: string; __origSend?: WebSocket['send'] }
    w.__held = []
    w.__holdType = type
    if (!w.__origSend) {
      w.__origSend = WebSocket.prototype.send
      WebSocket.prototype.send = function (this: WebSocket, data) {
        if (typeof data === 'string' && w.__holdType) {
          try {
            if (JSON.parse(data).type === w.__holdType) {
              w.__held?.push(data)
              w.__holdType = undefined
              return
            }
          } catch {}
        }
        return w.__origSend?.call(this, data)
      }
    }
  }, type)
}

async function held(page: Page): Promise<string> {
  await expect.poll(() => page.evaluate(() => (window as unknown as { __held: string[] }).__held.length)).toBe(1)
  return page.evaluate(() => (window as unknown as { __held: string[] }).__held[0] as string)
}

/** A signed pause of `standup-prep` that never left the page. */
async function heldPause(stack: Stack, mac: ChronosMac, page: Page, context: BrowserContext): Promise<string> {
  mac.add({ id: 'standup-prep', name: 'Standup prep', when: { type: 'daily', time: localHHMM(plusMin(mac.now, 30)) } })
  await onSchedules(stack, mac, page, context, ['standup-prep'])
  await expect(row(page, 'standup-prep')).toContainText('Pending')
  await holdNext(page, 'schedule.control')
  await page.getByRole('switch', { name: 'Standup prep runs on schedule' }).click()
  return held(page)
}

test('wire: a schedule.control whose action was changed after signing is refused by the bridge and changes nothing', async ({
  stack,
  mac,
  page,
  context,
}) => {
  const signed = JSON.parse(await heldPause(stack, mac, page, context)) as Record<string, unknown>
  expect(signed).toMatchObject({ action: 'pause', schedule_id: 'standup-prep' })
  const forged = JSON.stringify({ ...signed, action: 'disable' })
  const back = await rawSocket(page, [sentFrames(page, 'hello')[0]?.text as string, forged], 3000)
  expect(back.find((f) => f.ref === signed.id)).toMatchObject({ type: 'error', code: 'sig_invalid' })
  expect(mac.job('standup-prep')).toMatchObject({ enabled: true, paused: false })
})

test('wire: a signed schedule.control delivered more than 2 minutes late is refused as stale', async ({
  stack,
  mac,
  page,
  context,
}) => {
  // The window is judged on the frame's signed `ts`, which the page stamps from its own clock. Only the control is made late:
  // the list before it must stay fresh, so the page's clock is set back just before the switch is tapped.
  // On the stack's clock, before the page loads (time still runs at real speed until it is set). The wall clock is wrong when
  // the scenario is moved (E2E_NOW, or a span across midnight: the mac fixture pinned the browser there already).
  await pinBrowserClock(context, new Date(stack.now()).toISOString())
  mac.add({ id: 'standup-prep', name: 'Standup prep', when: { type: 'daily', time: localHHMM(plusMin(mac.now, 30)) } })
  await onSchedules(stack, mac, page, context, ['standup-prep'])
  await expect(row(page, 'standup-prep')).toContainText('Pending')
  await holdNext(page, 'schedule.control')
  await page.clock.setSystemTime(stack.now() - 125_000)
  await page.getByRole('switch', { name: 'Standup prep runs on schedule' }).click()
  const frame = await held(page)
  expect(stack.now() - Date.parse(JSON.parse(frame).ts)).toBeGreaterThan(120_000) // the frame really is late
  const back = await rawSocket(page, [sentFrames(page, 'hello')[0]?.text as string, frame], 3000)
  expect(back.find((f) => f.ref === JSON.parse(frame).id)).toMatchObject({ type: 'error', code: 'stale' })
  expect(mac.job('standup-prep')).toMatchObject({ paused: false })
})
