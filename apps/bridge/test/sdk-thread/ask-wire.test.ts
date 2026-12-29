import { expect, test } from 'bun:test'
import { Socket } from 'node:net'
import { NO_ANSWER_YET } from '../../src/permission/question-words.ts'
import { createToolAsks, type ToolAsks } from '../../src/sdk-thread/can-use-tool.ts'
import { createOwnerCardSink } from '../../src/sdk-thread/owner-card.ts'

function setup() {
  const socket = new Socket()
  const sink = createOwnerCardSink({
    sockPath: 'unused',
    nonce: () => 'proof',
    connect: () => socket,
    asks: (): ToolAsks => asks,
  })
  const asks = createToolAsks(sink, 'trip', () => true, { cwd: () => '/work', userHome: '/home/alex' })
  return { socket, asks }
}

test('answers stay with the exact question and a partial multi-select is left unanswered', async () => {
  const { socket, asks } = setup()
  const options = [{ label: 'Red' }, { label: 'Blue' }]
  const questions = ['Colour?', 'Colour? '].map((question, i) => ({
    question,
    header: 'Colour',
    options,
    multiSelect: i === 1,
  }))
  const answer = asks.canUseTool('AskUserQuestion', { questions }, {
    signal: new AbortController().signal,
    toolUseID: 'call',
  } as never)
  const id = `sdk-${asks.get('call')!.nonce}`
  const answers = { 0: 'Red', 1: 'Include', 2: NO_ANSWER_YET, 3: NO_ANSWER_YET }
  let ack: unknown
  socket.end = ((data: string) => {
    ack = JSON.parse(data)
    return socket
  }) as typeof socket.end
  socket.emit('data', `${JSON.stringify({ t: 'perm_result', id, reason: 'owner', decision: 'answer', answers })}\n`)
  expect(await answer).toMatchObject({
    behavior: 'allow',
    updatedInput: { answers: { 'Colour?': 'Red', 'Colour? ': NO_ANSWER_YET } },
  })
  expect(ack).toMatchObject({ t: 'perm_ack', id, taken: true })
  socket.destroy()
})

test('a form with hidden text is cancelled without sending a card', async () => {
  const { asks, socket } = setup()
  const elicitation = {
    serverName: 'notes.example.com',
    message: 'Share ⋯ your notes?',
    mode: 'form' as const,
    requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
  }
  const result = asks.askOwner(
    { kind: 'elicitation', toolUseID: 'form', toolName: 'MCP', toolInput: {}, elicitation },
    new AbortController().signal,
  )
  expect(asks.pending()).toEqual([])
  expect(socket.listenerCount('data')).toBe(0)
  expect((await result)?.decision).toBe('cancel')
})
