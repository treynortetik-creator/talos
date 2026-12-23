import { describe, expect, it } from 'vitest'
import { redact } from '../src/redact'

const GL = 'glp' + 'at-Ab3dEf6hIj9kLm2nOp5q' // made-up, 26 characters
const BODY = 'Ab3dEf6hIj9kLm2nOp5q'

describe('redact: a short prefixed token right after an escape or a letter', () => {
  it('cuts glpat- after a JSON-escaped newline', () => {
    expect(redact(`{"out":"cfg\\n${GL}"}`)).not.toContain(BODY)
  })
  it('cuts glpat- after a URL-encoded equals sign', () => {
    expect(redact(`cb?state=x%3D${GL}`)).not.toContain(BODY)
  })
  it('cuts glpat- between URL-encoded quotes', () => {
    expect(redact(`%22${GL}%22`)).not.toContain(BODY)
  })
  it('cuts glpat- after a version letter run', () => {
    expect(redact(`v1${GL}`)).not.toContain(BODY)
  })
  it('cuts github_pat_ and gh*_ tokens after an escape', () => {
    expect(redact(`a\\tgithub_pat_${BODY}`)).not.toContain(BODY)
    expect(redact(`a\\nghp_${BODY}`)).not.toContain(BODY)
    expect(redact(`a%20xoxb-${BODY}`)).not.toContain(BODY)
  })
})

describe('redact: passphrase flags', () => {
  it('cuts --passphrase with a space or =', () => {
    const out = redact('gpg --batch --passphrase Zq8rT2vB6nM4kL1x -c f')
    expect(out).not.toContain('Zq8rT2')
    expect(out).toContain('-c f')
    expect(redact('gpg --passphrase=Zq8rT2vB6nM4kL1x')).not.toContain('Zq8rT2')
  })
  it('cuts ssh-keygen -N values, quoted or not', () => {
    expect(redact("ssh-keygen -t ed25519 -N 'Zq8rT2 vB6nM' -f k")).not.toContain('Zq8rT2')
    expect(redact('ssh-keygen -N Zq8rT2vB6nM -f k')).not.toContain('Zq8rT2')
    expect(redact("ssh-keygen -N '' -f k")).toBe("ssh-keygen -N '' -f k")
    // -p changes a passphrase: the old one (-P) and the new one (-N) are both secrets, in either order
    const both = redact('ssh-keygen -p -P OldZq8rT2 -N NewZq8rT2 -f k')
    expect(both).not.toContain('OldZq8rT2')
    expect(both).not.toContain('NewZq8rT2')
    expect(redact('ssh-keygen -p -N NewZq8rT2 -P OldZq8rT2 -f k')).not.toMatch(/Zq8rT2/)
  })
})

describe('redact: ssh-keygen passphrase rule follow-ups (#2019)', () => {
  it('cuts a third value, also past a quoted comment that holds a flag-looking word (R3-2)', () => {
    const out = redact('ssh-keygen -p -f k -C "ci -Prod" -P OldZq8rT2 -N NewZq8rT2')
    expect(out).not.toContain('OldZq8rT2')
    expect(out).not.toContain('NewZq8rT2')
    expect(out).toContain('-p -f k -C "ci -P') // the word in the comment may be cut too: that is an over-cut taken over a leak
    const three = redact('ssh-keygen -N Aa1Bb2Cc -P Dd3Ee4Ff -N Gg5Hh6Ii')
    expect(three).not.toMatch(/Aa1Bb2|Dd3Ee4|Gg5Hh6/)
  })
  it('cuts a JSON-escaped quoted value, spaces and all', () => {
    const p = redact('{"cmd":"ssh-keygen -p -f k -P \\"old pw Zq8\\" -N \\"new pw Yr9\\""}')
    expect(p).not.toMatch(/old pw|Zq8|new pw|Yr9/)
    expect(redact('ssh-keygen -N \\"my pass Zq8\\" -f k')).not.toMatch(/my pass|Zq8/)
  })
})
