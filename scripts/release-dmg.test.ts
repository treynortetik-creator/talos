// gate-reads: apps/desktop/scripts/make-dmg.sh
// The disk image a new Mac user opens (apps/desktop/scripts/make-dmg.sh), run for real with stand-ins for the Mac's own tools: the
// stand-in hdiutil keeps an "image" as a folder, so what ends up inside it can be read back. Nothing is mounted or signed here.
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { ROOT } from './size-report.ts'

const SCRIPT = join(ROOT, 'apps/desktop/scripts/make-dmg.sh')
const VOLUME = 'Talos 1.2.3 Installer'
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const STUBS: Record<string, string> = {
  plutil: 'echo 1.2.3',
  ditto: 'cp -R "$1" "$2"',
  sips: `echo png > "\${@: -1}"`,
  tiffutil: `echo tiff > "\${@: -1}"`,
  sync: 'exit 0',
  codesign: `case "$1" in
    --force) [ "$3" = "Developer ID Application: Example (ABCDE12345)" ] && [ "\${@: -1}" = "$W/Talos-1.2.3-universal.dmg" ] && touch "$W/signed" ;;
    --verify) [ -f "$W/signed" ] && [ ! -f "$W/invalid" ] ;;
  esac`,
  osascript: 'if [ "$1" = - ]; then cat >/dev/null; echo layout > "$W/Volumes/$2/.DS_Store"; else echo true; fi',
  hdiutil: `cmd="$1"; shift
case "$cmd" in
  create)
    while [ $# -gt 1 ]; do case "$1" in -srcfolder) src="$2" ;; -volname) vol="$2" ;; esac; shift; done
    mkdir -p "$W/Volumes"; cp -R "$src" "$W/Volumes/$vol"; echo rw > "$1" ;;
  attach)
    mp=""; while [ $# -gt 0 ]; do [ "$1" = -mountpoint ] && mp="$2"; shift; done
    if [ -n "$mp" ]; then rmdir "$mp"; cp -R "$W/Volumes/${VOLUME}" "$mp"
    else printf '/dev/disk9\\tGUID_partition_scheme\\t\\n/dev/disk9s1\\tApple_HFS\\t%s\\n' "$W/Volumes/${VOLUME}"; fi ;;
  convert) echo image > "\${@: -1}" ;;
esac`,
}

function world() {
  const W = mkdtempSync(join(tmpdir(), 'talos-dmg-'))
  dirs.push(W)
  mkdirSync(join(W, 'bin'))
  mkdirSync(join(W, 'Talos.app/Contents'), { recursive: true })
  writeFileSync(join(W, 'Talos.app/Contents/Info.plist'), 'the stapled app\n')
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(W, 'bin', name), `#!/bin/bash\n${body}\n`)
    chmodSync(join(W, 'bin', name), 0o755)
  }
  const out = join(W, 'Talos-1.2.3-universal.dmg')
  const run = (...args: string[]) =>
    spawnSync('bash', [SCRIPT, ...args], {
      encoding: 'utf8',
      env: { PATH: `${join(W, 'bin')}:${process.env.PATH ?? ''}`, HOME: W, TMPDIR: W, W },
    })
  return {
    W,
    out,
    make: () => run(join(W, 'Talos.app'), out, 'Developer ID Application: Example (ABCDE12345)'),
  }
}

it('makes a signed image with Talos and an Applications link', () => {
  const w = world()
  const r = w.make()
  expect(r.status, r.stderr).toBe(0)
  expect(existsSync(w.out)).toBe(true)
  const vol = join(w.W, 'Volumes', VOLUME)
  expect(readFileSync(join(vol, 'Talos.app/Contents/Info.plist'), 'utf8')).toBe('the stapled app\n')
  expect(readlinkSync(join(vol, 'Applications'))).toBe('/Applications')
  expect(existsSync(join(w.W, 'signed'))).toBe(true)
})

it('leaves no image behind when the image signature fails verification', () => {
  const w = world()
  writeFileSync(join(w.W, 'invalid'), '')
  expect(w.make().status).toBe(1)
  expect(existsSync(w.out)).toBe(false)
})
