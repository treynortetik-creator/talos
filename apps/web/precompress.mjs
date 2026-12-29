import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { brotliCompressSync, constants, gzipSync } from 'node:zlib'

for (const name of readdirSync('dist', { recursive: true })) {
  if (!/\.(m?js|css)$/.test(name)) continue
  const file = join('dist', name)
  const raw = readFileSync(file)
  const br = brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } })
  const gzip = gzipSync(raw)
  if (br.length < raw.length) writeFileSync(`${file}.br`, br)
  if (gzip.length < raw.length) writeFileSync(`${file}.gz`, gzip)
}
