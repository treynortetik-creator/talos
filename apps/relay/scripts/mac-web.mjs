import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The Mac window plays the movies, with stills as posters. The two large originals are for drawing icons.
export const omitFromMac = (f) =>
  f.endsWith('.map') ||
  /^brand\/mascot\/talos-[^/]+\.webm$/.test(f) ||
  f === 'brand/mascot-pleased-512.png' ||
  f === 'brand/talos/talos-icon-1024.png'

// release-app.sh: the public files setup takes from the app. Check them against the snapshot, including on a build retry.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.argv[2]
  for (const name of readdirSync(root, { recursive: true }).sort()) {
    const file = join(root, name)
    if (omitFromMac(name) || statSync(file).isDirectory()) continue
    if (!/^([a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$/.test(name)) throw Error(`Unexpected web file: ${name}`)
    console.log(createHash('sha256').update(readFileSync(file)).digest('hex'), '', name)
  }
}
