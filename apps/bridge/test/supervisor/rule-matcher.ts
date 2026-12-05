// A model of Claude Code's path-rule matching for the permission tests (thread-state.test.ts, lead-thread-state.test.ts).
import { ruleNames } from '../../src/supervisor/path-rule.ts'

/** Whether a `//abs` rule pattern names a path: the planner's own matcher (src/supervisor/path-rule.ts). */
export const names = (pattern: string, path: string, home = ruleHome.value) => ruleNames(pattern, path, home)
/** The home a `~/` rule is expanded against in the permission tests (a test that builds a home sets it). */
export const ruleHome: { value?: string } = {}
export const rulePath = (r: string) => r.slice(r.indexOf('(') + 1, -1)
/** The rule name Claude Code matches a file tool's path with: Edit( ) for every writing tool, Read( ) for every reading one. */
export const ruleTool = (tool: string) =>
  ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)
    ? 'Edit'
    : ['Read', 'Grep', 'Glob'].includes(tool)
      ? 'Read'
      : tool
/** Allowed by the rules: some allow rule for that tool names it and no deny rule does (deny wins). */
export const allowed = (allow: string[], deny: string[], tool: string, path: string) =>
  allow.some((r) => r.startsWith(`${ruleTool(tool)}(`) && names(rulePath(r), path)) &&
  !deny.some((r) => r.startsWith(`${ruleTool(tool)}(`) && names(rulePath(r), path))
