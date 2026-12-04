// A model of Claude Code's path-rule matching for the permission tests (thread-state.test.ts, lead-thread-state.test.ts).
import { posix } from 'node:path'

/**
 * A model of Claude Code's matching of a `//abs` path rule (2.1.330), for the rules these tests are given. The package it uses
 * (`ignore`) is not in the lockfile and no dependency is added for a test. What it does, read from the CLI's bundle and the owner's
 * report of Edit and `sed -i` on a state file: only a trailing `/**` is stripped from the rule; the rest is a gitignore pattern, which
 * names a path when the path is the pattern or lies under it (a pattern that names a file names everything below it), without
 * regard to case; the directory checks also try the path with a trailing slash. So a rule `<p>/**` names `<p>` itself (the file
 * was refused: "File is in a directory that is denied by your permission settings"), allow and deny alike, while `<p>/*` names
 * the children of `<p>` (deeper ones through the parent walk) and neither `<p>` nor `<p>/`. The path is normalised first.
 */
export const names = (pattern: string, path: string) => {
  const stripped = pattern.endsWith('/**') ? pattern.slice(0, -3) : pattern
  const p = stripped.replace(/^\/\//, '/').toLowerCase()
  const x = posix.normalize(path).toLowerCase()
  if (p.endsWith('/*')) {
    const dir = p.slice(0, -1) // children only: something after the slash
    return x.startsWith(dir) && x.length > dir.length
  }
  return x === p || x.startsWith(`${p}/`)
}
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
