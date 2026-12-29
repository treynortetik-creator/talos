// The screen tools against a fake screen socket: the real client (src/screen.ts) over a real Unix socket, answered the way
// TalosDesktopCore's ScreenSocket answers. Every failure must come back at once as one sentence, never a wait or an empty
// success. The Mac app is not needed: the socket lives in a temp home under /tmp (socket paths are short on macOS).
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import type { BridgeContext } from '../src/context.ts'
import { refusalText, screenRequest, screenSockPath } from '../src/screen.ts'
import { callTool } from '../src/tools/index.ts'
import { screenTransport } from '../src/tools/screen.ts'

const homes: string[] = []
const servers: Server[] = []
/** Every connection a fake server took: close() waits for them all, and one the client gave up on may never end by itself. */
const conns: Socket[] = []
afterEach(async () => {
  for (const c of conns.splice(0)) c.destroy()
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()))
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
  screenTransport.request = original
})
const original = screenTransport.request

function home(): string {
  const h = mkdtempSync('/tmp/tsb-')
  homes.push(h)
  mkdirSync(join(h, 'run'), { mode: 0o700 })
  return h
}

/** A fake screen socket: `answer` gets each request object and returns the line to send (or null to say nothing). */
async function fakeSocket(
  h: string,
  answer: (req: Record<string, unknown>) => string | null,
): Promise<Record<string, unknown>[]> {
  const seen: Record<string, unknown>[] = []
  const server = createServer((sock) => {
    conns.push(sock)
    let buf = ''
    sock.on('data', (b) => {
      buf += b.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      const req = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>
      buf = buf.slice(nl + 1)
      seen.push(req)
      const out = answer(req)
      if (out !== null) sock.write(`${out}\n`)
    })
    sock.on('error', () => {})
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(screenSockPath(h), () => r()))
  return seen
}

const mac = { platform: 'darwin' }

/** A context with only what the screen tools read; calls go through the real callTool and the real client, forced to darwin. */
function ctxFor(h: string): BridgeContext {
  screenTransport.request = (_ctx, req) => screenRequest(h, req, mac)
  return {
    env: { scheduler: 'auto', apps: false },
    mode: 'live',
    superseded: false,
    paths: { home: h },
  } as unknown as BridgeContext
}

const textOf = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('')

describe('the screen client', () => {
  test('a path that is not a socket, or a socket of another user, is refused before connecting', async () => {
    const h = home()
    writeFileSync(screenSockPath(h), 'x')
    expect(await screenRequest(h, { op: 'apps' }, mac)).toEqual({ ok: false, code: 'not_running', text: '' })
    const h2 = home()
    const seen = await fakeSocket(h2, () => JSON.stringify({ v: 1, ok: true, apps: [] }))
    const other = (process.getuid?.() ?? 0) + 1
    const a = await screenRequest(h2, { op: 'apps' }, { ...mac, uid: other })
    expect(a).toEqual({ ok: false, code: 'not_ours', text: '' })
    expect(seen).toEqual([])
    expect(refusalText(a as never)).toBe(
      "The screen socket on this Mac isn't Talos's own (another user owns it), so nothing was sent.",
    )
  })

  test('an agent click the Mac dropped on an approval button reaches the agent as the Mac sentence, never as sent', async () => {
    const h = home()
    const text =
      "That click or key was on a button that answers an approval card or a permission prompt. Only the owner's own click or key does that, so Talos dropped it and nothing was answered. Ask the owner to answer it."
    await fakeSocket(h, () => JSON.stringify({ v: 1, ok: false, error: { code: 'protected_prompt', text } }))
    for (const req of [
      { op: 'click', x: 1, y: 2 },
      { op: 'key', keys: 'return' },
      { op: 'type', text: '\n' },
    ]) {
      const a = await screenRequest(h, req, mac)
      expect(a.ok).toBe(false)
      expect(refusalText(a as never)).toBe(text)
    }
  })
})

describe('the tools, through callTool', () => {
  test('screen_shot answers an image and the mapping to screen points', async () => {
    const h = home()
    const seen = await fakeSocket(h, () =>
      JSON.stringify({
        v: 1,
        ok: true,
        png_base64: 'iVBORw0KGgo=',
        width: 1568,
        height: 980,
        area: { x: 0, y: 0, width: 3136, height: 1960 },
        shown_apps: ['com.example.notes'],
        hidden_windows: 3,
      }),
    )
    const r = await callTool(ctxFor(h), 'screen_shot', {})
    expect(r.isError).toBeUndefined()
    expect(r.content[0]).toEqual({ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' })
    expect(r.content[1]?.type).toBe('text')
    expect(textOf(r)).toBe(
      'Screenshot 1568×980 pixels of the screen area x 0, y 0, width 3136, height 1960 (points). To click a pixel (px, py): screen_click x = 0 + px × 2, y = 0 + py × 2. Shows: com.example.notes. 3 windows are blank: the app isn\'t usable here (a list-only app, a password prompt, or, with "Let my agent use any app" off, not on this Mac\'s allowed list yet).',
    )
    expect(seen).toEqual([{ v: 1, op: 'shot', area: { kind: 'full' } }])
    await callTool(ctxFor(h), 'screen_shot', { region: { x: 1, y: 2, width: 3, height: 4 } })
    await callTool(ctxFor(h), 'screen_shot', { display_id: 2 })
    expect(seen.slice(1)).toEqual([
      { v: 1, op: 'shot', area: { kind: 'region', x: 1, y: 2, width: 3, height: 4 } },
      { v: 1, op: 'shot', area: { kind: 'display', id: 2 } },
    ])
  })

  test('a headless job cannot use them', async () => {
    const h = home()
    const seen = await fakeSocket(h, () => JSON.stringify({ v: 1, ok: true }))
    const ctx = { ...ctxFor(h), mode: 'headless' } as unknown as BridgeContext
    const r = await callTool(ctx, 'screen_type', { text: 'x' })
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain('needs a live session')
    expect(seen).toEqual([])
  })
})
