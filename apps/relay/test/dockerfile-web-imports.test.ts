// gate-reads: apps/web/src/* apps/relay/Dockerfile
// The relay image builds apps/web inside Docker, from only what apps/relay/Dockerfile COPYs. A web source file that imports a
// file from outside apps/ and packages/ (the repo root, e.g. THIRD_PARTY_NOTICES.md?raw) builds fine in the repo and fails in
// the image. 0.1.35's image job failed that way. This test lists every such import and checks the Dockerfile COPYs it.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = resolve(__dirname, '../../..')
const webSrc = join(root, 'apps/web/src')

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) return sources(p)
    return /\.(ts|tsx|js|jsx|css)$/.test(name) ? [p] : []
  })
}

function outsideImports(): string[] {
  const found = new Set<string>()
  for (const file of sources(webSrc)) {
    const text = readFileSync(file, 'utf8')
    for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+|@import\s+)['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const spec = m[1].replace(/\?.*$/, '')
      const rel = relative(root, resolve(dirname(file), spec))
        .split('\\')
        .join('/')
      if (!rel.startsWith('apps/') && !rel.startsWith('packages/')) found.add(rel)
    }
  }
  return [...found].sort()
}

function copied(): string[] {
  const docker = readFileSync(join(root, 'apps/relay/Dockerfile'), 'utf8')
  return [...docker.matchAll(/^COPY\s+(?!--from)(.+)$/gm)].flatMap((m) => m[1].trim().split(/\s+/).slice(0, -1))
}

describe('the relay image has every file the web build imports from outside apps/ and packages/', () => {
  it('finds the repo-root files the web build imports (the scan works)', () => {
    expect(outsideImports()).toContain('THIRD_PARTY_NOTICES.md')
  })

  it('apps/relay/Dockerfile COPYs each of them', () => {
    const have = copied()
    expect(outsideImports().filter((f) => !have.includes(f))).toEqual([])
  })
})
