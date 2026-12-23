// @vitest-environment jsdom
// The REAL view library (ext-apps App + PostMessageTransport, a test-only devDependency, nothing from it ships) talking
// to our host. If the host's handshake or any reply were off by a key, this App would reject it.
import { App, PostMessageTransport } from '@modelcontextprotocol/ext-apps'
import { describe, expect, it, vi } from 'vitest'
import { makeHost } from './helpers.ts'

describe('the real SDK App against the host', () => {
  async function connect(over: Parameters<typeof makeHost>[0] = {}) {
    const t = makeHost(over)
    // The view's "parent": messages the App sends reach the host with the frame's window as source; what the host
    // posts comes back to the App as a message event whose source is `window` (the transport's expected source).
    const parent = { postMessage: (msg: unknown) => t.host.handleMessage(t.win, msg) } as unknown as Window
    t.win.postMessage.mockImplementation((msg: unknown) => {
      t.posted.push(msg as Record<string, unknown>)
      queueMicrotask(() => window.dispatchEvent(new MessageEvent('message', { data: msg, source: window })))
    })
    const app = new App(
      { name: 'probe', version: '1' },
      { availableDisplayModes: ['inline', 'fullscreen'] },
      { autoResize: false },
    )
    const input = vi.fn()
    const result = vi.fn()
    const ctx = vi.fn()
    app.ontoolinput = input
    app.ontoolresult = result
    app.onhostcontextchanged = ctx
    await app.connect(new PostMessageTransport(parent, window))
    return { t, app, input, result, ctx }
  }

  it('handshakes, then delivers tool-input and tool-result once', async () => {
    const { t, app, input, result } = await connect()
    expect(app.getHostContext()?.theme).toBe('light')
    expect(app.getHostCapabilities()?.serverTools).toBeDefined()
    await vi.waitFor(() => expect(result).toHaveBeenCalledTimes(1))
    expect(input).toHaveBeenCalledWith({ arguments: t.view.tool_input })
    expect(result.mock.calls[0]?.[0]).toMatchObject({ content: t.view.tool_result?.content })
    expect(input).toHaveBeenCalledTimes(1)
    await app.close()
  })

  it('callServerTool: a signed-shape app.request out, the Mac answer back as the SDK result', async () => {
    const { t, app } = await connect()
    const call = app.callServerTool({ name: 'read_note', arguments: { id: 'n1' } })
    await vi.waitFor(() => expect(t.sent).toHaveLength(1))
    expect(t.sent[0]).toMatchObject({ method: 'tools/call', tool_name: 'read_note', arguments: { id: 'n1' } })
    t.host.handleResponse({
      view_id: t.view.view_id,
      request_id: String(t.sent[0]?.request_id),
      state: 'done',
      result: { content: [{ type: 'text', text: 'Buy milk' }] },
    })
    expect(await call).toMatchObject({ content: [{ type: 'text', text: 'Buy milk' }] })
    await app.close()
  })

  it('openLink waits for the owner; display mode and host-context-changed reach the App', async () => {
    const { t, app, ctx } = await connect()
    const link = app.openLink({ url: 'https://docs.example.com/x' })
    await vi.waitFor(() => expect(t.confirms).toHaveLength(1))
    t.confirms[0]?.(true)
    await expect(link).resolves.toBeTruthy()
    expect(t.state.links).toEqual(['https://docs.example.com/x'])

    const mode = await app.requestDisplayMode({ mode: 'fullscreen' })
    expect(mode.mode).toBe('fullscreen')
    await vi.waitFor(() => expect(ctx).toHaveBeenCalled())
    expect(ctx.mock.calls.at(-1)?.[0]).toMatchObject({
      displayMode: 'fullscreen',
      containerDimensions: { width: 800, height: 500 },
    })
    await app.close()
  })
})
