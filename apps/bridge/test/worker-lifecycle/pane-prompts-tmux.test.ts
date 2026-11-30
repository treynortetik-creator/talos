// ci-requires: tmux
// (CI deals this file only to a machine that has tmux 3.2+: docs/CI-MACHINES.md, "Tools a test file needs".)
// A thread session's usage-limit menu, question and tool permission, end to end: a REAL tmux pane on a private socket
// (talos-test-<pid>-<n>) that shows a shared capture and records every byte typed into it, the real tmux host and key guard,
// the supervisor's offer, the real bridge making the card, the owner's signed tap from a test device, and the one key that
// unblocks the pane. The owner's own tmux is never touched. Skipped where tmux (>= 3.2) is missing.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { type CardT, dialogOf, NEEDS_YOU_FEATURE, WORKER_TIMING, type WorkerDialogT } from '@talos-app/protocol'
import { t, testTmuxSocket } from '@talos-app/testkit'
import { ensureDir } from '../../src/fsutil.ts'
import { systemIdentity } from '../../src/supervisor/proc.ts'
import { liveScreen } from '../../src/supervisor/screen.ts'
import { parseCapture, versionIsSupported } from '../../src/supervisor/tmux-commands.ts'
import { TmuxPtyHost } from '../../src/supervisor/tmux-host.ts'
import { workerDir } from '../../src/worker/files.ts'
import { newOfferState, type OfferTarget, WorkerDialogs } from '../../src/worker-lifecycle/worker-dialogs.ts'
import { HARNESS_START_MS, type Harness, sleep, startHarness, waitFor } from '../helpers.ts'

const FIX = resolve(import.meta.dir, '../../../desktop/Tests/Fixtures')
const CONF = resolve(import.meta.dir, '../../../desktop/Resources/tmux.conf')
const TMUX = spawnSync('sh', ['-c', 'command -v tmux']).stdout?.toString().trim() ?? ''
const haveTmux = TMUX !== '' && versionIsSupported(spawnSync(TMUX, ['-V']).stdout?.toString() ?? '')
setDefaultTimeout(t(30_000))

