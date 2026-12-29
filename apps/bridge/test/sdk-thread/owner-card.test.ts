import { expect, test } from 'bun:test'
import { Socket } from 'node:net'
import type { ToolAsk, ToolAsks } from '../../src/sdk-thread/can-use-tool.ts'
import { cardNote, createOwnerCardSink } from '../../src/sdk-thread/owner-card.ts'

const ask: ToolAsk = {
  thread: 'trip',
  toolUseID: 'call',
  nonce: 'fresh',
  toolName: 'Bash',
  toolInput: { command: 'git status' },
  warnings: [],
  updates: [
    {
      type: 'addRules',
      rules: [{ toolName: 'Bash', ruleContent: 'git status' }],
      behavior: 'allow',
      destination: 'session',
    },
  ],
}

test('a session grant is unavailable when the owner cannot see all warnings or the SDK defaults to no', () => {
  expect(cardNote(ask).session).toBe(true)
  expect(cardNote({ ...ask, warnings: ['x'.repeat(5000)] }).session).toBe(false)
  expect(cardNote({ ...ask, defaultToNo: true }).session).toBe(false)
})

test('a malformed reply closes the ask as denied even if an allow arrives later', () => {
  const socket = new Socket()
  const decisions: string[] = []
  const answer: ToolAsks['answer'] = (_id, _nonce, decision) => {
    decisions.push(decision)
    return true
  }
  const sink = createOwnerCardSink({
    sockPath: 'unused',
    nonce: () => 'proof',
    connect: () => socket,
    asks: () => ({ answer }),
  })
  sink.ask(ask)
  socket.emit('data', 'garbled\n')
  socket.emit('data', `${JSON.stringify({ t: 'perm_result', id: 'sdk-fresh', decision: 'allow' })}\n`)
  expect(decisions).toEqual(['decline'])
})
