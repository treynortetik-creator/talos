import { allText } from '@talos-app/protocol/help-content'
import { describe, expect, it } from 'vitest'

describe('Talos Help', () => {
  it('holds no personal path, address or id', () => {
    expect(allText()).not.toMatch(/\/Users\/|\/home\/[a-z]|@[a-z0-9-]+\.[a-z]{2,}|\b\d{9,}\b/i)
  })
})
