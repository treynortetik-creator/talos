// A one-time ask with no suggestion from Claude Code must not describe a whole-tool grant the card cannot offer.
// gate-reads: apps/bridge/src/*
import { expect, it } from 'bun:test'
import { createToolAsks, type ToolAsk } from '../src/sdk-thread/can-use-tool.ts'
import { cardNote } from '../src/sdk-thread/owner-card.ts'

it('a Bash ask with no CLI suggestion does not tell the owner every shell command would be allowed', async () => {
  let seen: ToolAsk | undefined
  const asks = createToolAsks(
    {
      ask: (a) => {
        seen = a
      },
      withdrawn: () => {},
    },
    'main',
    () => true,
    {
      cwd: () => '/home/alex/proj',
      userHome: '/home/alex',
    },
  )
  const ac = new AbortController()
  void asks.canUseTool('Bash', { command: 'rm -rf build' }, { signal: ac.signal, toolUseID: 'tu1' } as never)
  expect(seen).toBeDefined()
  const { note, session } = cardNote(seen as ToolAsk)
  expect(session).toBe(false)
  expect(note).not.toContain('Every shell command would be allowed')
  expect(note).not.toContain('Allowing it for the session would')
  ac.abort()
})
