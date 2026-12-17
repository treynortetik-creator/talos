import { describe, expect, it } from 'vitest'
import { plainSlackText } from '../src/slack/normalize.ts'

describe('plainSlackText tokens', () => {
  it('keeps the channel id when Slack sends a channel link with an empty label', () => {
    expect(plainSlackText('see <#C0123ABCD|> please')).toBe('see #C0123ABCD please')
  })
  it('still prefers the channel name when there is one', () => {
    expect(plainSlackText('see <#C0123ABCD|general>')).toBe('see #general')
  })
  it('turns a date token into its fallback text', () => {
    expect(plainSlackText('due <!date^1392734382^{date_short}|Feb 18, 2014>')).toBe('due Feb 18, 2014')
  })
  it('keeps broadcast tokens', () => {
    expect(plainSlackText('<!here> <!channel>')).toBe('@here @channel')
  })
})
