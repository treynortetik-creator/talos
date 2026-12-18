import { expect, test } from 'bun:test'
import { configCards } from './helpers.ts'

const create = (id: string, kind = 'config') => ({
  direction: 'from_bridge',
  frame: { type: 'card.create', card: { id, kind } },
})

test('a resent card.create counts once: the old wire-frame count saw 3 for 2 cards, configCards sees 2', () => {
  const relay = { frames: [create('X'), create('X'), create('Y')] }
  const wireCount = relay.frames.filter((f) => f.frame.type === 'card.create' && f.frame.card.kind === 'config').length
  expect(wireCount).toBe(3)
  expect(configCards({ relay }).map((c) => c.id)).toEqual(['X', 'Y'])
})

test('configCards ignores other kinds and frames from the app', () => {
  const relay = {
    frames: [
      create('A', 'plain'),
      { direction: 'to_bridge', frame: { type: 'card.create', card: { id: 'B', kind: 'config' } } },
      create('C'),
    ],
  }
  expect(configCards({ relay }).map((c) => c.id)).toEqual(['C'])
})
