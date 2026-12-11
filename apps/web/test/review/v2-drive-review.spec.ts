// Adversarial review of PR #43 (V2 WP-V3, driving mode, web). Every test here drives the real web client in fake mode
// (VITE_FAKE=1) through the same seams as test/drive/drive.spec.ts: the fake client's store, the signed frames it
// records, the real /drive screen, the real queue and its one <audio data-testid="drive-audio">. Browser APIs Playwright
// cannot exercise (speechSynthesis, Wake Lock, Media Session) are replaced by recording stubs.
// Each test names the finding it proves (F-numbers).
import { expect, type Page, test } from '@playwright/test'

type Fake = {
  sent: Array<Record<string, unknown>>
  failNextPatchWith(code: string): void
  patchConfig(patch: unknown, opts?: unknown): Promise<void>
  store: {
    setState(fn: (s: Record<string, unknown>) => Record<string, unknown>): void
    getState(): Record<string, unknown>
  }
}
/** 8 kHz 8-bit silence. */
function wav(seconds: number): Buffer {
  const n = 8000 * seconds
  const b = Buffer.alloc(44 + n, 0x80)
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

/** Recording stubs for every browser API driving mode touches. Installed before the app loads. */
async function instrument(page: Page, opts: { wakeGrantMs?: number } = {}) {
  await page.route('**/media/md_bad*', (r) => r.fulfill({ status: 404, body: 'gone' }))
  // WebKit loads media with Range requests; answering them with a plain 200 makes the load fail now and then (error
  // code 4) under CI load. A real server answers 206, so the stub does too.
  await page.route('**/media/md_ok*', (r) => {
    const body = wav(4)
    const m = /bytes=(\d*)-(\d*)/.exec(r.request().headers().range ?? '')
    if (!m) return r.fulfill({ status: 200, contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body })
    const start = m[1] ? Number(m[1]) : 0
    const end = Math.min(m[2] ? Number(m[2]) : body.length - 1, body.length - 1)
    return r.fulfill({
      status: 206,
      contentType: 'audio/wav',
      headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${body.length}` },
      body: body.subarray(start, end + 1),
    })
  })
  await page.addInitScript(
    ({ wakeGrantMs }) => {
      const p = {
        spoken: [] as Array<{ text: string; audioPlaying: boolean; at: number }>,
        speechCancels: 0,
        speechPauses: 0,
        audioContexts: 0,
        audioPlayTargets: [] as HTMLMediaElement[],
        wake: { granted: 0, released: 0 },
        msHandlers: {} as Record<string, (() => void) | null>,
      }
      ;(window as unknown as { __probe: typeof p }).__probe = p
      const driveAudioPlaying = () => {
        const a = document.querySelector('[data-testid="drive-audio"]') as HTMLAudioElement | null
        return !!a && !a.paused && !a.ended
      }
      // speechSynthesis: records what was said and what else was going on at that moment.
      class U {
        text: string
        constructor(t: string) {
          this.text = t
        }
      }
      Object.defineProperty(window, 'SpeechSynthesisUtterance', { value: U, configurable: true })
      Object.defineProperty(window, 'speechSynthesis', {
        configurable: true,
        value: {
          speaking: false,
          speak(u: { text: string }) {
            p.spoken.push({ text: u.text, audioPlaying: driveAudioPlaying(), at: Date.now() })
            this.speaking = true
          },
          cancel() {
            p.speechCancels++
            this.speaking = false
          },
          pause() {
            p.speechPauses++
          },
          resume() {},
        },
      })
      // Web Audio: count every AudioContext, real or webkit-prefixed.
      class FakeCtx {
        constructor() {
          p.audioContexts++
        }
        createAnalyser() {
          return { fftSize: 512, getByteTimeDomainData() {} }
        }
        createMediaStreamSource() {
          return { connect() {} }
        }
        close() {
          return Promise.resolve()
        }
      }
      Object.defineProperty(window, 'AudioContext', { value: FakeCtx, configurable: true, writable: true })
      Object.defineProperty(window, 'webkitAudioContext', { value: FakeCtx, configurable: true, writable: true })
      // Every element play() is called on.
      const play = HTMLMediaElement.prototype.play
      HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
        if (this instanceof HTMLAudioElement) p.audioPlayTargets.push(this)
        return play.call(this)
      }
      // Wake Lock that takes `wakeGrantMs` to be granted (iOS can be slow while the page settles).
      Object.defineProperty(navigator, 'wakeLock', {
        configurable: true,
        value: {
          request: () =>
            new Promise((resolve) =>
              setTimeout(() => {
                p.wake.granted++
                let done = false
                resolve({
                  release() {
                    if (!done) p.wake.released++
                    done = true
                    return Promise.resolve()
                  },
                })
              }, wakeGrantMs),
            ),
        },
      })
      // Media Session: keep the handlers so a test can press the lock-screen / car buttons.
      Object.defineProperty(navigator, 'mediaSession', {
        configurable: true,
        value: {
          metadata: null,
          setActionHandler(a: string, fn: (() => void) | null) {
            p.msHandlers[a] = fn
          },
        },
      })
    },
    { wakeGrantMs: opts.wakeGrantMs ?? 10 },
  )
}

const pushAgent = (page: Page, partial: Record<string, unknown>) =>
  page.evaluate((m) => {
    const t = (window as unknown as { __talos: Fake }).__talos
    t.store.setState((s) => {
      const messages = s.messages as Record<string, unknown[]>
      const thread = (m.thread_id as string) ?? 'general'
      const msg = {
        thread_id: thread,
        author: 'agent',
        kind: 'text',
        format: 'plain',
        attachments: [],
        via: 'app',
        created_at: new Date().toISOString(),
        ...m,
      }
      const list = [...(messages[thread] ?? [])]
      if (m.__prepend) list.unshift(msg)
      else list.push(msg)
      return { ...s, messages: { ...messages, [thread]: list } }
    })
  }, partial)

const voice = (id: string, replyTo: string, media: string, thread = 'general') => ({
  id,
  thread_id: thread,
  kind: 'voice_note',
  reply_to: replyTo,
  attachments: [
    {
      media_id: media,
      kind: 'audio',
      role: 'voice_reply',
      mime: 'audio/wav',
      name: 'reply.wav',
      size: 1000,
      sha256: 'a'.repeat(64),
      duration_ms: 4000,
    },
  ],
})

/** What another device (or a config.sync from the Mac) does to driving_until: rev+1, new value. */
const setUntilFromElsewhere = (page: Page, until: string | null) =>
  page.evaluate((u) => {
    const t = (window as unknown as { __talos: Fake }).__talos
    t.store.setState((s) => {
      const c = s.config as { rev: number; voice_notes: Record<string, unknown> }
      return { ...s, config: { ...c, rev: c.rev + 1, voice_notes: { ...c.voice_notes, driving_until: u } } }
    })
  }, until)

const audio = (page: Page) => page.getByTestId('drive-audio')
const audioSrc = (page: Page) => audio(page).evaluate((a: HTMLAudioElement) => a.src)
const audioPaused = (page: Page) => audio(page).evaluate((a: HTMLAudioElement) => a.paused)
async function startOnDrive(page: Page) {
  await page.goto('/drive')
  await page.getByRole('button', { name: 'Start driving' }).click()
  await expect(page.getByTestId('drive-status')).toBeVisible()
}

// The PWA service worker has a fetch handler; in WebKit, requests that pass through it bypass page.route, so the media
// stubs above were never hit on iphone (the preview server answered /media/* with index.html, error code 4) and F1, F4
// and F9 failed there for a harness reason. Blocking the worker keeps every request on the stubs. (Re-check 2026-10-30.)
test.use({ serviceWorkers: 'block' })

// Never, in any test below: a card resolved from /drive.
test.afterEach(async ({ page }) => {
  const resolved = await page
    .evaluate(() => (window as unknown as { __talos?: Fake }).__talos?.sent.filter((f) => f.type === 'card.resolve'))
    .catch(() => [])
  expect(resolved ?? []).toEqual([])
})

// ---- F1: one failed clip wedges the queue ---------------------------------------------------------------------------
test('F1: a voice clip that fails to load does not silence every reply after it', async ({ page }) => {
  await instrument(page)
  await startOnDrive(page)
  await pushAgent(page, { id: 'm_01JBF3V7Q8K2M4N6P8R0S2T4F1', text: 'First.' })
  await pushAgent(page, voice('m_01JBF3V7Q8K2M4N6P8R0S2T4F2', 'm_01JBF3V7Q8K2M4N6P8R0S2T4F1', 'md_bad1'))
  await pushAgent(page, { id: 'm_01JBF3V7Q8K2M4N6P8R0S2T4F3', text: 'Second.' })
  await pushAgent(page, voice('m_01JBF3V7Q8K2M4N6P8R0S2T4F4', 'm_01JBF3V7Q8K2M4N6P8R0S2T4F3', 'md_ok2'))
  // The second reply must be heard without anyone looking at the screen to press Skip.
  await expect.poll(() => audioSrc(page), { timeout: 8_000 }).toMatch(/md_ok2/)
  await expect.poll(() => audioPaused(page), { timeout: 8_000 }).toBe(false)
})

// ---- F8: re-extend resurrects driving that another device turned off -----------------------------------------------
test('F8: a /drive re-extend that hits config_conflict because driving was turned off elsewhere does not turn it back on', async ({
  page,
}) => {
  await instrument(page)
  await page.clock.install()
  await startOnDrive(page)
  await setUntilFromElsewhere(page, new Date(Date.now() + 29 * 60_000).toISOString())
  // The next patch (the re-extend) races the other device: its config.sync (driving off) lands first, so the patch
  // fails with config_conflict, exactly what the relay does on a stale base_rev.
  await page.evaluate(() => {
    const t = (window as unknown as { __talos: Fake }).__talos
    const orig = t.patchConfig.bind(t)
    let first = true
    t.patchConfig = async (patch, o) => {
      if (first) {
        first = false
        t.store.setState((s) => {
          const c = s.config as { rev: number; voice_notes: Record<string, unknown> }
          return { ...s, config: { ...c, rev: c.rev + 1, voice_notes: { ...c.voice_notes, driving_until: null } } }
        })
        t.failNextPatchWith('config_conflict')
      }
      return orig(patch, o)
    }
  })
  await page.clock.runFor(31_000) // the 30 s re-extend tick
  await page.clock.runFor(1_000) // waitForNewRev (600 ms) and the retry
  await page.waitForTimeout(300)
  const until = await page.evaluate(
    () =>
      (
        (window as unknown as { __talos: Fake }).__talos.store.getState().config as {
          voice_notes: { driving_until: unknown }
        }
      ).voice_notes.driving_until,
  )
  expect(until, 'driving was switched back on after another device turned it off').toBeNull()
})

// ---- F13 (spec gap): parked with /drive on screen ------------------------------------------------------------------
test('F13 SPEC GAP: parked with /drive left on screen, driving mode still ends (2 h expiry not defeated forever)', async ({
  page,
}) => {
  await instrument(page)
  await page.clock.install()
  await startOnDrive(page)
  // 13 hours, 10 minutes at a time (each step fires the 30 s re-extend tick once).
  for (let i = 0; i < 78; i++) await page.clock.fastForward(10 * 60_000)
  await page.waitForTimeout(300)
  const until = await page.evaluate(
    () =>
      (
        (window as unknown as { __talos: Fake }).__talos.store.getState().config as {
          voice_notes: { driving_until: string | null }
        }
      ).voice_notes.driving_until,
  )
  const stillOn = until !== null && Date.parse(until) > (await page.evaluate(() => Date.now()))
  expect(stillOn, 'the 30-min re-extend + held wake lock keep driving on indefinitely').toBe(false)
})
