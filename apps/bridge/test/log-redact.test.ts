// #1812 section 9: a second net under the Slack bot token. The logger runs redact() on its message and on every string in its
// fields (nested too), so a token that slipped into an error text still never reaches bridge.log or an error report.
import { describe, expect, test } from 'bun:test'
import { createLogger } from '../src/log.ts'

const TOKEN = 'xox' + 'b-1234567890-ab'

describe('the logger redacts', () => {
  test('a token in the message, in a field, nested in an object and in an array', () => {
    const out: string[] = []
    const log = createLogger(null, 'debug', (l) => out.push(l))
    log.info(`failed with ${TOKEN}`, { deep: { list: [TOKEN] } })
    expect(out.join('')).toContain('failed with')
    expect(out.join('')).not.toContain('xoxb')
  })
})
