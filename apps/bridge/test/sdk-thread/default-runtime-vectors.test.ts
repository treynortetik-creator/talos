// The shared sdk_default vectors (apps/desktop/Tests/Fixtures/sdk-handoff/default-runtime.json), run against the bridge's rule. The Mac's twin
// (SdkDefault.swift, SdkDefaultTests.swift) reads the same file: a change to the rule moves both or one of them fails.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { configuredRuntime, effectiveRuntime, readSdkDefault } from '../../src/sdk-thread/default-runtime.ts'

type Thread = { id: string; runtime?: unknown; session_opts?: unknown }
const fx = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../../../desktop/Tests/Fixtures/sdk-handoff/default-runtime.json'),
    'utf8',
  ),
) as {
  runtime: { name: string; on: boolean; thread: Thread; want: string }[]
  desktop: { name: string; text: string | null; want: boolean }[]
  config: { name: string; on: boolean; threads: Thread[]; want: Record<string, string> }[]
}

const homes: string[] = []
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})

describe('the shared sdk_default vectors', () => {
  it('has the cases', () => {
    expect(fx.runtime.length).toBeGreaterThanOrEqual(15)
    expect(fx.desktop.length).toBeGreaterThanOrEqual(10)
    expect(fx.config.length).toBeGreaterThanOrEqual(2)
  })
  for (const c of fx.runtime)
    it(`runtime: ${c.name}`, () => {
      expect(effectiveRuntime({}, c.thread, c.on)).toBe(c.want as 'sdk' | 'cli')
    })
  for (const c of fx.desktop)
    it(`desktop.json: ${c.name}`, () => {
      const dir = mkdtempSync(join(tmpdir(), 'talos-sdkdefault-'))
      homes.push(dir)
      const file = join(dir, 'desktop.json')
      if (c.text !== null) writeFileSync(file, c.text)
      expect(readSdkDefault({ sdk_default: true }, file)).toBe(c.want)
    })
  for (const c of fx.config)
    it(`config: ${c.name}`, () => {
      const config = { dedicated: { enabled: true }, default_thread: 'general', threads: c.threads } as never
      // every thread of the case is compared: a shared, system or archived thread must come out cli whatever the switch says
      expect(c.threads.map((t) => t.id).sort()).toEqual(Object.keys(c.want).sort())
      for (const t of c.threads) expect(configuredRuntime(config, t, c.on), t.id).toBe(c.want[t.id] as 'sdk' | 'cli')
    })
})
