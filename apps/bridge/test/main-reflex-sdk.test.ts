import { expect, test } from 'bun:test'
import { CHANNEL_TOOLS } from '../src/supervisor/worker-allow.ts'

test('reading a note requires the owner’s permission mode', () => {
  expect(CHANNEL_TOOLS).not.toContain('mcp__talos-app__memory_note_read')
})
