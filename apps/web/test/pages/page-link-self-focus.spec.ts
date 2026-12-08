// The accepted residual of "links in an agent page open outside the frame" (docs/SECURITY.md, "Agent pages can open links"),
// in real Chromium and WebKit against the fake-mode app. The gate is best effort: the owner's gesture is live and the frame holds focus.
// So (1) a page that posts a link on its own, with no gesture and no focus, opens nothing; (2) the owner clicks Expand in the
// app and the page then focuses its own input and posts: that DOES open on Chromium (known, not a refusal; the agent has network
// access anyway), and not on WebKit, which keeps a frame from focusing itself; (3) a click inside the page on a link opens it too, and (4) an address on the app's own origin never opens.
import { expect, test } from '@playwright/test'
import { t } from '@talos-app/testkit'

const PAGE_ID = 'pg_01JBF3V7Q8K2M4N6P8R0S2T4AB'
const SENT = 'https://example.com/sent-by-page'
const LATE = 'https://example.com/after-self-focus'
const HTML = `<!doctype html><title>t</title><input id="i"><button id="b">post</button>
<script>
const post = (href) => parent.postMessage({ type: 'talos.open-link', href }, '*')
setTimeout(() => post('${SENT}'), 300) // on its own: no click, no focus
addEventListener('message', () => {})
document.getElementById('b').addEventListener('click', () => {
  document.getElementById('i').focus() // the page takes focus for itself
  post('${LATE}')
  post(location.origin + '/api/me') // its own origin: refused
  post('/api/me')
})
</script>`

test.use({ bypassCSP: true, serviceWorkers: 'block', viewport: { width: 1100, height: 900 } })

test('a page that posts on its own opens nothing; one that self-focuses after the owner’s click in the app does (accepted)', async ({
  page,
  context,
}) => {
  const popups: string[] = []
  context.on('page', (p) => popups.push(p.url()))
  await context.route('https://example.com/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: 'ok' }))
  await page.route('**/p/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: HTML }))
  await page.goto('/t/general')
  await page.waitForFunction(() => Boolean((window as unknown as { __talosPages?: unknown }).__talosPages))
  await page.evaluate(
    ([id]) => {
      const w = window as unknown as {
        __talosPages: (x: unknown) => void
        __talos: { store: { setState: (f: (s: { messages: Record<string, unknown[]> }) => unknown) => void } }
      }
      w.__talosPages([
        {
          id,
          title: 'Quarter plan',
          thread_id: 'general',
          created_at: '2026-10-28T14:00:00.000Z',
          updated_at: '2026-10-28T15:00:00.000Z',
          current: 'c'.repeat(64),
          versions: [{ hash: 'c'.repeat(64), bytes: 400, at: '2026-10-28T15:00:00.000Z' }],
          share: null,
        },
      ])
      w.__talos.store.setState((s) => ({
        ...s,
        messages: {
          ...s.messages,
          general: [
            ...(s.messages.general ?? []),
            {
              id: 'm_01JBF3V7Q8K2M4N6P8R0S2T4AC',
              thread_id: 'general',
              seq: 2,
              author: 'agent',
              kind: 'text',
              text: 'I published the quarter plan.',
              created_at: '2026-10-28T15:01:00.000Z',
              page: { page_id: id, title: 'Quarter plan', version: 'c'.repeat(64) },
            },
          ],
        },
      }))
    },
    [PAGE_ID],
  )
  await expect(page.getByTestId('page-card')).toBeVisible()
  // (1) the page's own timer post: no gesture, no focus
  await page.waitForTimeout(1000) // timing-ok: waiting for a post that must NOT open anything
  expect(popups).toEqual([])

  // (3) the owner clicks inside the page: the frame holds focus and the gesture is live
  const inline = page.frameLocator('[data-testid="page-card"] iframe')
  const opened = context.waitForEvent('page')
  await inline.locator('#b').click()
  expect((await opened).url()).toBe(LATE) // not the own-origin ones, which were refused
  await page.waitForTimeout(300) // timing-ok: let any refused post show up as a page
  expect(popups).toEqual([LATE])
})

test('the owner clicks Expand in the app, then the page focuses its own input and posts: it opens on Chromium (accepted residual), not on WebKit', async ({
  page,
  context,
  browserName,
}) => {
  await context.route('https://example.com/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: 'ok' }))
  const late = `<!doctype html><input id="i"><script>
addEventListener('load', () => setTimeout(() => {
  document.getElementById('i').focus()
  parent.postMessage({ type: 'talos.open-link', href: '${LATE}' }, '*')
}, 400))
</script>`
  await page.route('**/p/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: late }))
  await page.goto('/t/general')
  await page.waitForFunction(() => Boolean((window as unknown as { __talosPages?: unknown }).__talosPages))
  await page.evaluate(
    ([id]) => {
      const w = window as unknown as {
        __talosPages: (x: unknown) => void
        __talos: { store: { setState: (f: (s: { messages: Record<string, unknown[]> }) => unknown) => void } }
      }
      w.__talosPages([
        {
          id,
          title: 'Quarter plan',
          thread_id: 'general',
          created_at: '2026-10-28T14:00:00.000Z',
          updated_at: '2026-10-28T15:00:00.000Z',
          current: 'c'.repeat(64),
          versions: [{ hash: 'c'.repeat(64), bytes: 400, at: '2026-10-28T15:00:00.000Z' }],
          share: null,
        },
      ])
      w.__talos.store.setState((s) => ({
        ...s,
        messages: {
          ...s.messages,
          general: [
            ...(s.messages.general ?? []),
            {
              id: 'm_01JBF3V7Q8K2M4N6P8R0S2T4AC',
              thread_id: 'general',
              seq: 2,
              author: 'agent',
              kind: 'text',
              text: 'I published the quarter plan.',
              created_at: '2026-10-28T15:01:00.000Z',
              page: { page_id: id, title: 'Quarter plan', version: 'c'.repeat(64) },
            },
          ],
        },
      }))
    },
    [PAGE_ID],
  )
  await expect(page.getByTestId('page-card')).toBeVisible()
  if (browserName === 'webkit') {
    // WebKit does not let a framed page take focus by itself: focus stays on the overlay's Close button, so the frame-focus
    // half of the gate refuses and nothing opens (the residual is Chromium's only, as docs/SECURITY.md says)
    const popups: string[] = []
    context.on('page', (p) => popups.push(p.url()))
    await page.getByRole('button', { name: 'Expand Quarter plan to full screen' }).click()
    await expect(page.getByRole('button', { name: 'Close', exact: true })).toBeFocused()
    await page.waitForTimeout(t(1500)) // the page posts 400 ms after load: a window in which nothing may open
    await expect(page.getByRole('button', { name: 'Close', exact: true })).toBeFocused()
    expect(popups).toEqual([])
    return
  }
  const opened = context.waitForEvent('page')
  await page.getByRole('button', { name: 'Expand Quarter plan to full screen' }).click()
  expect((await opened).url()).toBe(LATE)
})
