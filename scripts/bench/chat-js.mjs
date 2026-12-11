// Run pnpm --filter @talos-app/web build --manifest first. The /t/:thread screen is statically
// imported by index.html's app entry. Count each initial JS response once, gzipped separately.
// On-demand panels and the service worker's background offline precache are outside this metric.
import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'

const dist = new URL('../../apps/web/dist/', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('.vite/manifest.json', dist), 'utf8'))
const files = new Set()
function visit(key) {
  const { file, imports = [] } = manifest[key]
  if (files.has(file)) return
  files.add(file)
  for (const dependency of imports) visit(dependency)
}
visit('index.html')
let bytes = 0
for (const file of files) {
  if (file.endsWith('.js')) bytes += gzipSync(readFileSync(new URL(file, dist))).length
}
console.log(`/t/:thread initial JS: ${bytes} bytes gzip`)
