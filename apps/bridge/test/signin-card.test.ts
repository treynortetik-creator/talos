// ci-requires: tmux
// A thread session's Claude sign-in, from its pane to the owner's phone and back (docs/OPTION-C.md "Signing in from the phone").
// Real here: the thread's tmux pane (a private socket, never the owner's) showing the captured "Not logged in" screen, the screen
// detector, the supervisor's sign-in driver and desk, a login child on a real pty, the bridge, and a phone that signs. Stand-ins:
// the relay, and a `claude` script that takes only the code it issued.

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  bindingFrom,
  type CardT,
  dialogOf,
  editedHash,
  SIGNIN_APP_FRESH_MS,
  SIGNIN_CARD_FEATURE,
  SIGNIN_CLOSED_TEXT,
  SIGNIN_CODE_FIELD,
  SIGNIN_DONE_TEXT,
  SIGNIN_FILES,
  SIGNIN_NOT_TAKEN_TEXT,
  SIGNIN_UNVERIFIED_TEXT,
  SIGNIN_WRONG_CODE_TEXT,
  SignInAppFile,
  SignInFile,
  type WorkerEntryT,
} from '@talos-app/protocol'
import { t, testTmuxSocket } from '@talos-app/testkit'
import { DeviceStore } from '../src/devices.ts'
import { systemIdentity } from '../src/supervisor/proc.ts'
import { claudeIsReady, liveDialog } from '../src/supervisor/screen.ts'
import { appTakesSignInCode, ownerActiveAt, SignInDesk } from '../src/supervisor/signin-desk.ts'
import { signInDriverFor } from '../src/supervisor/signin-wiring.ts'
import { versionIsSupported } from '../src/supervisor/tmux-commands.ts'
import { TmuxPtyHost } from '../src/supervisor/tmux-host.ts'
import { pushCardResolvePastRelay, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(240_000))

const TMUX = spawnSync('sh', ['-c', 'command -v tmux']).stdout?.toString().trim() ?? ''
const haveTmux = TMUX !== '' && versionIsSupported(spawnSync(TMUX, ['-V']).stdout?.toString() ?? '')
const CONF = resolve(import.meta.dir, '../../desktop/Resources/tmux.conf')
const SCREENS = resolve(import.meta.dir, '../../desktop/Tests/Fixtures/real-2.1.318')

/** Longer than the 120 characters a dialog card's free text takes: a real code can be. */
const GOOD = `GoodCode1234567890abcdefGHIJKLMNOPQRSTUVWXYZ0123456789-_#${'state'.repeat(16)}`
const LINK = 'https://claude.ai/oauth/authorize?code=true&state=abc123'
const FLAGGED = ['schedules/1', 'thread-sessions/1', 'needs-you/1', SIGNIN_CARD_FEATURE]

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

