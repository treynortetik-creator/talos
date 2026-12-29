// (`touch probe-N` here is only a synthetic hook input. Which commands Claude Code offers a rule for is its own choice and differs by version:
// on 2.1.332 `touch` and `rm -rf` got no rule, and `python3 -c "open('probe-N','w').close()"` did.)
// "Allow for this session" (Wave 1, item 1.10): a third choice on a permission card the hook raised, only when Claude Code offered
// a rule that names what it allows. The owner's signed tap carries `session: true`; the hook prints its own copy of Claude
// Code's rule with the destination forced to the session. Every new field is optional: an older app, bridge or hook behaves as before.
import { describe, expect, it } from 'vitest'
import {
  cleanSessionRules,
  composePermissionCard,
  OpenPermissionIds,
  sessionRulesHash,
  validSessionOffer,
} from '../src/index.ts'

const request = {
  request_id: 'abcde',
  tool_name: 'Bash',
  description: 'make a probe file',
  input_preview: '{"command":"touch probe-1"}',
}
const good = [{ tool: 'Bash', content: 'touch probe-*' }]
const compose = (extra: { session_allow?: { rules: unknown } } = {}) =>
  composePermissionCard({
    request,
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4B0',
    thread_id: 'general',
    now: 1_700_000_000_000,
    client_version: '2.1.312',
    ...(extra as object),
  })

describe('cleanSessionRules', () => {
  it('a rule with no content (a whole-tool allow) is refused', () => {
    expect(cleanSessionRules([{ tool: 'Bash' }])).toBeUndefined()
    expect(cleanSessionRules([{ tool: 'Bash', content: '' }])).toBeUndefined()
    expect(cleanSessionRules([{ tool: 'Bash', content: '   ' }])).toBeUndefined()
    expect(cleanSessionRules([...good, { tool: 'Bash' }])).toBeUndefined() // one bad rule refuses the whole offer
  })
  it('refuses line breaks, control, bidi, zero-width and lone-surrogate characters, and gap-padding blanks', () => {
    for (const bad of ['a\nb', 'a\tb', 'a\u0000b', 'a‮b', 'a​b', 'a\ud800b', 'a b', 'a　b'])
      expect(cleanSessionRules([{ tool: 'Bash', content: bad }])).toBeUndefined()
    expect(cleanSessionRules([{ tool: 'Ba\nsh', content: 'x' }])).toBeUndefined()
  })
})

describe('the session_allow card field', () => {
  it("a rule for another tool than the call's own is refused", () => {
    expect('session_allow' in compose({ session_allow: { rules: [{ tool: 'Write', content: '*' }] } })).toBe(false)
  })
})

describe('content that is only wildcards is a whole-tool allow, and is refused', () => {
  const one = (content: string) => cleanSessionRules([{ tool: 'Bash', content }])
  it.each(['*', '/**/*', 'domain:*'])('refuses %j', (content) => {
    expect(one(content)).toBeUndefined()
  })
  it.each(['touch probe-*', 'domain:example.com'])(
    'keeps %j (a literal character comes before the first wildcard)',
    (content) => {
      expect(one(content)).toHaveLength(1)
    },
  )
})

describe('sessionRulesHash: what the owner signs is the rules the button shows', () => {
  it('changes with any word of any rule, the tool, the order, or an extra rule', () => {
    const a = { tool: 'Bash', content: 'ls *' }
    const b = { tool: 'Bash', content: 'cat *' }
    const h = sessionRulesHash([a, b])
    expect(sessionRulesHash([a])).not.toBe(h)
    expect(sessionRulesHash([b, a])).not.toBe(h)
    expect(sessionRulesHash([a, { tool: 'Bash', content: 'cat **' }])).not.toBe(h)
    expect(sessionRulesHash([{ tool: 'Read', content: 'ls *' }, b])).not.toBe(h)
  })
})

describe('validSessionOffer: the one check the composer and the relay both use', () => {
  it.each([
    ['a whole-tool rule', [{ tool: 'Bash' }]],
    ['wildcards only', [{ tool: 'Bash', content: '*' }]],
    ['another tool', [{ tool: 'Write', content: 'x*' }]],
    ['a hidden character', [{ tool: 'Bash', content: 'ls ‮*' }]],
    ['too many rules', [1, 2, 3, 4].map((i) => ({ tool: 'Bash', content: `ls ${i}*` }))],
    ['not a list', 'x'],
    ['nothing', undefined],
  ])('refuses %s', (_why, rules) => {
    expect(validSessionOffer('Bash', rules)).toBeUndefined()
  })
})

describe('OpenPermissionIds.reopen: raising the card again for the SAME prompt is not a repeat', () => {
  it('a closed id opens again without being marked repeated, and a real repeat afterwards still is', () => {
    const ids = new OpenPermissionIds()
    expect(ids.add('abcde')).toEqual({ repeated: false })
    ids.close('abcde')
    ids.reopen('abcde')
    expect(ids.isOpen('abcde')).toBe(true)
    expect(ids.size).toBe(1)
    expect(ids.add('abcde')).toEqual({ repeated: true }) // a second prompt with this id is still poisoned
    expect(ids.isOpen('abcde')).toBe(false)
  })
})
