// Settings -> About: which build runs here, on the server and on the computer, so "which version am I on" is one look.
import { describe, expect, it } from 'vitest'
import { buildRows } from '../../src/features/help/HelpAbout.tsx'

describe('Settings -> About', () => {
  it('lists the web app, server and bridge builds', () => {
    const rows = buildRows({
      app: 'a446f3e',
      running: 'Browser',
      userAgent: undefined,
      relay: 'a446f3e',
      bridge: '0.4.1',
    })
    expect(rows.map((r) => [r.label, r.value])).toEqual([
      ['Web app build', 'a446f3e'],
      ['Running in', 'Browser'],
      ['Protocol', expect.stringMatching(/^v\d+$/)],
      ['Server build', 'a446f3e'],
      ['Talos on your computer (build)', '0.4.1'],
    ])
  })
})
