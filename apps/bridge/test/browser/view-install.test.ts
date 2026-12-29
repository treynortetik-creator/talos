import { expect, test } from 'bun:test'
import { waitFor } from '../helpers.ts'
import { rig, vid } from './rig.ts'

test('closing during installation prevents a late view', async () => {
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const r = rig([{ url: 'https://example.com/', title: 'Example' }], {
    installer: () => ({
      installableMb: 202,
      subscribe: () => () => {},
      install: () => {
        started.resolve()
        return finish.promise
      },
    }),
  })
  try {
    r.chrome.reachable = false
    r.chrome.wsUrl = null
    r.chrome.notInstalled = true
    const id = vid()
    const device = 'd_aaaaaaaaaaaaaaaaaaaa'
    const opening = r.open(id, device, { max_w: 800, max_h: 600, install: true })
    await started.promise
    r.service.close(id, device)
    await waitFor(() => r.closed(id).length > 0, 5000, 'the end')
    expect(r.closed(id)).toEqual(['ended'])
    finish.resolve()
    r.chrome.reachable = true
    r.chrome.wsUrl = r.cdp.url
    r.chrome.notInstalled = false
    r.service.chromeChanged()
    await opening
    expect(r.service.viewCount()).toBe(0)
  } finally {
    finish.resolve()
    await r.stop()
  }
})
