// `talos-app report` / `logs` redaction must catch short secrets by NAME, not only 32+ character blobs.
import { expect, test } from 'bun:test'
import { redact } from '../src/redact.ts'

test.each([
  ['BOT_TOKEN=abc123short', 'abc123short'],
  ['client_secret=abc123short', 'abc123short'],
  ['{"access_token":"abc123short"}', 'abc123short'],
  ['api_key=abc123short', 'abc123short'],
  ['x-api-key: abc123short', 'abc123short'],
  ['ANTHROPIC_API_KEY=abc123short', 'abc123short'],
  ['db_password = abc123short', 'abc123short'],
  ['Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
  ['authorization: Bearer abc123short', 'abc123short'],
  ['set-cookie: sid=abc123short', 'abc123short'],
])('a secret goes by its name: %s', (line, secret) => {
  expect(redact(line)).not.toContain(secret)
  expect(redact(line)).toContain('[redacted]')
})
