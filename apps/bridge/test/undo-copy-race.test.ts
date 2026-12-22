// The swap race on a copy point (#2111): a turn that keeps running while the bridge copies its folder swaps folder/x between
// a plain file and a hard link to a file outside, over and over. The outside file's bytes must never reach the undo store,
// not even for a moment (a .part folder is part of the store the turn can read), and a point may leave the swapped name out.
import { afterAll, expect, test } from 'bun:test'
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { snapshotFolder } from '../src/undo/snapshot.ts'

/** Swaps two names for `secs` seconds with renameat2(RENAME_EXCHANGE) (macOS: renamex_np with RENAME_SWAP), the one call that has no moment with a name missing. */
const FLIP = [
  'import ctypes, os, sys, time',
  'libc = ctypes.CDLL(None, use_errno=True)',
  'a, b, secs = sys.argv[1].encode(), sys.argv[2].encode(), float(sys.argv[3])',
  'hold = sys.argv[4] if len(sys.argv) > 4 else ""',
  'end = time.time() + secs',
  'n = 0',
  'while time.time() < end:',
  '    if (libc.renamex_np(a, b, 2) if sys.platform == "darwin" else libc.renameat2(-100, a, -100, b, 2)) != 0: sys.exit(3)',
  // A rename moves the change time, which the copy checks (#2118): while the names swap, hardly any plain file is ever copied.
  // So the test can ask for a hold: after an even count the plain file is back under its name, and it stays until the ask is gone.
  '    n += 1',
  '    if hold and n % 2 == 0 and os.path.exists(hold):',
  '        open(hold + ".on", "w").close()',
  '        while os.path.exists(hold) and time.time() < end: time.sleep(0.001)',
  '    time.sleep(0.0005)',
].join('\n')

const root = mkdtempSync(join(tmpdir(), 'talos-undo-race-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const base = realpathSync(root)
const SECRET = 'RACE-SECRET-bytes-5d2e88-never-in-the-undo-store'

/** Whether this machine can swap two names in one step (Linux with python3): the race cannot be built without it. */
const canSwap = (() => {
  mkdirSync(join(base, 'probe'))
  writeFileSync(join(base, 'probe/a'), '')
  writeFileSync(join(base, 'probe/b'), '')
  const r = spawnSync('python3', ['-c', FLIP, join(base, 'probe/a'), join(base, 'probe/b'), '0.05'])
  return r.status === 0
})()

/** Whether any file under `dir` holds `text`: a copy in the middle of being written counts, a vanished name does not. */
function holds(dir: string, text: string): boolean {
  let names: import('node:fs').Dirent[]
  try {
    names = readdirSync(dir, { withFileTypes: true })
  } catch {
    return false
  }
  for (const e of names) {
    const p = join(dir, e.name)
    try {
      if (e.isDirectory() ? holds(p, text) : e.isFile() && readFileSync(p).includes(text)) return true
    } catch {
      // gone while looked at
    }
  }
  return false
}

// skip: needs renameat2 (Linux) and python3 to swap two names in one step; without it the race cannot be built
test.skipIf(!canSwap)(
  'a name swapped between a plain file and a link to an outside file while points are taken: the outside bytes are never in the store',
  async () => {
    const dir = join(base, 'race')
    const folder = join(dir, 'folder')
    const undoDir = join(dir, 'undo')
    mkdirSync(folder, { recursive: true })
    mkdirSync(join(dir, 'outside'))
    mkdirSync(join(dir, 'stage'))
    writeFileSync(join(dir, 'outside/key'), SECRET, { mode: 0o600 })
    linkSync(join(dir, 'outside/key'), join(dir, 'stage/alt'))
    writeFileSync(join(folder, 'x'), 'decoy decoy decoy\n')
    for (let i = 0; i < 200; i++) writeFileSync(join(folder, `filler-${i}.txt`), `filler ${i}\n`)
    const secs = t(10_000) / 1000
    const hold = join(dir, 'hold')
    const flipper: ChildProcess = spawn('python3', [
      '-c',
      FLIP,
      join(folder, 'x'),
      join(dir, 'stage/alt'),
      String(secs + 2),
      hold,
    ])
    const flipped = new Promise<void>((r) => flipper.on('exit', () => r()))
    const end = Date.now() + secs * 1000
    let watching = true
    let seenDuring = 0
    const watcher = (async () => {
      while (watching) {
        if (holds(undoDir, SECRET)) seenDuring++
        await new Promise((r) => setTimeout(r, 5))
      }
    })()
    let tried = 0
    let ready = 0
    let withX = 0
    let heldAfter = 0
    try {
      while (Date.now() < end) {
        // every fourth point is taken while the plain file holds still, so the copy of it never rests on luck; the others race
        const still = tried % 4 === 1
        if (still) {
          writeFileSync(hold, '')
          while (!existsSync(`${hold}.on`) && Date.now() < end) await new Promise((r) => setTimeout(r, 1))
        }
        const s = await snapshotFolder({ folder, thread: 'main', turn: 'm_1', fresh: true, undoDir })
        tried++
        if (still) for (const f of [hold, `${hold}.on`]) rmSync(f, { force: true })
        if (s.state !== 'ready' || s.kind !== 'copy') continue
        ready++
        if (readdirSync(s.path).includes('x')) withX++
        if (holds(s.path, SECRET)) heldAfter++
        rmSync(join(s.path, '..'), { recursive: true, force: true }) // the store stays small; each point was looked at whole
      }
    } finally {
      watching = false
      await watcher
      flipper.kill()
      await flipped
    }
    if (process.env.RACE_VERBOSE) console.info(JSON.stringify({ tried, ready, withX, seenDuring, heldAfter }))
    expect(tried).toBeGreaterThan(3)
    expect(ready).toBeGreaterThan(0)
    expect(withX).toBeGreaterThan(0) // the decoy was copied when it was the plain file: the race was live
    expect({ seenDuring, heldAfter, storeAfter: holds(undoDir, SECRET) }).toEqual({
      seenDuring: 0,
      heldAfter: 0,
      storeAfter: false,
    })
  },
  t(60_000),
)
