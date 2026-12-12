import { expect, type Page, test } from '@playwright/test'

// Fake mode (VITE_FAKE=1). Every attachment has one Download (desktop) / Share (phone) control that hands over the same bytes
// the viewer shows, under the attachment's own name. Nothing is sent anywhere: the media route is stubbed here.
const HTML = '<!doctype html><title>Notes</title><h1>Quarterly notes</h1>'

test.use({ serviceWorkers: 'block' })

type Stubs = { head?: number; get?: number }

async function send(
  page: Page,
  file = { name: 'quarterly-notes.html', mimeType: 'text/html', body: HTML },
  s: Stubs = {},
) {
  const gets: string[] = []
  await page.context().route('**/media/**', (r) => {
    const m = r.request().method()
    if (m === 'GET') gets.push(r.request().url())
    const status = (m === 'HEAD' ? s.head : s.get) ?? 200
    return r.fulfill({ status, contentType: file.mimeType, body: status === 200 && m === 'GET' ? file.body : '' })
  })
  await page.goto('/t/general')
  await page.getByTestId('pick-files').setInputFiles({
    name: file.name,
    mimeType: file.mimeType,
    buffer: Buffer.from(file.body),
  })
  await page.getByRole('button', { name: 'Send' }).click()
  return gets
}

/** share() that throws NotAllowedError unless it is called in the same turn as a click, like a phone browser does. */
async function stubShare(page: Page, mode: 'sync-only' | 'always-refuse' = 'sync-only') {
  await page.addInitScript((m) => {
    const w = window as unknown as { __shared: unknown[]; __inClick: boolean; __blobs: number; __tries: number }
    w.__shared = []
    w.__blobs = 0
    w.__tries = 0
    w.__inClick = false
    addEventListener(
      'click',
      () => {
        w.__inClick = true
        setTimeout(() => {
          w.__inClick = false
        }, 0)
      },
      true,
    )
    const create = URL.createObjectURL.bind(URL)
    URL.createObjectURL = (b: Blob | MediaSource) => {
      w.__blobs++
      return create(b)
    }
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true })
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: async (d: { files: File[] }) => {
        w.__tries++
        if (m === 'always-refuse' || !w.__inClick)
          throw Object.assign(new Error('no activation'), { name: 'NotAllowedError' })
        w.__shared.push({
          n: d.files.length,
          name: d.files[0]?.name,
          type: d.files[0]?.type,
          text: await d.files[0]?.text(),
        })
      },
    })
  }, mode)
}

const sharedOf = (page: Page) => page.evaluate(() => (window as unknown as { __shared: unknown[] }).__shared)

test('phone: Share calls the share sheet in the tap itself, with one File of the right name and type', async ({
  page,
}, info) => {
  test.skip(info.project.name === 'desktop', 'phones use the share sheet')
  await stubShare(page)
  await send(page)
  const share = page.getByRole('link', { name: 'Share quarterly-notes.html' })
  // The file is prepared before the tap.
  await expect(share).toHaveAttribute('data-prepared', 'true')
  await share.click()
  await expect
    .poll(() => sharedOf(page))
    .toEqual([{ n: 1, name: 'quarterly-notes.html', type: 'text/html', text: HTML }])
  expect(await page.evaluate(() => (window as unknown as { __blobs: number }).__blobs)).toBe(0)
  await expect(page.getByTestId('delivery-note')).toHaveCount(0)
})

test('phone: if the browser refuses the share sheet the owner is told how to do it by hand; nothing downloads', async ({
  page,
}, info) => {
  test.skip(info.project.name === 'desktop', 'phones use the share sheet')
  await stubShare(page, 'always-refuse')
  await send(page)
  const share = page.getByRole('link', { name: 'Share quarterly-notes.html' })
  await expect(share).toHaveAttribute('data-prepared', 'true')
  let downloaded = false
  page.on('download', () => {
    downloaded = true
  })
  const url = page.url()
  await share.click()
  const note = page.getByRole('alert')
  await expect(note).toContainText("Safari's share button")
  await expect(note.getByRole('link', { name: /Open quarterly-notes.html/ })).toBeVisible()
  await page.waitForTimeout(300)
  expect(downloaded).toBe(false)
  expect(page.url()).toBe(url)
  expect(await page.evaluate(() => (window as unknown as { __blobs: number }).__blobs)).toBe(0)
})

test('phone: a file the relay no longer has says so once and is not fetched again', async ({ page }, info) => {
  test.skip(info.project.name === 'desktop', 'phones use the share sheet')
  await stubShare(page)
  const gets = await send(page, undefined, { get: 410 })
  const share = page.getByRole('link', { name: 'Share quarterly-notes.html' })
  await expect(share).toBeVisible()
  await expect.poll(() => gets.length).toBe(1) // the prepare before the tap
  await expect(page.getByRole('alert')).toContainText('This file has expired; ask your agent to send it again')
  await page.waitForTimeout(500)
  expect(gets.length).toBe(1)
  expect(await sharedOf(page)).toEqual([])
})