let n = 0
let h: Harness | undefined
const hosts: TmuxPtyHost[] = []
const sockets: string[] = []
const dirs: string[] = []
afterEach(async () => {
  await h?.stop()
  h = undefined
  for (const x of hosts.splice(0)) x.detach()
  for (const s of sockets.splice(0)) {
    spawnSync(TMUX, ['-L', s, 'kill-server'], { env: { PATH: process.env.PATH ?? '' } })
    rmSync(join('/tmp', `tmux-${process.getuid?.()}`, s), { force: true })
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/**
 * The stand-in for Claude Code: draws `screen`, waits for ONE byte, draws the idle input box, and goes on recording whatever
 * else is typed. `keys` then holds every byte that reached the pane.
 */
function paneScript(dir: string, screen: string): { argv: string[]; keys: () => string; other: (rel: string) => void } {
  const keys = join(dir, 'keys')
  const show = join(dir, 'screen')
  const rows = (rel: string) => parseCapture(readFileSync(join(FIX, `${rel}.txt`), 'utf8')).join('\n')
  writeFileSync(show, rows(screen))
  writeFileSync(join(dir, 'idle'), rows('real-2.1.318/empty-input'))
  writeFileSync(keys, '')
  const script = [
    'stty -icanon -echo min 1 time 0',
    'draw() { printf "\\033[H\\033[2J\\033[3J"; cat "$1"; }',
    'draw "$1/screen"',
    // a change of screen on request, with nothing typed (bounded, and over once the folder is gone)
    '(i=0; while [ $i -lt 600 ] && [ -d "$1" ]; do [ -f "$1/redraw" ] && { rm "$1/redraw"; draw "$1/screen"; }; i=$((i+1)); sleep 0.05; done) </dev/null &',
    'dd bs=1 count=1 2>/dev/null >> "$1/keys"',
    'draw "$1/idle"',
    'cat >> "$1/keys"',
  ].join('\n')
  return {
    argv: ['sh', '-c', script, 'pane', dir],
    keys: () => readFileSync(keys).toString('hex'),
    other: (rel) => {
      writeFileSync(show, rows(rel))
      writeFileSync(join(dir, 'redraw'), '')
    },
  }
}

/** helpers.ts `waitFor` takes only a synchronous check; the pane is read through tmux. */
async function until(f: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = performance.now() + ms
  while (!(await f())) {
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(50)
  }
}

const iso = (ms: number) => new Date(ms).toISOString()

async function world(screen: string) {
  h = await startHarness({
    relay: { relayFeatures: ['schedules/1', 'thread-sessions/1', NEEDS_YOU_FEATURE] },
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  const x = h
  const dir = mkdtempSync(join(tmpdir(), 'talos-tmux-'))
  dirs.push(dir)
  const pane = paneScript(dir, screen)
  const socket = testTmuxSocket(`${process.pid}-pane-${n++}`)
  sockets.push(socket)
  // the real key guard: no override
  const host = new TmuxPtyHost({
    tmux: TMUX,
    configPath: CONF,
    session: 't-trip',
    socket,
    identity: systemIdentity,
    pollMs: 200,
    baseEnv: { PATH: process.env.PATH },
    launchDir: join(dir, 'launch'),
  })
  hosts.push(host)
  await host.start({
    session: 't-trip',
    argv: pane.argv,
    cwd: dir,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, LANG: 'en_US.UTF-8' },
  })
  ensureDir(workerDir(x.home, 'trip'))
  // the settle clock is the test's: the offer's stillness is moved on by hand, the cards' times are the bridge's
  let skew = 0
  const dialogs = new WorkerDialogs({
    home: x.home,
    now: () => performance.now() / 1000 + skew,
    wallMs: () => x.bridge.ctx.clock.now(),
    audit: () => {},
    pinnedKey: (id) => x.bridge.ctx.devices.pinnedKey(id),
  })
  let dialog: WorkerDialogT | undefined
  const target: OfferTarget = {
    id: 'trip',
    offer: newOfferState(),
    dialog: () => dialog,
    setDialog: (d) => {
      dialog = d
    },
  }
  const look = async () => {
    const rows = await host.visibleRows()
    if (rows) await dialogs.sync(target, host, rows, liveScreen(rows), true)
  }
  const publish = () => {
    writeFileSync(
      join(x.home, 'workers.json'),
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: iso(x.bridge.ctx.clock.now()), workers_supported: true },
        threads: {
          trip: {
            state: 'live',
            session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
            tmux: 't-trip',
            pane_pid: 0,
            cwd: x.home,
            error: null,
            ...(dialog ? { dialog } : {}),
          },
        },
      }),
    )
    x.bridge.optionCTick()
  }
  const cards = () =>
    x.relay.frames
      .filter((r) => r.direction === 'from_bridge' && r.raw.type === 'card.create')
      .map((r) => r.raw.card as CardT)
      .filter((c) => c.kind === 'dialog')
  /** The pane drawn, offered once it held still, and the bridge's card of it. */
  const raise = async () => {
    await until(
      async () => {
        await look()
        skew += WORKER_TIMING.dialog_settle_s
        await look()
        return dialog !== undefined
      },
      t(10_000),
      'the offer',
    )
    publish()
    await waitFor(() => cards().some((c) => dialogOf(c)?.dialog_id === dialog?.id), t(6_000), 'the card')
    return cards().find((c) => dialogOf(c)?.dialog_id === dialog?.id) as CardT
  }
  const answerPath = join(workerDir(x.home, 'trip'), 'dialog-answer.json')
  /** The owner's tap on the phone, then the supervisor's next pass over the answer the bridge wrote. */
  const tap = async (card: CardT, choice: number, before?: () => Promise<void>) => {
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice })
    await waitFor(() => existsSync(answerPath), t(6_000), 'the answer file')
    await before?.()
    await dialogs.answer(target, host)
    return JSON.parse(readFileSync(join(workerDir(x.home, 'trip'), 'dialog-result.json'), 'utf8')) as Record<
      string,
      unknown
    >
  }
  return { x, host, pane, raise, tap, look, publish, socket, offer: () => dialog }
}

