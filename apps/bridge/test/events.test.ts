// gate-reads: apps/bridge/src/*
import { expect, test } from 'bun:test'
import { emitEvent } from '../src/events.ts'

test('rejecting a malformed folder event keeps its private path out of diagnostics', () => {
  const recorded: unknown[] = []
  const record = (message: string, fields?: Record<string, unknown>) => {
    recorded.push([message, fields])
  }
  const path = '/home/example/private'
  expect(
    emitEvent({ info: record, warn: record }, 'thread.folder_chosen', { thread_id: 'trip', cleared: true, path }),
  ).toBe(false)
  expect(JSON.stringify(recorded)).not.toContain(path)
})
