// A command line can carry a credential (the always-allow pass record keeps commands): query-string secrets, curl/wget
// credentials, secret-named headers and env prefixes. Example values only.
import { describe, expect, it } from 'vitest'
import { redact } from '../src/redact.ts'

const gone = (line: string, ...secrets: string[]) => {
  const out = redact(line)
  for (const s of secrets) expect(out, `${JSON.stringify(line)} -> ${JSON.stringify(out)}`).not.toContain(s)
  expect(out).toContain('[redacted]')
  return out
}
const kept = (line: string) => expect(redact(line)).toBe(line)

describe('query-string secrets', () => {
  it.each([
    'token',
    'secret',
    'password',
    'passwd',
    'pwd',
    'sig',
    'signature',
    'access_token',
    'api_key',
    'apikey',
    'auth',
    'client_secret',
    'code',
    'session',
    'x-api-key',
    'refresh_token',
    'X-Amz-Credential',
    'X-Amz-Signature',
    'Key',
  ])('%s=', (name) => {
    const out = gone(`https://example.com/p?a=1&${name}=zz9short#frag`, 'zz9short')
    expect(out).toContain('a=1&')
    expect(out).toContain('#frag')
  })
})

describe('curl / wget credentials', () => {
  it.each([
    ['curl -u alex:hunter2 https://example.com', '-u alex:[redacted] https'],
    ['curl --user alex:hunter2 https://example.com', '--user alex:[redacted] https'],
    ['curl --user=alex:hunter2 https://example.com', '--user=alex:[redacted] https'],
    ['curl -ualex:hunter2 https://example.com', 'alex:[redacted] https'],
  ])('%s', (line, expected) => {
    expect(gone(line, 'hunter2')).toContain(expected)
  })
  it('a quoted value is taken whole, spaces and all', () => {
    expect(gone('curl -u "user:pass word" https://example.com', 'pass', 'word')).toContain('-u "user:[redacted]" https')
    expect(gone("wget --user 'user:pass word' https://example.com", 'word')).toContain("--user 'user:[redacted]' https")
  })
  it('only after curl, wget or http in the same command', () => {
    kept('docker run -u 1000:1000 img')
    kept('ls -u foo:bar')
    kept('curl https://example.com; docker run -u 1000:1000 img')
    kept('curl https://example.com | ssh -u 1000:1000 host')
    gone('cd x && sudo curl -s https://example.com -u alex:hunter2', 'hunter2')
    gone('http -u alex:hunter2 https://example.com', 'hunter2')
  })
  it('a separator or an escaped quote inside the quoted value does not end it', () => {
    expect(gone("curl -u 'u:p;w' https://example.com", 'p;w', 'w')).toContain("-u 'u:[redacted]' https")
    expect(gone('curl -u "u:a|b" https://example.com', 'a|b')).toContain('-u "u:[redacted]" https')
    expect(gone('curl -u "u:p\\"q" https://example.com', 'p\\"q', 'q"')).toContain('-u "u:[redacted]" https')
    kept("echo 'a;b' ; docker run -u 1000:1000 img")
  })
  it.each([
    'wget --password hunter2 https://example.com',
    'wget --password=hunter2 https://example.com',
    'tool --pass hunter2 run',
    'tool --pass=hunter2 run',
    'tool --token hunter2 run',
    'tool --token=hunter2 run',
  ])('%s', (line) => {
    const out = gone(line, 'hunter2')
    expect(out).toMatch(/\[redacted\]/)
    expect(out.startsWith(line.split(' ')[0] as string)).toBe(true)
  })
})

describe('secret-named headers', () => {
  it.each([
    `curl -H "X-Api-Key: v8shortval" https://example.com`,
    `curl -H 'Private-Token: v8shortval' https://example.com`,
    `curl --header "Cookie: sid=v8shortval" https://example.com`,
    `curl -H "X-Auth-Token: v8shortval" https://example.com`,
    `curl -H 'X-Client-Secret: v8shortval' https://example.com`,
    `curl --header "X-Api-Key: v8shortval" https://example.com`,
  ])('%s', (line) => {
    const out = gone(line, 'v8shortval')
    expect(out).toContain('https://example.com')
  })
})

describe('env prefixes', () => {
  it.each([
    ['GITHUB_TOKEN=ghp_x1short git push', 'ghp_x1short'],
    ['export GITHUB_TOKEN=ghp_x1short', 'ghp_x1short'],
    ['OPENAI_API_KEY="sk-x1short" node x.js', 'sk-x1short'],
    ["OPENAI_API_KEY='sk-x1short' node x.js", 'sk-x1short'],
    ['AWS_SECRET_ACCESS_KEY=x1short/abc aws s3 ls', 'x1short'],
    ['export DB_PASSWORD=x1short', 'x1short'],
  ])('%s', (line, secret) => {
    gone(line, secret)
  })
})
