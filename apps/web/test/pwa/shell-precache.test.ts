// @vitest-environment node
// What the service worker keeps for an offline start (vite.shell.ts): every built file, minus the heavy lazy chunks.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { appCsp } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { describe, expect, it } from 'vitest'
import { type BuiltFile, heavyFiles } from '../../vite.shell.ts'

const chunk = (facadeModuleId: string, imports?: string[]): BuiltFile => ({ type: 'chunk', facadeModuleId, imports })

describe('the files kept for an offline start', () => {
  it('leaves out only the heavy chunks, never a file that a kept script cannot load without', () => {
    const heavy = heavyFiles({
      'assets/index.js': chunk('/app/src/main.tsx', ['assets/shared.js']),
      'assets/shared.js': chunk('/app/node_modules/temml/index.js'), // heavy by itself, but the start needs it
      'assets/EnrollPage.js': chunk('/app/src/features/auth/EnrollPage.tsx'),
      'assets/engine.js': chunk('/app/src/ui/engine.ts'), // named like the heavy one
      'assets/pdf.js': chunk('/app/src/features/threads/pdfDocument.ts'),
      'assets/engine-2.js': chunk('/app/src/features/look/engine.ts'),
    })
    expect([...heavy]).toEqual(['assets/engine-2.js'])
  })

  it('a new version changes the precached page but no asset', { timeout: t(120_000) }, () => {
    const hash = (body: string | Buffer) => createHash('sha256').update(body).digest('base64')
    const build = (version: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'shell-'))
      try {
        execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--outDir', dir], {
          cwd: resolve(import.meta.dirname, '../..'),
          env: { ...process.env, NODE_ENV: 'production', VITE_APP_VERSION: version },
          stdio: 'pipe',
        })
        const html = readFileSync(join(dir, 'index.html'), 'utf8')
        const worker = readFileSync(join(dir, 'sw.js'), 'utf8')
        expect(html).toContain(`name="talos-version" content="${version}"`)
        const map = html.match(/<script type="importmap">([^<]+)<\/script>/)?.[1]
        expect(appCsp('https://relay.example.com', html)).toContain(`'sha256-${hash(map ?? '')}'`)
        expect(worker).toContain(`sha256-${hash(html)}`)
        for (const ext of ['js', 'css', 'html', 'svg', 'woff2', 'webmanifest', 'mjs', 'ttf', 'pfb'])
          expect(worker).toMatch(new RegExp(`"url":"[^"]+\\.${ext}"`))
        expect(worker).not.toMatch(/"url":"(?:brand\/mascot\/talos-beaming\.png|[^"]+\.bcmap)"/)
        for (const [, file] of html.matchAll(/(?:href|src)="\/(assets\/[^"]+)"/g)) expect(worker).toContain(file)
        const assets = join(dir, 'assets')
        return readdirSync(assets)
          .filter((file) => !file.endsWith('.map')) // the relay refuses source maps
          .sort()
          .map((file) => [file, hash(readFileSync(join(assets, file)))])
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
    expect(build('1.2.4')).toEqual(build('1.2.3'))
  })
})
