import { expect, it } from 'bun:test'
import { API_DOWN_NOTICE_S, MainStreamWatch } from '../src/supervisor/main-stream-watch.ts'

it('a retry with an HTTP status (the server answered) ends the "cannot reach Claude" state', () => {
  const w = new MainStreamWatch()
  w.api({ type: 'system', subtype: 'api_retry', attempt: 1, error_status: null } as never, 0)
  expect(w.api({ type: 'system', subtype: 'api_retry', attempt: 2, error_status: 529 } as never, 5_000)).toBe(true)
  expect(w.apiDown).toBe(false)
  expect(w.apiNoticeDue((API_DOWN_NOTICE_S + 5) * 1000)).toBe(false)
})

it('a status retry ends an outage the connect check marked, and a later no-status retry starts a fresh one the SDK owns', () => {
  const w = new MainStreamWatch()
  expect(w.probeDown(0)).toBe(true)
  expect(w.api({ type: 'system', subtype: 'api_retry', attempt: 1, error_status: 500 } as never, 5_000)).toBe(true)
  expect(w.apiDown).toBe(false)
  expect(w.api({ type: 'system', subtype: 'api_retry', attempt: 2, error_status: null } as never, 6_000)).toBe(true)
  expect(w.probeUp()).toBe(false) // the SDK's mark: only Claude's own output takes it back
  expect(w.apiDown).toBe(true)
})
