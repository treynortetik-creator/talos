// A fake `claude` on PATH for doctor tests, so no test ever runs the real one.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeProgram } from '../../../packages/testkit/src/fake-program.ts'

/** Puts a fake `claude` first on PATH (no plugins, a healthy doctor); returns the function that restores PATH. */
export function installFakeClaude(): () => void {
  const dir = mkdtempSync(join(tmpdir(), 'fc'))
  const script = `#!/bin/sh
if [ "$1" = plugin ] && [ "$2" = list ]; then
  if [ "$3" = --json ]; then
    echo '[]'
  else
    echo 'No plugins installed.'
  fi
  exit 0
fi
if [ "$1" = doctor ]; then
  echo "Claude Code is healthy"
  exit 0
fi
exit 0
`
  fakeProgram(join(dir, 'claude'), script)
  const before = process.env.PATH
  process.env.PATH = `${dir}:${before ?? ''}`
  return () => {
    process.env.PATH = before
    rmSync(dir, { recursive: true, force: true }) // the folder it made goes with it
  }
}
