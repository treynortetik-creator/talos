// A webhook's link is stored canonical. One that grows past the limit when it is made canonical would be refused by every
// reader of the event, so the event keeps no link instead of a link that loses the whole event.
import { NormalizedEvent } from '@talos-app/protocol'
import { expect, it } from 'vitest'
import { safeUrl } from '../src/generic/common.ts'

it('a link an event gets is one the event may hold', () => {
  const grows = `https://example.com/post/${'\u6587\u7ae0'.repeat(150)}`
  for (const raw of [grows, 'https://example.com/a', 'https://example.com/\u6587'])
    expect(NormalizedEvent.shape.url.safeParse(safeUrl(raw)).success).toBe(true)
  expect(safeUrl(grows)).toBeUndefined()
  expect(safeUrl('https://example.com/\u6587')).toBe('https://example.com/%E6%96%87')
})