/** The whole rig. `features` is what the relay's `ready` lists. */
async function rig(
  opts: {
    features?: string[]
    limitMs?: number
    /** The desk does not know the phone's key while this says so. */
    unknownDevice?: () => boolean
    /** The login does not take the code while this says so. */
    notTaken?: () => boolean
  } = {},
) {
  const h = await startHarness({
    relay: { relayFeatures: opts.features ?? FLAGGED },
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
  cleanups.push(() => h.stop())

  // the stand-in claude: signed in once its state file exists
  const dir = mkdtempSync(join(tmpdir(), 'talos-signin-card-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const signedInFile = join(dir, 'in')
  const typed = join(dir, 'typed')
  const claude = join(dir, 'claude')
  writeFileSync(
    claude,
    `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  if [ -f "${signedInFile}" ]; then echo '{"loggedIn":true}'; exit 0; fi
  echo '{"loggedIn":false}'; exit 1
fi
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then
  echo "If the browser did not open, visit: ${LINK}"
  printf "Paste code here if prompted > "
  read code
  echo typed >> "${typed}"
  if [ "$code" = "${GOOD}" ]; then touch "${signedInFile}"; echo "Login successful."; exit 0; fi
  echo "Invalid code. Please try again."; exit 1
fi
exit 2
`,
  )
  chmodSync(claude, 0o755)

  // the thread's pane, in real tmux: the captured signed-out screen until the sign-in is there, then the captured input box
  const socket = testTmuxSocket(`${process.pid}-signin`)
  const host = () =>
    new TmuxPtyHost({
      tmux: TMUX,
      configPath: CONF,
      session: 't-trip',
      socket,
      identity: systemIdentity,
      pollMs: 100,
      baseEnv: { PATH: process.env.PATH },
      launchDir: join(dir, 'launch'),
      keyGuard: () => true,
    })
  const script = `if [ -f "${signedInFile}" ]; then cat "${SCREENS}/empty-input.txt"; else cat "${SCREENS}/login-not-logged-in.txt"; fi; sleep 120`
  const launch = {
    session: 't-trip',
    argv: ['sh', '-c', script],
    cwd: dir,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir },
  }
  let pane = host()
  await pane.start(launch)
  const restarts: string[] = []
  cleanups.push(() => {
    pane.detach()
    // this private socket only
    spawnSync(TMUX, ['-L', socket, 'kill-server'], { env: { PATH: process.env.PATH ?? '' } })
    rmSync(join('/tmp', `tmux-${process.getuid?.()}`, socket), { force: true })
  })

  let screen: string[] = []
  const atLogin = () => liveDialog(screen).kind === 'login_expired'
  const audit: string[] = []
  const driver = signInDriverFor({
    home: h.home,
    env: () => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir }),
    claude: () => claude,
    main: {
      signedOut: () => false,
      status: () => ({ phase: 'running' }) as never,
      stop: async () => {},
      start: async () => {},
    },
    stoppedFlag: join(dir, 'stopped'),
    threads: () => [{ id: 'trip' }],
    workers: {
      entry: () => (atLogin() ? ({ needs_you: { kind: 'sign in' } } as unknown as WorkerEntryT) : undefined),
      restart: async (id) => {
        restarts.push(id)
        pane.signal('SIGKILL')
        await pane.close()
        pane.detach()
        pane = host()
        await pane.start(launch)
      },
    },
    audit: (e, f) => audit.push(`${e} ${JSON.stringify(f ?? {})}`),
    ...(opts.limitMs ? { limitMs: opts.limitMs } : {}),
  })
  const devices = new DeviceStore(join(h.home, 'devices.json'))
  const desk = new SignInDesk({
    home: h.home,
    signIn: {
      state: () => driver.state(),
      waiting: () => driver.waiting(),
      submitCode: async (code) => (opts.notTaken?.() ? { ok: false, reason: 'write_failed' } : driver.submitCode(code)),
    },
    pinnedKey: (id) => (opts.unknownDevice?.() ? undefined : devices.pinnedKey(id)),
    audit: (e, f) => audit.push(`${e} ${JSON.stringify(f ?? {})}`),
  })
  // the supervisor's look and the bridge's poll, faster than their one-second ones
  let busy = false
  let looks = 0
  const timer = setInterval(async () => {
    if (busy) return
    busy = true
    try {
      screen = (await pane.visibleRows()) ?? screen
      h.bridge.optionCTick()
      await driver.tick()
      await desk.tick()
      looks++
    } finally {
      busy = false
    }
  }, 100)
  cleanups.push(async () => {
    clearInterval(timer)
    driver.cancel()
    await driver.settled()
  })

  const fromBridge = (type: string) =>
    h.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === type).map((r) => r.raw)
  const cards = () =>
    fromBridge('card.create')
      .map((r) => r.card as CardT)
      .filter((c) => dialogOf(c)?.signin_url !== undefined)
  const updates = (id: string) =>
    fromBridge('card.update').filter((r) => r.card_id === id) as unknown as Array<{
      state: string
      result?: { ok: boolean; text: string }
    }>
  const card = async (n = 1) => {
    await waitFor(() => cards().length >= n, t(15_000), `sign-in card ${n}`)
    return cards()[n - 1] as CardT
  }
  const send = (c: CardT, code: string) => {
    const edited = { fields: [{ key: SIGNIN_CODE_FIELD, value: code }] }
    return h.app.resolveCard(c, 'primary', c.payload_hash, { edited, edited_hash: editedHash(bindingFrom(c), edited) })
  }
  return {
    h,
    dir,
    audit,
    restarts,
    looks: () => looks,
    cardState: () => desk.cardState(),
    card,
    cards,
    updates,
    send,
    errors: () => fromBridge('error'),
    signedIn: () => existsSync(signedInFile),
    typedCount: () => (existsSync(typed) ? readFileSync(typed, 'utf8').trim().split('\n').length : 0),
    paneReady: () => claudeIsReady(screen),
    atLogin,
  }
}

