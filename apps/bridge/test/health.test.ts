import { expect, test } from 'bun:test'
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HealthMonitor } from '../src/health/monitor.ts'
import { tempHome } from './helpers.ts'

/** A monitor on a home of its own: `build()` is the beat, with no bridge and no poll to wait for. */
function monitor(free: () => number | null = () => null, home = tempHome()) {
  const ctx = {
    clock: { now: () => Date.now(), setTimeout: () => 0, clearTimeout: () => {} },
    paths: { home },
    env: { home },
    mod: { live: false },
    store: { kvGet: () => null, kvSet: () => {}, db: {} },
    search: { available: true },
  }
  mkdirSync(join(home, 'run'), { recursive: true })
  return {
    beat: () => new HealthMonitor(ctx as never, { connected: () => true, freeBytes: free }).build(),
    put(name: string, text: string, ageMs = 0) {
      const f = join(home, 'run', name)
      writeFileSync(f, text)
      const at = (Date.now() - ageMs) / 1000
      utimesSync(f, at, at)
    },
  }
}

test('only a fresh, recognized plan reaches the health report', () => {
  const m = monitor()
  const account = (o: unknown, ageMs = 0) => {
    m.put('main-account', typeof o === 'string' ? o : JSON.stringify(o), ageMs)
    return m.beat().account
  }
  const label = 'Claude Max Subscription'
  expect(m.beat().account).toBeUndefined() // no file: CLI Main
  expect(account({ plan_label: label, problem_code: null })?.plan_label).toBe(label)
  const evil = 'visit https://evil.example.com'
  expect(account({ plan_label: evil, problem: evil, problem_code: evil })).toEqual({ plan_label: null, problem: null })
  expect(account('not json')).toBeUndefined()
  expect(account({ plan_label: label, problem_code: null }, 8 * 24 * 3600_000)).toBeUndefined()
})

test('Main state for the sign-in banner: one word while the file is fresh, never the screen line behind it', () => {
  const m = monitor()
  const main = (text: string, ageMs = 0) => {
    m.put('main-state', text, ageMs)
    return m.beat().main
  }
  expect(m.beat().main).toBeUndefined()
  expect(main('main=signin\n')).toBe('signin')
  expect(main('main=waiting:unknown\nsome screen text\n')).toBe('waiting')
  expect(main('main=running\napi=unreachable\n')).toBe('api_unreachable') // #1786
  expect(main('main=signin\n', 20_000), 'left behind by a supervisor that stopped').toBeUndefined()
  expect(main('main=signin\n', -60_000), 'ahead of the clock').toBeUndefined()
  expect(main(`main=signin\n${'x'.repeat(2000)}\n`), 'not the file of the supervisor').toBeUndefined()
})

test('the health report contains no home path', () => {
  const home = tempHome()
  const text = JSON.stringify(monitor(() => 123, home).beat())
  expect(text).not.toContain(home)
})
