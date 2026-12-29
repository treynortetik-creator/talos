// @vitest-environment jsdom
// The Run button under a shell code block in an agent message. A tap sends the owner's own signed message (the script in one
// fence, `intent: 'run'`). These tests hold: which blocks get a button, what is sent, one message per tap, the one-tap rule on
// the bytes (any plain ASCII script, whatever its length) and the second confirm for everything else. One block, one Run
// is the Mac's rule (run-intent.test.ts): here a tap names its block (message id and place), the screen shows what its own tap
// did, no Run while that tap is still sending or waiting, and Run again once it has left or failed; a reload shows Run too. In a thread with its own
// session the command runs in a shell on the Mac, and only the owner's own tap opens it.

import { createHash } from 'node:crypto'
import { type MessageT, parseRun, RUN_PANE_FEATURE } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetPanesForTests } from '../../src/features/panes/panesStore.ts'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { RUN_AGAIN_SETTLE_MS } from '../../src/features/threads/RunButton.tsx'
import { useRunResults } from '../../src/features/threads/runResults.ts'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

// A test can ask the renderer to draw something other than the source says.
const draw = vi.hoisted(() => ({ swap: null as null | [string, string] }))
vi.mock('../../src/lib/markdown.ts', async (orig) => {
  const real = await orig<typeof import('../../src/lib/markdown.ts')>()
  return {
    ...real,
    renderMarkdown: (src: string) => {
      const html = real.renderMarkdown(src)
      return draw.swap ? html.replace(draw.swap[0], draw.swap[1]) : html
    },
  }
})

// Pane mode needs the Mac app's shell: a fake one that records the order of what the tap does.
const pane = vi.hoisted(() => ({ on: false, order: [] as string[], witness: [] as unknown[], accept: true }))
vi.mock('../../src/lib/native/shell.ts', async (orig) => {
  const real = await orig<typeof import('../../src/lib/native/shell.ts')>()
  return {
    ...real,
    shellFeatures: () => (pane.on ? ['shell-pane'] : []),
    getShell: () =>
      pane.on
        ? {
            kind: 'desktop',
            platform: {},
            bridge: {
              send: (m: unknown) => {
                pane.order.push('witness')
                pane.witness.push(m)
                return pane.accept
              },
            },
          }
        : null,
  }
})
vi.mock('../../src/features/panes/panesStore.ts', async (orig) => {
  const real = await orig<typeof import('../../src/features/panes/panesStore.ts')>()
  return {
    ...real,
    openPane: (t: string, p: 'library' | 'terminal') => {
      pane.order.push(`open:${t}:${p}`)
      real.openPane(t, p)
    },
  }
})

afterEach(() => {
  cleanup()
  draw.swap = null
  pane.on = false
  pane.accept = true
  pane.order.length = 0
  pane.witness.length = 0
  resetPanesForTests()
  useRunResults.getState().reset()
})

const fence = (script: string, lang = 'sh') => `\`\`\`${lang}\n${script}\n\`\`\``
const msg = (text: string, over: Partial<MessageT> = {}): MessageT =>
  ({
    id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2V3',
    thread_id: 'general',
    author: 'agent',
    kind: 'text',
    text,
    format: 'markdown',
    attachments: [],
    via: 'app',
    created_at: '2026-10-28T15:00:00.000Z',
    ...over,
  }) as MessageT

type Fake = ReturnType<typeof setup>
function mount(m: MessageT, client: Fake = setup({ macOffline: true }), meta = createMetaStore()) {
  const view = (
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client as unknown as TalosClient}>
        <MetaProvider store={meta}>
          <MessageView message={m} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />
        </MetaProvider>
      </ClientProvider>
    </StorageProvider>
  )
  const r = render(view)
  return { client, meta, ...r, remount: () => r.rerender(<div key="again">{view}</div>) }
}
/** A Mac that is online and lists run-pane/1 (pane mode also needs `pane.on`, the Mac app's shell). */
function paneClient(macOffline = false): Fake {
  const client = setup({ macOffline })
  client.store.setState((s) => ({
    ...s,
    presence: { ...s.presence, features: [...(s.presence.features ?? []), RUN_PANE_FEATURE] },
  }))
  return client
}
/**
 * The id of the message this Run sent: the newest owner message, waited for (with the Mac offline the Run is the only owner
 * message these tests make). Never "the last message" of any author: under load an agent row can land after it.
 */
async function sentRunId(client: Fake): Promise<string> {
  let id: string | undefined
  await waitFor(() => {
    const mine = (client.store.getState().messages.general ?? []).filter((m) => m.author === 'owner')
    id = mine.at(-1)?.id
    expect(id).toBeDefined()
  })
  return id as string
}
const runButton = () =>
  screen.queryByRole('button', { name: /^Run( again| in Terminal)?$/ }) as HTMLButtonElement | null
const sends = (client: Fake) => vi.spyOn(client, 'sendMessage')
const expected = (script: string, lang = 'sh') => `Run exactly this:\n\n\`\`\`${lang}\n${script}\n\`\`\``