/** Every file under `root` that holds `needle`. */
function filesHolding(root: string, needle: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(root)) {
    const p = join(root, name)
    const st = statSync(p, { throwIfNoEntry: false })
    if (st?.isDirectory()) out.push(...filesHolding(p, needle))
    else if (st?.isFile() && readFileSync(p).includes(needle)) out.push(p)
  }
  return out
}

// skip: needs tmux 3.2 or newer for the thread's pane
describe.skipIf(!haveTmux)('a thread sign-in on the phone', () => {
  test('the card appears when the pane asks to sign in, and the signed code unblocks the pane', async () => {
    const x = await rig()
    await waitFor(x.atLogin, t(10_000), 'the pane to show the sign-in screen')
    const c = await x.card()
    // the supervisor hears the card is posted only after it went, so its thread line can name it
    await waitFor(() => x.cardState() === 'posted', t(15_000), 'the posted card to be said')
    expect(c.title).toBe('Claude needs you to sign in on Trip')
    expect(c.thread_id).toBe('trip')
    expect(dialogOf(c)?.signin_url).toBe(LINK)
    expect(x.paneReady()).toBe(false)

    await x.send(c, GOOD)
    await waitFor(x.signedIn, t(15_000), 'the login to take the code')
    await waitFor(x.paneReady, t(15_000), 'the thread pane to come back signed in')
    expect(x.restarts).toEqual(['trip'])
    await waitFor(() => x.updates(c.id).some((u) => u.state === 'done'), t(10_000), 'the card to close')
    expect(x.updates(c.id).at(-1)?.result).toMatchObject({ ok: true, text: SIGNIN_DONE_TEXT })
    expect(x.cards()).toHaveLength(1)
    expect(x.typedCount()).toBe(1)
    // the code is not kept: not in the answer file, the history, the ledger or a log under the Talos home
    expect(existsSync(join(x.h.home, SIGNIN_FILES.answer))).toBe(false)
    expect(filesHolding(x.h.home, GOOD)).toEqual([])
    expect(x.audit.join('\n')).not.toContain(GOOD)
  })

  test('a wrong code fails that card, raises a new one, and the right code then works', async () => {
    const x = await rig()
    const first = await x.card()
    await x.send(first, 'WrongCodeWrongCode123')
    const second = await x.card(2)
    expect(second.body).toContain("That code didn't work")
    await waitFor(() => x.updates(first.id).some((u) => u.state === 'failed'), t(10_000), 'the first card to fail')
    expect(x.updates(first.id).at(-1)?.result).toMatchObject({ ok: false, text: SIGNIN_WRONG_CODE_TEXT })
    expect(x.signedIn()).toBe(false)
    expect(x.restarts).toEqual([])
    await x.send(second, GOOD)
    await waitFor(x.paneReady, t(15_000), 'the pane after the second code')
  })

  test('a code the login did not take gets one new card for the same link, and that card signs in', async () => {
    let fail = true
    const x = await rig({ notTaken: () => fail })
    const first = await x.card()
    await x.send(first, GOOD)
    const second = await x.card(2)
    expect(dialogOf(second)?.signin_url).toBe(LINK)
    await waitFor(() => x.updates(first.id).some((u) => u.state === 'failed'), t(10_000), 'the first card to fail')
    expect(x.updates(first.id).at(-1)?.result).toMatchObject({ ok: false, text: SIGNIN_NOT_TAKEN_TEXT })
    // what was said about the first tap does not close the new card
    expect(x.h.bridge.ctx.ledger.get(second.id)?.state).toBe('pending')
    fail = false
    await x.send(second, GOOD)
    await waitFor(x.paneReady, t(15_000), 'the pane after the second card')
    await waitFor(() => x.updates(second.id).some((u) => u.state === 'done'), t(10_000), 'the second card to close')
  })

  test('a tap the computer cannot check gets one new card, never a second', async () => {
    const x = await rig({ unknownDevice: () => true })
    const first = await x.card()
    await x.send(first, GOOD)
    const second = await x.card(2)
    await x.send(second, GOOD)
    await waitFor(() => x.updates(second.id).some((u) => u.state === 'failed'), t(10_000), 'the second card to fail')
    expect(x.updates(second.id).at(-1)?.result).toMatchObject({ ok: false, text: SIGNIN_UNVERIFIED_TEXT })
    const looks = x.looks()
    await waitFor(() => x.looks() > looks + 15, t(10_000), 'more looks')
    expect(x.cards()).toHaveLength(2)
    expect(x.typedCount()).toBe(0)
  })

  test('a tap with no code, and an answer file nobody signed, type nothing; the card still takes the real one', async () => {
    const x = await rig()
    const c = await x.card()
    // a plain approve: refused before the ledger moves
    await x.h.app.resolveCard(c, 'primary', c.payload_hash)
    await waitFor(() => x.errors().length > 0, t(10_000), 'the refusal')
    expect(x.h.bridge.ctx.ledger.get(c.id)?.state).toBe('pending')
    // a file another program wrote, claiming a signature
    const prompt = SignInFile.parse(JSON.parse(readFileSync(join(x.h.home, SIGNIN_FILES.state), 'utf8'))).prompt
    if (!prompt) throw new Error('no prompt')
    const edited = { fields: [{ key: SIGNIN_CODE_FIELD, value: GOOD }] }
    writeFileSync(
      join(x.h.home, SIGNIN_FILES.answer),
      JSON.stringify({
        v: 1,
        signin_id: prompt.id,
        at: new Date().toISOString(),
        proof: {
          signed: JSON.stringify({ type: 'card.resolve', action: 'primary', card_id: c.id, edited }),
          osig: 'A'.repeat(86),
          device_id: x.h.app.device.deviceId,
          binding: JSON.stringify(bindingFrom(c)),
        },
      }),
    )
    await waitFor(() => x.audit.some((a) => a.startsWith('signin_answer_refused')), t(10_000), 'the refused file')
    expect(x.typedCount()).toBe(0)
    expect(x.signedIn()).toBe(false)
    await x.send(c, GOOD)
    await waitFor(x.signedIn, t(15_000), 'the real code')
    // what was said about the other program's file is not said about the owner's tap
    await waitFor(
      () => x.updates(c.id).some((u) => u.state === 'done' || u.state === 'failed'),
      t(10_000),
      'the card to end',
    )
    expect(x.updates(c.id).at(-1)?.result).toMatchObject({ ok: true, text: SIGNIN_DONE_TEXT })
  })

  test('a sign-in nobody answers runs out: the card closes, and a late code types nothing', async () => {
    const x = await rig({ limitMs: 2500 })
    const c = await x.card()
    await waitFor(
      () => x.updates(c.id).some((u) => u.state === 'superseded' || u.state === 'expired'),
      t(15_000),
      'the card to end',
    )
    const end = x.updates(c.id).at(-1)
    if (end?.state === 'superseded') expect(end.result?.text).toBe(SIGNIN_CLOSED_TEXT)
    // the relay refuses a late tap itself; one pushed past it is refused by the Mac too
    const edited = { fields: [{ key: SIGNIN_CODE_FIELD, value: GOOD }] }
    await pushCardResolvePastRelay(x.h, c, c.payload_hash, 'primary', {
      edited,
      edited_hash: editedHash(bindingFrom(c), edited),
    })
    await waitFor(() => x.errors().length > 0, t(10_000), 'the late tap to be refused')
    expect(['superseded', 'expired']).toContain(x.h.bridge.ctx.ledger.get(c.id)?.state as string)
    expect(existsSync(join(x.h.home, SIGNIN_FILES.answer))).toBe(false)
    expect(x.typedCount()).toBe(0)
    expect(x.signedIn()).toBe(false)
  })

  test('an app with no code box (a relay that does not list signin-card/1): no login starts and no card is made', async () => {
    const x = await rig({ features: ['schedules/1', 'thread-sessions/1', 'needs-you/1'] })
    await waitFor(x.atLogin, t(10_000), 'the sign-in screen')
    // many looks of both sides pass
    for (let i = 0; i < 20; i++) {
      const before = x.h.relay.frames.length
      x.h.bridge.optionCTick()
      await waitFor(() => x.h.relay.frames.length >= before, 1000, 'a look')
      await Bun.sleep(100) // timing-ok: nothing should happen, so there is no event to wait for
    }
    expect(existsSync(join(x.h.home, SIGNIN_FILES.app))).toBe(false)
    expect(existsSync(join(x.h.home, SIGNIN_FILES.state))).toBe(false)
    expect(x.audit.some((a) => a.startsWith('signin_started'))).toBe(false)
    expect(x.cards()).toEqual([])
  })
})

