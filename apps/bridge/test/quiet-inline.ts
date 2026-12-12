// What Main's inline --settings holds when no guards are installed: the computer-use deny and the quiet-notice keys (issue 1439), minus any
// key the owner's own user settings already set. Computed with the same helpers a launch uses, from the same place, so a test that compares
// a whole launch line gives the same answer on a machine whose owner set `tui` himself.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { denyingComputerUse, ownerQuietKeys, quietingNotices } from '../src/guards/main-launch.ts'

export function quietInline(): string {
  const dir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')
  const read = (p: string) => {
    try {
      return existsSync(p) ? readFileSync(p, 'utf8') : null
    } catch {
      return null
    }
  }
  return JSON.stringify(quietingNotices(denyingComputerUse({}), ownerQuietKeys(read, dir)))
}
