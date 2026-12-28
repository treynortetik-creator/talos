import { expect, it } from 'vitest'
import { HttpError } from '../../src/lib/http.ts'
import { serverHintAt } from '../../src/lib/serverOutage.ts'

it('waits ten minutes for silence, two for a missing host and clears other failures', () => {
  const at = serverHintAt(new TypeError(), true, 100)
  expect(at).toBe(600_100)
  expect(serverHintAt(new HttpError(503), true, 300, at)).toBe(at)
  expect(serverHintAt(new HttpError(404), true, 300, at)).toBe(120_300)
  expect(serverHintAt(new HttpError(404), false, 300, at)).toBeUndefined()
  expect(serverHintAt(new HttpError(404, '', { error: 'not_found' }), true, 300, at)).toBeUndefined()
  expect(serverHintAt(new HttpError(401), true, 300, at)).toBeUndefined()
  expect(serverHintAt(new SyntaxError(), true, 300, at)).toBeUndefined()
})
