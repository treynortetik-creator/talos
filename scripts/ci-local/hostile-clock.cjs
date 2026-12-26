// The hostile nightly's clock shift (docs/CI-MACHINES.md, "The hostile nightly"): preloaded into every Node process
// (NODE_OPTIONS=--require) and every bun process (BUN_OPTIONS=--preload) of a hostile run, it moves the wall clock that
// JavaScript reads, Date.now() and `new Date()`, by TALOS_HOSTILE_CLOCK_MS milliseconds. Only that: timers, performance.now()
// and process.hrtime are untouched, so timeouts and measured durations behave as before. File times move with it, as the
// same process sees them: what `fs` stat calls report is shifted and what utimes writes is shifted back, so a fresh file is
// fresh by Date.now() too. The disk, Swift, the shell's `date` and `find` are not shifted (nor are Bun.file().lastModified
// and Bun.file().stat()). Without the variable (or with 0, or a value that is not a whole number) it does nothing.
'use strict'

const raw = process.env.TALOS_HOSTILE_CLOCK_MS
const off = /^-?\d{1,15}$/.test(raw ?? '') ? Number(raw) : 0
if (off !== 0 && !globalThis.__talosHostileClockMs) {
  const RealDate = Date
  const now = () => RealDate.now() + off
  // Called as a function, Date() gives the time as a string; with `new` and no argument, a Date of now. Anything else (a
  // given time, or a subclass's super()) is the real Date's own.
  const ShiftedDate = function (...args) {
    if (!new.target) return new RealDate(now()).toString()
    return Reflect.construct(RealDate, args.length === 0 ? [now()] : args, new.target)
  }
  ShiftedDate.prototype = RealDate.prototype // instanceof Date and every method stay the real ones
  RealDate.prototype.constructor = ShiftedDate // so new Date().constructor === Date, as before
  Object.setPrototypeOf(ShiftedDate, RealDate) // Date.UTC and Date.parse
  Object.defineProperty(ShiftedDate, 'name', { value: 'Date' })
  Object.defineProperty(ShiftedDate, 'length', { value: 7 })
  ShiftedDate.now = now
  globalThis.Date = ShiftedDate
  globalThis.__talosHostileClockMs = off
  shiftFileTimes(RealDate)
}

function shiftFileTimes(RealDate) {
  const fs = require('node:fs')
  const stats = (s) => {
    if (!s) return s // statSync with throwIfNoEntry: false
    const big = typeof s.mtimeMs === 'bigint'
    for (const k of ['atime', 'mtime', 'ctime', 'birthtime']) {
      s[`${k}Ms`] += big ? BigInt(off) : off
      if (big) s[`${k}Ns`] += BigInt(off) * 1000000n
      // the Date beside it is a getter that may not follow the number
      Object.defineProperty(s, k, {
        value: new RealDate(Number(s[`${k}Ms`])),
        writable: true,
        enumerable: true,
        configurable: true,
      })
    }
    return s
  }
  // a time given to utimes, as the disk should have it; a negative number means "now" to Node, so it stays one
  const back = (t) => {
    if (t instanceof RealDate) return new RealDate(t.getTime() - off)
    const s = typeof t === 'number' || (typeof t === 'string' && t.trim() !== '') ? Number(t) : NaN
    if (!(s >= 0)) return t
    // seconds in, seconds out: a Date would drop the fraction of a millisecond a stat gave. Before 1970 it has to be a Date.
    const disk = (s * 1000 - off) / 1000
    return disk >= 0 ? disk : new RealDate(disk * 1000)
  }
  const patch = (on, names, make) => {
    for (const name of names) {
      const real = on[name]
      if (typeof real === 'function')
        on[name] = Object.defineProperties(make(real), Object.getOwnPropertyDescriptors(real))
    }
  }
  const sync = (real) =>
    function (...args) {
      return stats(real.apply(this, args))
    }
  const promised = (real) =>
    function (...args) {
      return real.apply(this, args).then(stats)
    }
  const callback = (real) =>
    function (...args) {
      const done = args.pop()
      if (typeof done !== 'function') return real.apply(this, [...args, done])
      return real.apply(this, [...args, (error, s) => done(error, error ? s : stats(s))])
    }
  // (path or fd, atime, mtime, ...) on fs; (atime, mtime) on a FileHandle
  const writes = (first) => (real) =>
    function (...args) {
      for (const i of [first, first + 1]) args[i] = back(args[i])
      return real.apply(this, args)
    }
  patch(fs, ['statSync', 'lstatSync', 'fstatSync'], sync)
  patch(fs, ['stat', 'lstat', 'fstat'], callback)
  patch(fs, ['utimesSync', 'lutimesSync', 'futimesSync', 'utimes', 'lutimes', 'futimes'], writes(1))
  patch(fs.promises, ['stat', 'lstat'], promised)
  patch(fs.promises, ['utimes', 'lutimes'], writes(1))
  // FileHandle's class is not exported: its prototype is taken from a handle, which is asynchronous. A preload runs no await,
  // so the open is wrapped and the first handle patches the prototype.
  let handles = false
  patch(
    fs.promises,
    ['open'],
    (real) =>
      async function (...args) {
        const handle = await real.apply(this, args)
        if (!handles) {
          handles = true
          const proto = Object.getPrototypeOf(handle)
          patch(proto, ['stat'], promised)
          patch(proto, ['utimes'], writes(0))
        }
        return handle
      },
  )
  // so `import { statSync } from 'node:fs'` is the patched one too. In bun, syncBuiltinESMExports does not reach names a
  // module imported before this ran (a bunfig preload does), and a module mock does.
  if (process.versions.bun) {
    const { mock } = require('bun:test')
    mock.module('node:fs', () => ({ ...fs, default: fs }))
    mock.module('node:fs/promises', () => ({ ...fs.promises, default: fs.promises }))
  } else require('node:module').syncBuiltinESMExports()
}