test('a file the relay dropped shows its own status and no link that lands on a 410', async ({ page }) => {
  await send(page, undefined, { head: 410 })
  await expect(page.getByTestId('file-chip-unavailable')).toBeVisible()
  await expect(page.getByRole('link', { name: /quarterly-notes.html/ })).toHaveCount(0)
})

test('iPhone shell: the tap posts a native share message and touches no blob or download', async ({ page }, info) => {
  test.skip(info.project.name === 'desktop', 'phone width')
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>
    w.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios', Plugins: {} }
    w.__posted = []
    w.__blobs = 0
    w.webkit = {
      messageHandlers: { talosShareMedia: { postMessage: (m: unknown) => (w.__posted as unknown[]).push(m) } },
    }
    const create = URL.createObjectURL.bind(URL)
    URL.createObjectURL = (b: Blob | MediaSource) => {
      ;(w.__blobs as number)++
      return create(b)
    }
  })
  await send(page)
  let downloaded = false
  page.on('download', () => {
    downloaded = true
  })
  const url = page.url()
  const share = page.getByRole('link', { name: 'Share quarterly-notes.html' })
  await share.click()
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __posted: unknown[] }).__posted))
    .toEqual([
      { path: expect.stringMatching(/^\/media\/md_[0-9A-Z]+$/), name: 'quarterly-notes.html', mime: 'text/html' },
    ])
  await page.waitForTimeout(300)
  expect(downloaded).toBe(false)
  expect(page.url()).toBe(url)
  expect(await page.evaluate(() => (window as unknown as { __blobs: number }).__blobs)).toBe(0)
})

test('iPhone shell: the tap shows Preparing, a second tap posts nothing, the shell answering clears it', async ({
  page,
}, info) => {
  test.skip(info.project.name === 'desktop', 'phone width')
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>
    w.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios', Plugins: {} }
    w.__posted = []
    w.webkit = {
      messageHandlers: { talosShareMedia: { postMessage: (m: unknown) => (w.__posted as unknown[]).push(m) } },
    }
  })
  await send(page)
  const posted = () => page.evaluate(() => (window as unknown as { __posted: unknown[] }).__posted.length)
  const share = page.getByTestId('attachment-share')
  await share.click()
  await expect(share).toHaveAttribute('aria-busy', 'true')
  await expect(share).toContainText('Preparing…')
  await share.click()
  await share.click()
  await page.waitForTimeout(200)
  expect(await posted()).toBe(1)
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('talos:share-media-done')))
  await expect(share).toHaveAttribute('aria-busy', 'false')
  await expect(share).toContainText('Share')
  await share.click()
  await expect.poll(posted).toBe(2)
})

test('a PDF opens in the Talos viewer and keeps a separate download or share action', async ({ page }, info) => {
  const native = info.project.name === 'pixel'
  if (native) {
    await page.addInitScript(() => {
      const w = window as unknown as Record<string, unknown>
      w.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios', Plugins: {} }
      w.webkit = { messageHandlers: { talosShareMedia: { postMessage: () => {} } } }
    })
  }
  // A single black square gives the test a pixel to check after PDF.js paints the page.
  const stream = '0 0 100 100 re f\n'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
  ]
  let body = '%PDF-1.4\n'
  const offsets = objects.map((object, i) => {
    const offset = body.length
    body += `${i + 1} 0 obj\n${object}\nendobj\n`
    return `${String(offset).padStart(10, '0')} 00000 n \n`
  })
  body += `xref\n0 5\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Root 1 0 R /Size 5 >>\nstartxref\n${body.length}\n%%EOF\n`
  await send(page, { name: 'plan.pdf', mimeType: 'application/pdf', body })
  await expect(page.getByTestId('attachment-share')).toHaveCount(1)
  const open = page.getByRole('link', { name: 'Open in new tab' })
  await expect(open).toHaveAttribute('href', /^\/pdf\/md_[0-9A-Z]+$/)
  await expect(open).toHaveAttribute('target', native ? '_self' : '_blank')
  expect(await open.getAttribute('download')).toBeNull()
  const previewButton = page.getByRole('button', { name: 'Expand plan.pdf' })
  const preview = previewButton.locator('canvas')
  await expect(preview).toBeVisible()
  await expect
    .poll(() =>
      preview.evaluate((node) => (node as HTMLCanvasElement).getContext('2d')?.getImageData(10, 10, 1, 1).data[3]),
    )
    .toBe(255)
  await previewButton.click()
  const expanded = page.getByRole('dialog', { name: 'plan.pdf' })
  await expect(expanded.getByRole('img', { name: 'plan.pdf, page 1' })).toBeVisible()
  const openExpanded = expanded.getByRole('link', { name: 'Open in new tab' })
  const destination = native ? Promise.resolve(page) : page.waitForEvent('popup')
  const [viewer] = await Promise.all([destination, openExpanded.click()])
  await expect(viewer).toHaveURL(/\/pdf\/md_[0-9A-Z]+$/)
  await expect(viewer.getByRole('img', { name: 'PDF, page 1' })).toBeVisible()
  await expect(viewer.getByRole('link', { name: 'Download' })).toHaveAttribute('download', '')
})
