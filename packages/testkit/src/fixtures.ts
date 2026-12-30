import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AgentConfigT } from '@talos-app/protocol'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..')

/** Config examples shipped in /examples. */
export function loadExampleConfig(name: 'default' | 'five-threads' = 'default'): AgentConfigT {
  return JSON.parse(readFileSync(join(repoRoot, 'examples', `config.${name}.json`), 'utf8'))
}
