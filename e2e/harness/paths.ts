import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
export const RELAY_DIST = join(ROOT, 'apps', 'relay', 'dist', 'index.js')
export const BRIDGE_DIR = join(ROOT, 'apps', 'bridge')
export const BRIDGE_CLI = join(BRIDGE_DIR, 'src', 'cli.ts')
