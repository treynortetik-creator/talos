// Item 6b in a real browser: the iPhone shell's TalosAudio plugin says an interruption began and ended, and the clip the system
// paused plays on by itself. A fake `window.Capacitor` stands in for the shell (installed before any page script runs, so the
// page takes the native adapter), the clip is a real <audio> playing a silent WAV in fake mode, and the "system pause" is the
// element paused from outside the player, the way WebKit pauses it for a call. What this cannot show is iOS itself: that is
// the simulator and phone check.
import { expect, type Page, test } from '@playwright/test'
import { t } from '@talos-app/testkit'

test.use({ bypassCSP: true, serviceWorkers: 'block' })

function wav(seconds: number): Buffer {
  const n = 8000 * seconds
  const b = Buffer.alloc(44 + n, 128)
  b.write('RIFF', 0)
  b.writeUInt32LE(36 + n, 4)
  b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(8000, 24)
  b.writeUInt32LE(8000, 28)
  b.writeUInt16LE(1, 32)
  b.writeUInt16LE(8, 34)
  b.write('data', 36)
  b.writeUInt32LE(n, 40)
  return b
}

type Shell = { modes: string[]; listeners: Record<string, (d: unknown) => void> }

async function start(page: Page) {
  await page.addInitScript(() => {
    const shell: Shell = { modes: [], listeners: {} }
    const w = window as unknown as Record<string, unknown>
    w.__shell = shell
    w.Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        TalosAudio: {
          setMode: async (o: { mode: string }) => void shell.modes.push(o.mode),
          setNowPlaying: async () => {},
          updateNowPlaying: async () => {},
          clearNowPlaying: async () => {},
          addListener: async (e: string, cb: (d: unknown) => void) => {
            shell.listeners[e] = cb
            return { remove: async () => {} }
          },
        },
      },
    }
  })
  const bytes = wav(60)
  await page.route('**/media/**', (route) => {
    const m = /bytes=(\d*)-(\d*)/.exec(route.request().headers().range ?? '')
    const s = m?.[1] ? Number(m[1]) : 0
    const e = m?.[2] ? Math.min(Number(m[2]), bytes.length - 1) : bytes.length - 1
    return route.fulfill({
      status: m ? 206 : 200,
      headers: {
        'content-type': 'audio/wav',
        'accept-ranges': 'bytes',
        'content-length': String(e - s + 1),
        ...(m ? { 'content-range': `bytes ${s}-${e}/${bytes.length}` } : {}),
      },
      body: bytes.subarray(s, e + 1),
    })
  })
  await page.goto('/t/general')
  await page.waitForFunction(() => Boolean((window as unknown as { __talosAudio?: unknown }).__talosAudio))
  await page.evaluate(() => {
    const w = window as unknown as {
      __talosAudio: { open: (i: object, src: string, rest: unknown[], o: object) => void }
    }
    w.__talosAudio.open({ key: 'm_1', mediaId: 'md_1', title: 'A clip' }, '/media/md_1?c=2', [], { play: true })
  })
  await expect.poll(async () => (await player(page)).t, { timeout: t(15_000) }).toBeGreaterThan(0.5)
  expect(
    await page.evaluate(() => Boolean((window as unknown as { __shell: Shell }).__shell.listeners.interruption)),
  ).toBe(true)
}

const player = (page: Page) =>
  page.evaluate(() => {
    const a = document.getElementById('talos-audio') as HTMLAudioElement
    return { paused: a.paused, t: a.currentTime }
  })
/** The shell's event, as the plugin's notifyListeners delivers it. Returns how many route calls the page made inside it. */
const send = (page: Page, event: string, data: unknown) =>
  page.evaluate(
    ([e, d]) => {
      const shell = (window as unknown as { __shell: Shell }).__shell
      const before = shell.modes.length
      shell.listeners[e as string]?.(d)
      return shell.modes.slice(before)
    },
    [event, data] as const,
  )
/** WebKit pausing the element for a call: from outside the player, so nobody on the page asked for it. */
async function systemPause(page: Page) {
  await page.evaluate(() => (document.getElementById('talos-audio') as HTMLAudioElement).pause())
  await expect.poll(async () => (await player(page)).paused, { timeout: t(5_000) }).toBe(true)
}

test('the clip the system paused plays on when the interruption ends with shouldResume', async ({ page }) => {
  test.setTimeout(t(60_000))
  await start(page)
  await send(page, 'interruption', { phase: 'began' })
  await systemPause(page)
  const at = (await player(page)).t
  expect(await send(page, 'interruption', { phase: 'ended', shouldResume: true })).toEqual(['playback'])
  await expect.poll(async () => (await player(page)).t, { timeout: t(15_000) }).toBeGreaterThan(at + 0.3)
  expect((await player(page)).paused).toBe(false)
})

test("the owner's pause, or shouldResume false, stays paused; the lock screen's Play still plays", async ({ page }) => {
  test.setTimeout(t(60_000))
  await start(page)
  // The owner's pause: the end of a call does not undo it (no route call means no start: the start asks for the route first).
  await page.evaluate(() => (window as unknown as { __talosAudio: { pause: () => void } }).__talosAudio.pause())
  await expect.poll(async () => (await player(page)).paused, { timeout: t(5_000) }).toBe(true)
  await send(page, 'interruption', { phase: 'began' })
  expect(await send(page, 'interruption', { phase: 'ended', shouldResume: true })).toEqual([])
  expect((await player(page)).paused).toBe(true)

  // The system's pause, but iOS says not to resume.
  expect(await send(page, 'remoteCommand', { action: 'play' })).toEqual(['playback'])
  await expect.poll(async () => (await player(page)).paused, { timeout: t(5_000) }).toBe(false)
  await send(page, 'interruption', { phase: 'began' })
  await systemPause(page)
  expect(await send(page, 'interruption', { phase: 'ended', shouldResume: false })).toEqual([])
  expect((await player(page)).paused).toBe(true)

  // The lock screen's Play after that interruption.
  const at = (await player(page)).t
  expect(await send(page, 'remoteCommand', { action: 'play' })).toEqual(['playback'])
  await expect.poll(async () => (await player(page)).t, { timeout: t(15_000) }).toBeGreaterThan(at + 0.3)
  expect((await player(page)).paused).toBe(false)
})
