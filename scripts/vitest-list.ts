// The scripts project's test files as a real `vitest list --filesOnly` shows them, with TALOS_VITEST_SKIP set (or unset).
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withoutInherited } from './harness-path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

export function listedScripts(skip: string | undefined): { files: string[]; status: number | null; stderr: string } {
  const env: Record<string, string | undefined> = {
    ...withoutInherited(process.env as Record<string, string>),
    TALOS_VITEST_SKIP: skip,
  }
  const r = spawnSync(join(root, 'node_modules/.bin/vitest'), ['list', '--filesOnly'], {
    cwd: root,
    env,
    encoding: 'utf8',
  })
  return { files: r.stdout.split('\n').filter((l) => l.startsWith('[scripts] ')), status: r.status, stderr: r.stderr }
}
