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
  it('still keeps ordinary words', () => {
    expect(redact('see ghost_town and xoxo-love and glpat')).toBe('see ghost_town and xoxo-love and glpat')
    expect(redact('the highgh_installation word')).toBe('the highgh_installation word')
  })
  it('stays fast on a long adversarial input', () => {
    const inputs = ['glpat-'.repeat(32000), '\\n'.repeat(100000), '%3D'.repeat(68000), 'ssh-keygen -t '.repeat(28800)]
    for (const s of inputs) {
      const t0 = performance.now()
      redact(s)
      // 200-400k characters each: the real code takes up to about 100 ms (a busy machine took 399 ms on far shorter input, #2062),
      // while an unbounded ssh-keygen rule takes about 9 s on the ssh input, so 1.5 s catches it without failing on load.
      // timing-ok: the time is the behaviour under test (a backtracking bound)
      expect(performance.now() - t0).toBeLessThan(1500)
    }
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
  it('stops at && and keeps the next command (R3-1)', () => {
    const out = redact('ssh-keygen -N Zq8rT2vB6nM -f k && scp -P 2222 k.pub h:')
    expect(out).not.toContain('Zq8rT2')
    expect(out).toContain('scp -P 2222 k.pub h:')
  })
  it('stops at ; and keeps the next command (R3-1)', () => {
    const out = redact('ssh-keygen -N Zq8rT2vB6nM -f k ; rsync -P src dst')
    expect(out).not.toContain('Zq8rT2')
    expect(out).toContain('rsync -P src dst')
  })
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