describe('where the Run button shows', () => {
  it('shows only on the agent: not on the owner, a plain-text message, an indented block or inline code', () => {
    mount(msg(fence('echo hi'), { author: 'owner' }))
    expect(runButton()).toBeNull()
    cleanup()
    mount(msg(fence('echo hi'), { format: 'plain' }))
    expect(runButton()).toBeNull()
    cleanup()
    mount(msg('    echo hi\n\nand `echo hi` inline'))
    expect(runButton()).toBeNull()
  })

  it('does not show on a share, an event row, a hook row or a system row', () => {
    for (const over of [
      { via: 'share', share_label: 'iPhone', share_content: {} },
      { kind: 'event', author: 'hook', via: 'hook' },
      { author: 'hook', via: 'hook' },
      { author: 'system' },
    ] as Array<Partial<MessageT>>) {
      mount(msg(fence('echo hi'), over))
      expect(runButton(), JSON.stringify(over)).toBeNull()
      cleanup()
    }
  })

  it('does not show on a Mac that does not list run/1: it would take the words for plain text', () => {
    const client = setup({ macOffline: false })
    client.store.setState((s) => ({ ...s, presence: { ...s.presence, features: ['search/1'] } }))
    mount(msg(fence('echo hi')), client)
    expect(runButton()).toBeNull()
    expect(screen.queryByTestId('run-control')).toBeNull()
  })
})