// skip: needs a real tmux (3.2+); the same offer and answer run on a fake pane in pane-prompts.test.ts
describe.skipIf(!haveTmux)('a pane card, from the tmux pane to the phone and back', () => {
  for (const [name, screen, title, options, choice, bytes] of [
    [
      'the usage limit: Stop and wait is one Escape',
      'synthetic/usage-limit',
      "Trip's session hit its usage limit",
      ['Stop and wait'],
      0,
      '1b',
    ],
    [
      'the agent’s question: the tapped option is its one number',
      'real-2.1.318/askuser-select',
      "A question from Trip's session",
      ['Red', 'Blue'],
      1,
      '32',
    ],
    [
      'a tool permission: Allow once is the Yes row’s number',
      'real-2.1.318/bash-permission',
      'Allow this tool request?',
      ['Allow once', 'Deny'],
      0,
      '31',
    ],
    [
      'a tool permission: Deny is the No row’s number, past the standing grants',
      'real-2.1.318/bash-permission',
      'Allow this tool request?',
      ['Allow once', 'Deny'],
      1,
      '34',
    ],
  ] as const)
    test(
      name,
      async () => {
        const w = await world(screen)
        const card = await w.raise()
        expect(card.title).toBe(title)
        expect(dialogOf(card)?.options).toEqual([...options])
        const result = await w.tap(card, choice)
        expect(result).toMatchObject({ outcome: 'pressed', choice, label: options[choice] })
        expect(w.pane.keys()).toBe(bytes) // that one byte, and nothing after it
        // the pane is unblocked: the input box is back
        await until(async () => (await w.host.visibleRows())?.some((r) => r.startsWith('❯')) === true, t(5_000), 'idle')
        expect(await w.host.visibleRows()).not.toContain(' Do you want to proceed?')
      },
      HARNESS_START_MS + t(40_000),
    )

  for (const [name, screen, other] of [
    ['usage limit', 'synthetic/usage-limit', 'synthetic/usage-limit-session'],
    ['question', 'real-2.1.318/askuser-select', 'real-2.1.318/perm-askuserquestion'],
    ['tool permission', 'real-2.1.318/bash-permission', 'synthetic/bash-permission-other'],
  ] as const)
    test(
      `${name}: the screen changes before the tap arrives, and the pane gets no key`,
      async () => {
        const w = await world(screen)
        const card = await w.raise()
        const result = await w.tap(card, 0, async () => {
          w.pane.other(other)
          const want = readFileSync(join(FIX, `${other}.txt`), 'utf8')
            .split('\n')
            .filter((r) => r.trim() !== '')
          await until(
            async () =>
              (await w.host.visibleRows())?.includes(want.at(-1)?.trimEnd() as string) === true &&
              !(await sameAs(w.host, screen)),
            t(5_000),
            'the other screen',
          )
        })
        expect(result).toMatchObject({ outcome: 'nothing_pressed', reason: 'screen_changed' })
        expect(w.pane.keys()).toBe('')
      },
      HARNESS_START_MS + t(40_000),
    )

  test(
    'the real key guard on the real pane: a standing grant’s number and a key for another screen never reach it',
    async () => {
      const w = await world('real-2.1.318/bash-permission')
      await w.raise()
      const bound = w.offer() && (await boundOf(w.host))
      expect(
        await w.host.sendPaneKey({ type: 'pane', kind: 'tool_permission', bound: bound as string, number: 2 }),
      ).toBe('refused')
      expect(await w.host.sendPaneKey({ type: 'pane', kind: 'tool_permission', bound: `${bound}x`, number: 1 })).toBe(
        'refused',
      )
      expect(await w.host.sendPaneKey({ type: 'pane', kind: 'usage_limit', bound: bound as string })).toBe('refused')
      expect(w.pane.keys()).toBe('')
    },
    HARNESS_START_MS + t(40_000),
  )
})

async function boundOf(host: TmuxPtyHost) {
  const { readPaneSelect } = await import('../../src/supervisor/pane-select.ts')
  return readPaneSelect((await host.visibleRows()) ?? [])?.bound
}

/** The pane still shows the screen it started on. */
async function sameAs(host: TmuxPtyHost, rel: string) {
  const { readPaneSelect } = await import('../../src/supervisor/pane-select.ts')
  const a = readPaneSelect((await host.visibleRows()) ?? [])?.bound
  return a === readPaneSelect(parseCapture(readFileSync(join(FIX, `${rel}.txt`), 'utf8')))?.bound
}
