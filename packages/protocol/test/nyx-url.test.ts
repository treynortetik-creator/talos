// Where the owner's Nyx lives (memory.nyx_url): https only, checked by one rule in the schema, the patch check and the web form.
import { describe, expect, it } from 'vitest'
import {
  AGENT_CONFIG_ALLOWLIST,
  AGENT_CONFIG_REFUSED,
  checkConfigPatch,
  nyxHost,
  nyxOpenUrl,
  nyxSignInUrl,
  parseNyxUrl,
} from '../src/index.ts'

const BAD = [
  'http://nyx.example.com',
  'javascript:alert(1)',
  'data:text/html,hi',
  'ftp://nyx.example.com',
  'https://nyx.example.com/a b',
  ' https://nyx.example.com',
  'https://nyx.example.com\n',
  `https://user:pw${'@'}nyx.example.com`,
  'https://nyx.example.com/?token=1',
  'https://nyx.example.com/#x',
  'nyx.example.com',
  '',
  'https://',
  'https://nyx.example.com/?',
  'https://nyx.example.com#',
  'https://nyx.example.com.',
  'https://nyx.example.com./nyx',
  'https://nyx.example.com/sign-in',
  'https://nyx.example.com/nyx/Sign-In/',
]

describe('parseNyxUrl', () => {
  it('refuses http, javascript:, spaces, sign-in details, a query and anything that is not text', () => {
    for (const bad of BAD) expect(parseNyxUrl(bad), JSON.stringify(bad)).toBeNull()
    for (const bad of [null, undefined, 7, {}, ['https://nyx.example.com']]) expect(parseNyxUrl(bad)).toBeNull()
    expect(parseNyxUrl(`https://nyx.example.com/${'a'.repeat(2000)}`)).toBeNull()
  })
})

describe('the links Talos builds from the address', () => {
  it('a stored value that is not an https address gives no link at all', () => {
    for (const bad of BAD) {
      expect(nyxSignInUrl(bad)).toBeNull()
      expect(nyxOpenUrl(bad)).toBeNull()
      expect(nyxHost(bad)).toBeNull()
    }
  })
})

describe('where it is saved: checkConfigPatch', () => {
  it('refuses http, javascript:, spaces and a non-string, naming the path', () => {
    for (const bad of [...BAD, 7, true, {}, []])
      expect(checkConfigPatch({ memory: { nyx_url: bad } }), JSON.stringify(bad)).toEqual({
        ok: false,
        path: 'memory.nyx_url',
      })
  })
})

describe('the setting', () => {
  it('is the owner only: the agent is refused it by its full name', () => {
    expect(AGENT_CONFIG_ALLOWLIST as readonly string[]).not.toContain('memory.nyx_url')
    expect(AGENT_CONFIG_REFUSED as readonly string[]).toContain('memory.nyx_url')
  })
})