describe('what is shown and what is sent', () => {
  it('sends the message the block shows, byte for byte, with the signed intent, to this thread', async () => {
    const script = 'set -e\necho "a  b"\n\techo `date`\n'
    const { client, container } = mount(msg(`Here you go.\n\n${fence(script.slice(0, -1))}\n\nThat is all.`))
    const spy = sends(client)
    expect(container.querySelector('pre code')?.textContent).toBe(script)
    fireEvent.click(runButton() as HTMLElement)
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
    expect(spy.mock.calls[0]?.[0]).toEqual({
      threadId: 'general',
      text: expected(script.slice(0, -1)),
      intent: 'run',
      runBlock: { message_id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2V3', index: 0 },
    })
  })

  it('a block that closes early sends only what it shows, never the text after it', async () => {
    const { client } = mount(msg('```sh\necho one\n```\nrm -rf ~\n```\nmore\n'))
    const spy = sends(client)
    expect(screen.getAllByTestId('run-button')).toHaveLength(1) // the second ``` never closes: no button
    fireEvent.click(runButton() as HTMLElement)
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
    expect(spy.mock.calls[0]?.[0].text).toBe(expected('echo one'))
  })

  it('a block drawn differently from its source gets no button', () => {
    draw.swap = ['echo hi', 'echo bye']
    mount(msg(fence('echo hi')))
    expect(runButton()).toBeNull()
    expect(screen.getByTestId('run-blocked').textContent).toMatch(/doesn't match/)
  })

  it('when the drawn blocks and the parsed blocks differ in number, nothing gets a button', () => {
    draw.swap = ['</pre>', '</pre><pre><code>extra</code></pre>']
    mount(msg(fence('echo hi')))
    expect(runButton()).toBeNull()
  })
})

describe('hidden characters', () => {
  it.each([
    ['a right-to-left override', '‮'],
    ['a zero-width space', '​'],
    ['a braille blank', '\u2800'],
  ])('%s is shown as a token and the block gets no Run', (_n, ch) => {
    const { container } = mount(msg(fence(`echo a${ch}b`)))
    expect(container.textContent).not.toContain(ch)
    expect(container.querySelector('pre code')?.textContent).toContain('⟦U+')
    expect(runButton()).toBeNull()
    expect(screen.getByTestId('run-blocked').textContent).toMatch(/Hidden characters/)
  })
})

describe('blocks that never close', () => {
  it('an unterminated fence has no button and says so', () => {
    mount(msg('```sh\nrm -rf ~\nand then some more words'))
    expect(runButton()).toBeNull()
    expect(screen.getByTestId('run-blocked').textContent).toMatch(/never closes/)
  })
})

describe('the rule on the bytes: one tap or two', () => {
  it('the confirm sends once, even tapped twice', async () => {
    const { client } = mount(msg(fence('echo caf\u00e9')))
    const spy = sends(client)
    fireEvent.click(runButton() as HTMLElement)
    const yes = screen.getByTestId('run-confirm')
    act(() => {
      fireEvent.click(yes)
      fireEvent.click(yes)
    })
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
  })
})

describe('one message per tap, and the sent state', () => {
  it('ignores a double click after sending, then allows Run again', async () => {
    const { client } = mount(msg(fence('echo hi')))
    const spy = sends(client)
    fireEvent.click(screen.getByRole('button', { name: 'Run' }))
    await waitFor(() => expect(screen.getByTestId('run-status').textContent).toBe('Sent · the agent runs it'))
    const again = screen.getByRole<HTMLButtonElement>('button', { name: 'Run again' })
    expect(again.disabled).toBe(true)
    fireEvent.click(again)
    await waitFor(() => expect(again.disabled).toBe(false), { timeout: RUN_AGAIN_SETTLE_MS + 1000 })
    expect(spy).toHaveBeenCalledTimes(1)
    fireEvent.click(again)
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2))
  })

  it('a thread with its own session offers a shell on the Mac: no agent message, and a click a script makes opens nothing', () => {
    const client = setup({ macOffline: false })
    const spy = sends(client)
    client.store.setState((s) => {
      const config = s.config as NonNullable<typeof s.config>
      const base = config.threads[0] as (typeof config.threads)[number]
      return {
        ...s,
        config: {
          ...config,
          dedicated: { enabled: true },
          threads: [...config.threads, { ...base, id: 'trip', name: 'Trip', kind: 'fixed', session: 'dedicated' }],
        } as never,
      }
    })
    mount(msg(fence('echo hi'), { thread_id: 'trip' }), client)
    const b = screen.getByRole('button', { name: 'Run on your Mac' })
    fireEvent.click(b) // jsdom's click is not a person's (isTrusted is false)
    expect(screen.queryByTestId('run-status')).toBeNull()
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('where a pane Run runs, and its witness', () => {
  const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex')
  const spyOrdered = (client: Fake) => {
    const real = client.sendMessage.bind(client)
    return vi.spyOn(client, 'sendMessage').mockImplementation(async (a) => {
      pane.order.push('send')
      return real(a)
    })
  }

  it('a pane tap: the pane opens, then the Run goes with runWhere pane, then the witness names that message and the script hash', async () => {
    pane.on = true
    const client = paneClient()
    const spy = spyOrdered(client)
    mount(msg(fence('echo hi\necho there')), client)
    fireEvent.click(runButton() as HTMLElement)
    await waitFor(() => expect(pane.witness).toHaveLength(1))
    expect(pane.order).toEqual(['open:general:terminal', 'send', 'witness'])
    const call = spy.mock.calls[0]?.[0]
    expect(call?.runWhere).toBe('pane')
    expect(call?.intent).toBe('run')
    const script = (parseRun(call?.text as string) as { script: string }).script
    expect(script).toBe('echo hi\necho there\n')
    expect(pane.witness[0]).toEqual({
      type: 'run_witness',
      thread_id: 'general',
      client_msg_id: await sentRunId(client),
      script_sha256: sha(script),
    })
    // only a hash crosses: no script text in what the shell was sent
    expect(JSON.stringify(pane.witness)).not.toContain('echo')
    await waitFor(() => expect(screen.getByTestId('run-status').textContent).toBe('Sent · waiting for Terminal'))
    expect(JSON.parse(localStorage.getItem('talos.panes') ?? '{}').general?.open).toContain('terminal')
  })

  it('a non-ASCII script still asks twice; only the confirm sends, with its witness', async () => {
    pane.on = true
    const client = paneClient()
    const spy = spyOrdered(client)
    mount(msg(fence('echo café')), client)
    fireEvent.click(runButton() as HTMLElement)
    expect(spy).not.toHaveBeenCalled()
    expect(pane.witness).toEqual([])
    expect(pane.order).toEqual([]) // asking is not a Run: the pane does not open yet
    fireEvent.click(screen.getByTestId('run-confirm'))
    await waitFor(() => expect(pane.witness).toHaveLength(1))
    expect(spy).toHaveBeenCalledTimes(1)
    expect(pane.order).toEqual(['open:general:terminal', 'send', 'witness'])
    expect((pane.witness[0] as { script_sha256: string }).script_sha256).toBe(sha('echo café\n'))
  })

  const NOT_CONNECTED = "Your Mac isn't connected; Run in Terminal needs it."

  it('a pane Run the client reports as queued or held gets no witness and says it needs the Mac', async () => {
    for (const state of ['queued', 'held_unpinned'] as const) {
      pane.on = true
      const client = paneClient()
      vi.spyOn(client, 'sendMessage').mockResolvedValue({ clientMsgId: 'm_x', state } as never)
      mount(msg(fence('echo hi')), client)
      fireEvent.click(runButton() as HTMLElement)
      await waitFor(() => expect(screen.getByTestId('run-status').textContent).toBe(NOT_CONNECTED))
      expect(pane.witness, state).toEqual([])
      cleanup()
    }
  })

  it('a pane tap asks the client to refuse rather than queue (requireLive); agent mode does not', async () => {
    pane.on = true
    const client = paneClient()
    const spy = sends(client)
    mount(msg(fence('echo hi')), client)
    fireEvent.click(runButton() as HTMLElement)
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
    expect(spy.mock.calls[0]?.[0].requireLive).toBe(true)
    cleanup()
    pane.on = false
    const c2 = paneClient()
    const spy2 = sends(c2)
    mount(msg(fence('echo hi')), c2)
    fireEvent.click(runButton() as HTMLElement)
    await waitFor(() => expect(spy2).toHaveBeenCalledTimes(1))
    expect(spy2.mock.calls[0]?.[0]).not.toHaveProperty('requireLive')
  })
})