// skip: needs tmux 3.2 or newer for the thread's pane
describe.skipIf(!haveTmux)('what the supervisor hears from the bridge', () => {
  const appFile = (home: string) => {
    const path = join(home, SIGNIN_FILES.app)
    return existsSync(path) ? SignInAppFile.parse(JSON.parse(readFileSync(path, 'utf8'))) : null
  }

  test('when the owner was last heard from, and nothing at all while the relay is gone', async () => {
    const x = await rig()
    await waitFor(() => appFile(x.h.home) !== null, t(10_000), 'the app file')
    expect(appFile(x.h.home)?.owner_at).toBeUndefined()
    await x.h.app.sendMessage('general', 'are you there')
    await waitFor(() => appFile(x.h.home)?.owner_at !== undefined, t(20_000), 'the owner to be noted')
    expect(ownerActiveAt(x.h.home)).toBeGreaterThan(0)
    expect(appTakesSignInCode(x.h.home)).toBe(true)
    // the relay goes: no phone can be shown a card, so the file goes at once and no login starts on it
    await x.h.relay.stop()
    await waitFor(() => !existsSync(join(x.h.home, SIGNIN_FILES.app)), t(10_000), 'the app file to go')
    expect(appTakesSignInCode(x.h.home)).toBe(false)
  })
})

