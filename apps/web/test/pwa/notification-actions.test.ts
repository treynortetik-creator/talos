import { buildPushPayload, newId } from '@talos-app/protocol'
import { expect, it } from 'vitest'
import { notificationClickTarget, notificationForPush } from '../../src/features/pwa/pushLogic.ts'

it('opens the matching card or reply field', () => {
  const cfg = { agent: { name: 'Test' }, notifications: { show_thread_names: 'none' as const }, threads: [] }
  const card_id = newId('c')
  const intent = { template: 'needs_you', card_id, thread_id: 'general' } as const
  const approve = 'TALOS_ACT_APPROVE'
  const reply = 'TALOS_ACT_REPLY'
  const { options } = notificationForPush(buildPushPayload(intent, cfg))
  const origin = 'https://app.example.com'
  expect(options.actions?.map((a) => a.action)).toEqual(expect.arrayContaining([approve, reply]))
  expect(notificationClickTarget(reply, options.data, origin)).toBe(`/card/${card_id}?reply=1`)
  expect(notificationClickTarget(approve, options.data, origin)).toBe(`/card/${card_id}`)
  const review = notificationForPush(buildPushPayload(intent, cfg, true)).options
  expect(review.actions?.map((a) => a.action)).toEqual(['TALOS_ACT_OPEN'])
  expect(notificationClickTarget('TALOS_ACT_OPEN', review.data, origin)).toBe(`/card/${card_id}`)
  const message = notificationForPush(buildPushPayload({ template: 'reply', thread_id: 'general' }, cfg)).options
  expect(notificationClickTarget(reply, message.data, origin)).toBe('/t/general?reply=1')
})
