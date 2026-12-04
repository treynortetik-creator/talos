// Read aloud, the Listen button on an agent message, in a real browser (fake mode, VITE_FAKE=1): it is on the message, it
// shows Preparing and a failure in words, focus stays on the button, nothing overflows a phone, and it reads in both themes.
// The fake Mac has no voice command, so the tap ends in the plain-words failure; no audio is ever made or played.
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { t } from '@talos-app/testkit'

async function open(page: import('@playwright/test').Page) {
  await page.goto('/t/general')
  await page.waitForFunction(() => Boolean((window as unknown as { __talos?: unknown }).__talos))
  await expect(page.getByTestId('msg-agent').first()).toBeVisible()
}
const noHorizontalScroll = (page: import('@playwright/test').Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)

for (const colorScheme of ['light', 'dark'] as const) {
  test(`Listen: idle, preparing, failed; keyboard; fits the phone; accessible (${colorScheme})`, async ({
    page,
  }, info) => {
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' })
    await open(page)
    const row = page.getByTestId('msg-agent').first()
    const button = row.getByTestId('speak')
    await expect(button).toHaveAccessibleName('Listen to this message')
    expect((await button.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44)
    expect(await noHorizontalScroll(page)).toBe(true)
    await row.screenshot({ path: info.outputPath(`speak-idle-${colorScheme}.png`) })

    // keyboard: Tab can reach it, Enter asks
    await button.focus()
    await expect(button).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(button).toHaveAttribute('data-state', 'loading')
    await expect(button).toHaveAccessibleName('Cancel preparing audio')
    await expect(button).toBeFocused() // the button stays put, so a keyboard user keeps their place
    await row.screenshot({ path: info.outputPath(`speak-preparing-${colorScheme}.png`) })

    // the fake Mac answers 'working' once, then says it has no voice
    const alert = row.getByTestId('speak-status')
    await expect(alert).toContainText('no voice set up', { timeout: 8000 })
    await expect(alert).toHaveAttribute('role', 'alert')
    await expect(button).toHaveAccessibleName('Try again to this message')
    await expect(button).toBeFocused()
    expect(await noHorizontalScroll(page)).toBe(true)
    await row.screenshot({ path: info.outputPath(`speak-failed-${colorScheme}.png`) })
    const axe = await new AxeBuilder({ page }).include('[data-testid="msg-agent"]').analyze()
    expect(axe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([])
  })
}

test('the Mac being offline is said in words, not as an empty or loading row', async ({ page }) => {
  await open(page)
  await page.evaluate(() => {
    const t = (window as unknown as { __talos: { setMacOnline?: (b: boolean) => void } }).__talos
    t.setMacOnline?.(false)
  })
  const button = page.getByTestId('msg-agent').first().getByTestId('speak')
  await button.click()
  await expect(page.getByTestId('msg-agent').first().getByTestId('speak-status')).toContainText('offline')
})

/** 8 kHz, 8-bit mono silence: a real file the browser decodes and plays. */
function silentWav(seconds: number): Buffer {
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

/**
 * The preview app with the relay's media route beside it (Range, like the real one: WebKit will not play a plain 200). A real
 * server, not `page.route`: Playwright's WebKit routes the first media load and lets the element's later ones past (a 404).
 */
async function serveWithMedia(app: string, wav: Buffer) {
  const server = createServer(async (req, res) => {
    const url = req.url ?? '/'
    if (/^\/media\/md_[0-9A-Z]{26}(\?.*)?$/.test(url)) {
      const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range ?? '')
      const start = m?.[1] ? Number(m[1]) : 0
      const end = m?.[2] ? Math.min(Number(m[2]), wav.length - 1) : wav.length - 1
      res.writeHead(m ? 206 : 200, {
        'content-type': 'audio/wav',
        'accept-ranges': 'bytes',
        'content-length': String(end - start + 1),
        ...(m ? { 'content-range': `bytes ${start}-${end}/${wav.length}` } : {}),
      })
      res.end(wav.subarray(start, end + 1))
      return
    }
    const r = await fetch(app + url)
    res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'text/html' })
    res.end(Buffer.from(await r.arrayBuffer()))
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

test('a long message read in pieces: the first plays at once, then each next piece in order, in one audio element', async ({
  page,
}) => {
  const wav = silentWav(1)
  const media = await serveWithMedia(test.info().project.use.baseURL as string, wav)
  // a new origin, so the config's pinned Plain look is set here too
  await page.addInitScript(() => localStorage.setItem('talos-look', 'plain'))
  await page.goto(`${media.origin}/t/general?fake_voice=pieces`)
  await page.waitForFunction(() => Boolean((window as unknown as { __talosAudio?: unknown }).__talosAudio))
  await expect(page.getByTestId('msg-agent').first()).toBeVisible()
  // what the one element plays, in order (set up before the tap, so nothing sits between the button and the click)
  await page.evaluate(() => {
    const w = window as unknown as {
      __talosAudio: {
        element: () => HTMLAudioElement
        state: () => { item: { parts?: Array<{ mediaId: string }> } | null }
      }
      __played: string[]
      __order: string[]
      __elements: Set<HTMLAudioElement>
    }
    w.__played = []
    w.__order = []
    w.__elements = new Set()
    const a = w.__talosAudio.element()
    a.addEventListener('playing', () => {
      w.__elements.add(a)
      const parts = w.__talosAudio.state().item?.parts
      if (parts && parts.length >= w.__order.length) w.__order = parts.map((p) => p.mediaId)
      const id = a.dataset.piece ?? '' // the piece, not its src: the next piece may play from a blob URL
      if (w.__played[w.__played.length - 1] !== id) w.__played.push(id)
    })
  })
  const button = page.getByTestId('msg-agent').first().getByTestId('speak')
  await button.click()
  await expect(button).toHaveAttribute('data-state', 'playing')
  // all three pieces play, each once, in order, and then the clip ends (the button is back to Listen)
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __played: string[] }).__played.length), {
      timeout: t(15_000),
    })
    .toBe(3)
  const { played, order } = await page.evaluate(() => {
    const w = window as unknown as { __played: string[]; __order: string[] }
    return { played: w.__played, order: w.__order }
  })
  expect(order).toHaveLength(3)
  expect(played).toEqual(order) // the Mac's order, each piece once
  await expect(button).toHaveAttribute('data-state', 'idle', { timeout: t(10_000) })
  expect(await page.evaluate(() => (window as unknown as { __elements: Set<unknown> }).__elements.size)).toBe(1)
  expect(await noHorizontalScroll(page)).toBe(true)
  media.close()
})
