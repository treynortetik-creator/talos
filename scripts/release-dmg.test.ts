// gate-reads: apps/desktop/scripts/make-dmg.sh apps/desktop/scripts/release-app.sh apps/desktop/Resources/dmg/dmg-background.svg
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
import { afterEach, expect, it } from 'vitest'
import { ROOT } from './size-report.ts'

const SCRIPT = join(ROOT, 'apps/desktop/scripts/make-dmg.sh')
const VOLUME = 'Talos 1.2.3 Installer'
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const LOG = 'echo "$(basename "$0") $*" >> "$W/calls.log"\n'
const STUBS: Record<string, string> = {
  plutil: '[ ! -f "$W/plutil-fails" ] || exit 1; echo 1.2.3',
  ditto: '[ ! -f "$W/ditto-fails" ] || exit 1; cp -R "$1" "$2"',
  sips: `[ ! -f "$W/sips-fails" ] || exit 1; echo png > "\${@: -1}"`,
  tiffutil: `[ ! -f "$W/tiffutil-fails" ] || exit 1; echo tiff > "\${@: -1}"`,
  codesign: '[ ! -f "$W/codesign-fails" ]',
  // the layout: Finder writes its .DS_Store into the mounted volume
  osascript: `[ ! -f "$W/finder-refuses" ] || exit 1
if [ "$1" = - ]; then cat > "$W/layout.applescript"; echo layout > "$W/Volumes/$2/.DS_Store"; fi`,
  hdiutil: `cmd="$1"; shift
[ "$cmd" != "$(cat "$W/hdiutil-fails" 2>/dev/null)" ] || exit 1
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
  writeFileSync(join(W, 'calls.log'), '')
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(W, 'bin', name), `#!/bin/bash\n${LOG}${body}\n`)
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
    run,
    make: () => run(join(W, 'Talos.app'), out, 'Developer ID Application: Example (ABCDE12345)'),
    calls: () => readFileSync(join(W, 'calls.log'), 'utf8'),
  }
}

it('makes a signed image holding Talos, a link to Applications and the drag picture, laid out side by side', () => {
  const w = world()
  const r = w.make()
  expect(r.status, r.stderr).toBe(0)
  expect(existsSync(w.out)).toBe(true)
  const vol = join(w.W, 'Volumes', VOLUME)
  expect(readFileSync(join(vol, 'Talos.app/Contents/Info.plist'), 'utf8')).toBe('the stapled app\n')
  expect(readlinkSync(join(vol, 'Applications'))).toBe('/Applications')
  expect(existsSync(join(vol, '.background/background.tiff'))).toBe(true)
  const layout = readFileSync(join(w.W, 'layout.applescript'), 'utf8')
  expect(layout).toContain('set position of item "Talos.app" to {166, 214}')
  expect(layout).toContain('set position of item "Applications" to {474, 214}')
  expect(layout).toContain('set icon size of theOptions to 120')
  const calls = w.calls()
  expect(calls).toMatch(/hdiutil convert .* -format UDZO /)
  expect(calls).toContain(`codesign --force --sign Developer ID Application: Example (ABCDE12345) --timestamp ${w.out}`)
  // the finished image was opened read-only and looked at, after it was signed
  expect(calls.indexOf('-readonly')).toBeGreaterThan(calls.indexOf('codesign --force'))
})

it('leaves no image behind when Finder may not lay it out, and says what to turn on', () => {
  const w = world()
  writeFileSync(join(w.W, 'finder-refuses'), '')
  for (const r of [w.run('--check'), w.make()]) {
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('System Settings, Privacy & Security, Automation')
  }
  expect(existsSync(w.out)).toBe(false)
})

it('leaves no image behind when the app or the image does not verify', () => {
  const w = world()
  writeFileSync(join(w.W, 'codesign-fails'), '')
  expect(w.make().status).toBe(1)
  expect(existsSync(w.out)).toBe(false)
})

it.each([
  ['plutil', '', /could not read the app's version/],
  ['ditto', '', /could not copy Talos into the image/],
  ['sips', '', /could not draw the window's picture/],
  ['tiffutil', '', /could not put the two sizes/],
  ['hdiutil', 'create', /hdiutil could not make the image/],
  ['hdiutil', 'attach', /hdiutil could not open the image/],
  ['hdiutil', 'convert', /hdiutil could not compress the image/],
  ['codesign', '', /codesign could not sign the image/],
])('says which step failed, and leaves no image: %s %s', (tool, verb, why) => {
  const w = world()
  writeFileSync(join(w.W, `${tool}-fails`), verb)
  const r = w.make()
  expect(r.status).toBe(1)
  expect(r.stderr).toMatch(/^make-dmg: /m)
  expect(r.stderr).toMatch(why)
  expect(existsSync(w.out)).toBe(false)
})

it('the release puts the app into the image only once Apple has approved it, and has the image approved too', () => {
  const s = readFileSync(join(ROOT, 'apps/desktop/scripts/release-app.sh'), 'utf8')
  const at = (needle: string) => {
    expect(s, needle).toContain(needle)
    return s.indexOf(needle)
  }
  expect(at('make-dmg.sh" --check')).toBeLessThan(at('bash "$HERE/scripts/build-app.sh"'))
  expect(at('stapler staple "$APP"')).toBeLessThan(at('make-dmg.sh" "$APP" "$DMG" "$ID"'))
  expect(at('make-dmg.sh" "$APP" "$DMG" "$ID"')).toBeLessThan(at('notarize "$DMG"'))
  expect(at('notarize "$DMG"')).toBeLessThan(at('stapler staple "$DMG"'))
})
