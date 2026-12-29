// The path-rule matcher the planner reads a carried fence with (and the permission tests judge it with): a model of Claude Code's
// gitignore-style matching of a `//abs` rule, `~` and globs included.
import { describe, expect, it } from 'bun:test'
import { ruleNames } from '../../src/supervisor/path-rule.ts'

const HOME = '/home/alex'

describe('ruleNames', () => {
  it('a rule names its folder, everything under it, and the exact file', () => {
    expect(ruleNames('//home/alex/agent/**', '/home/alex/agent/threads/trip.state.md')).toBe(true)
    expect(ruleNames('//home/alex/agent/**', '/home/alex/agent')).toBe(true)
    expect(ruleNames('//home/alex/agent', '/home/alex/agent/threads/trip.state.md')).toBe(true)
    expect(ruleNames('//home/alex/agent/threads/trip.state.md', '/home/alex/agent/threads/trip.state.md')).toBe(true)
    expect(ruleNames('//home/alex/agent/**', '/home/alex/agent-notes/x.md')).toBe(false)
    expect(ruleNames('//home/alex/agent/**', '/home/alex/other/x.md')).toBe(false)
  })
  it('globs: * stays inside a name, ** crosses folders, ? is one character', () => {
    expect(ruleNames('//home/alex/agent/threads/*.md', '/home/alex/agent/threads/trip.state.md')).toBe(true)
    expect(ruleNames('//home/alex/agent/threads/*.md', '/home/alex/agent/threads/trip.state.txt')).toBe(false)
    expect(ruleNames('//home/alex/agent/**/*.state.md', '/home/alex/agent/threads/trip.state.md')).toBe(true)
    expect(ruleNames('//home/alex/agent/**/*.state.md', '/home/alex/agent/trip.state.md')).toBe(true)
    expect(ruleNames('//home/alex/agent/*.state.md', '/home/alex/agent/threads/trip.state.md')).toBe(false)
    expect(ruleNames('//home/alex/agent/threads/tri?.state.md', '/home/alex/agent/threads/trip.state.md')).toBe(true)
    expect(ruleNames('//home/alex/agent/threads/tr?.state.md', '/home/alex/agent/threads/trip.state.md')).toBe(false)
  })
  it('a ~ rule needs the home it is expanded against; without one it names nothing', () => {
    expect(ruleNames('~/agent/**', '/home/alex/agent/threads/trip.state.md', HOME)).toBe(true)
    expect(ruleNames('~/agent/**', '/home/alex/other/x.md', HOME)).toBe(false)
    expect(ruleNames('~/agent/**', '/home/alex/agent/threads/trip.state.md')).toBe(false)
  })
  it('letter case is ignored and the path is normalised; a rule that is not absolute names nothing', () => {
    expect(ruleNames('//Home/Alex/Agent/**', '/home/alex/agent/x.md')).toBe(true)
    expect(ruleNames('//home/alex/agent/**', '/home/alex/agent/threads/../x.md')).toBe(true)
    expect(ruleNames('agent/**', '/home/alex/agent/x.md')).toBe(false)
    expect(ruleNames('/agent/**', '/home/alex/agent/x.md')).toBe(false)
  })
  it('regex characters in a rule are literal', () => {
    expect(ruleNames('//home/alex/a+b(1)/**', '/home/alex/a+b(1)/x.md')).toBe(true)
    expect(ruleNames('//home/alex/a+b(1)/**', '/home/alex/aab(1)/x.md')).toBe(false)
  })
})

it('negation characters inside a class are literal in Claude permission rules', () => {
  for (const char of ['!', '^']) {
    const pattern = `//w/[${char}a]x.md`
    expect(ruleNames(pattern, '/w/ax.md')).toBe(true)
    expect(ruleNames(pattern, '/w/bx.md')).toBe(false)
  }
})
