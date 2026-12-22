import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { buildPushPayload, type PushConfig } from '../src/index.ts'

const cfg = (name: string): PushConfig => ({
  agent: { name },
  notifications: { show_thread_names: 'fixed_only' },
  threads: [],
})

describe('overnight push', () => {
  it('says "1 item" for one overnight item', () => {
    expect(buildPushPayload({ template: 'overnight', count: 1 }, cfg('Talos')).notification.body).toBe(
      'Overnight: 1 item',
    )
    expect(buildPushPayload({ template: 'overnight', count: 2 }, cfg('Talos')).notification.body).toBe(
      'Overnight: 2 items',
    )
  })

  it('is a body the Mac app lets through, for one item and for many', () => {
    const swift = readFileSync(
      new URL('../../../apps/desktop/Sources/TalosDesktopCore/NotificationPolicy.swift', import.meta.url),
      'utf8',
    )
    const pattern = swift.match(/#"(\^Overnight: .*?\$)"#/)?.[1]
    expect(pattern).toBeDefined()
    for (const count of [0, 1, 2, 99_999]) {
      const { body } = buildPushPayload({ template: 'overnight', count }, cfg('Talos')).notification
      expect(body).toMatch(new RegExp(pattern as string))
    }
  })
})
