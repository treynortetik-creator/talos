import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'

let pythonBin: string | undefined
/**
 * The real interpreter behind `python3`, resolved once. On a box with pyenv, `python3` is a shim that runs a bash script
 * (dozens of lines of startup) before the real Python: 50+ ms on every one of the calls a test makes.
 */
export function realPython(): string {
  if (pythonBin) return pythonBin
  const r = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' })
  const p = r.status === 0 ? r.stdout.trim() : ''
  pythonBin = p && existsSync(p) ? p : 'python3'
  return pythonBin
}