// skip: needs tmux 3.2 or newer for the thread's pane
describe.skipIf(!haveTmux)('a bridge that stops', () => {
  test('takes back its word that a phone can take a code', async () => {
    const x = await rig()
    const file = join(x.h.home, SIGNIN_FILES.app)
    await waitFor(() => existsSync(file), t(10_000), 'the app file')
    x.h.bridge.ctx.dialogs?.stop()
    expect(existsSync(file)).toBe(false)
  })
})

describe('a new supervisor', () => {
  test('leaves no code the last one had taken, and says at once that its link is gone', () => {
    const home = mkdtempSync(join(tmpdir(), 'talos-signin-app-'))
    cleanups.push(() => rmSync(home, { recursive: true, force: true }))
    const taken = join(home, `${SIGNIN_FILES.answer}.taken`)
    const state = join(home, SIGNIN_FILES.state)
    writeFileSync(taken, 'a code')
    writeFileSync(state, JSON.stringify({ v: 1, at: '2026-11-07T10:00:00.000Z' }))
    new SignInDesk({
      home,
      signIn: { state: () => ({ phase: 'idle' }), waiting: () => null, submitCode: async () => ({ ok: true }) },
      pinnedKey: () => undefined,
      audit: () => {},
      now: () => Date.parse('2026-11-08T10:00:00.000Z'),
    })
    expect(existsSync(taken)).toBe(false)
    expect(SignInFile.parse(JSON.parse(readFileSync(state, 'utf8')))).toEqual({
      v: 1,
      at: '2026-11-08T10:00:00.000Z',
    })
  })
})

describe('whether the app can take a code', () => {
  test('only a fresh signin-app.json says so', () => {
    const home = mkdtempSync(join(tmpdir(), 'talos-signin-app-'))
    cleanups.push(() => rmSync(home, { recursive: true, force: true }))
    const now = Date.parse('2026-11-07T10:00:00.000Z')
    const write = (body: string) => writeFileSync(join(home, SIGNIN_FILES.app), body)
    expect(appTakesSignInCode(home, now)).toBe(false)
    write(JSON.stringify({ v: 1, at: new Date(now).toISOString() }))
    expect(appTakesSignInCode(home, now)).toBe(true)
    expect(appTakesSignInCode(home, now + SIGNIN_APP_FRESH_MS + 1)).toBe(false)
    expect(appTakesSignInCode(home, now - SIGNIN_APP_FRESH_MS - 1)).toBe(false)
    write('not json')
    expect(appTakesSignInCode(home, now)).toBe(false)
  })
})
