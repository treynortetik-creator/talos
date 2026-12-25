// gate-reads: kit/scripts/_test-env.sh kit/scripts/test-install.sh scripts/install-*.sh
// talos_copy_kit (kit/scripts/_test-env.sh): the copy of a kit folder that the install self-test edits. It must not follow a link
// that leads out of the folder (an owner's vault would be copied into temp during the 1.x gate), and a shipped kit's own scripts/
// link into the release must become a real folder, so that a file removed from the copy is never the release's.
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { REPO, refusingPath } from './root-install-harness.ts'

const made: string[] = []
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'talos-copy-kit-'))
  made.push(d)
  return d
}
function copy(src: string, dest: string) {
  const r = spawnSync(
    'bash',
    ['-c', `. "${join(REPO, 'kit', 'scripts', '_test-env.sh')}"; talos_copy_kit "$1" "$2"`, 'x', src, dest],
    { encoding: 'utf8', env: { PATH: refusingPath(), HOME: tmpdir() } },
  )
  expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
}
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [e.name]))

describe('talos_copy_kit', () => {
  it('a link that leads out of the folder is copied as a link, never followed', () => {
    const root = tmp()
    const outside = join(root, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'secret-note.txt'), 'private')
    const kit = join(root, 'kit')
    mkdirSync(join(kit, 'scripts'), { recursive: true })
    writeFileSync(join(kit, 'scripts', 'a.sh'), 'x')
    symlinkSync(outside, join(kit, 'vault'))
    copy(kit, join(root, 'copy'))
    expect(lstatSync(join(root, 'copy', 'vault')).isSymbolicLink()).toBe(true)
    expect(files(join(root, 'copy', 'scripts'))).toEqual(['a.sh'])
    // nothing from the outside folder was copied into the copy
    expect(readdirSync(join(root, 'copy')).filter((n) => n === 'secret-note.txt')).toEqual([])
    expect(existsSync(join(root, 'copy', 'secret-note.txt'))).toBe(false)
  })
})
