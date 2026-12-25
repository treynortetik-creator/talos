import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

// The release path-leak step runs the real path-leak-app-check.sh on a tiny fake .app (macOS: it needs plutil). build-app.sh --release
// stamps TalosCheckout (the clone's path) into Info.plist on purpose, so the step must pass on that and still fail on a leak anywhere else.
// skip: plutil exists on macOS only
describe.skipIf(process.platform !== 'darwin')('desktop ci.sh path-leak step: path-leak-app-check.sh', () => {
  const check = (leakFile?: string) => {
    const T = mkdtempSync(join(tmpdir(), 'plac-'))
    dirs.push(T)
    const checkout = join(T, 'clone')
    const app = join(T, 'Talos.app')
    mkdirSync(join(app, 'Contents/MacOS'), { recursive: true })
    writeFileSync(join(app, 'Contents/MacOS/Talos'), 'clean binary\n')
    writeFileSync(
      join(app, 'Contents/Info.plist'),
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleName</key><string>Talos</string></dict></plist>\n',
    )
    const plist = spawnSync('plutil', [
      '-replace',
      'TalosCheckout',
      '-string',
      checkout,
      join(app, 'Contents/Info.plist'),
    ])
    expect(plist.status, plist.stderr?.toString()).toBe(0)
    if (leakFile) writeFileSync(join(app, 'Contents/MacOS', leakFile), `built at ${checkout}/apps/desktop\n`)
    const run = (script: string) =>
      spawnSync('bash', [join(here, '../apps/desktop/scripts', script), app, checkout], {
        env: { PATH: process.env.PATH ?? '', HOME: T, TMPDIR: T },
        encoding: 'utf8',
      })
    return { run, T, app }
  }

  it('a stamped app (TalosCheckout set, nothing else) passes, though the bare check finds the stamp; the app itself is left alone', () => {
    const { run, app } = check()
    expect(run('path-leak-check.sh').status).toBe(1) // the bug: this is what the step would have done to every normal build
    const r = run('path-leak-app-check.sh')
    expect(r.status, r.stdout + r.stderr).toBe(0)
    const key = spawnSync('plutil', ['-extract', 'TalosCheckout', 'raw', join(app, 'Contents/Info.plist')], {
      encoding: 'utf8',
    })
    expect(key.status).toBe(0) // the stamp is still in the real app: only the copy lost it
  })

  it('a real leak in any other file fails it, and the temp copy is removed', () => {
    const { run, T } = check('Talos-extra')
    const r = run('path-leak-app-check.sh')
    expect(r.status, r.stdout + r.stderr).toBe(1)
    expect(readdirSync(T).filter((n) => n.startsWith('talos-path-leak-'))).toEqual([])
  })
})
