// The shared sdk_default vectors (apps/desktop/Tests/Fixtures/sdk-handoff/default-runtime.json), run against the bridge's rule. The Mac's twin
// (SdkDefault.swift, SdkDefaultTests.swift) reads the same file: a change to the rule moves both or one of them fails.
import { describe, expect, it } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import fx from '../../../desktop/Tests/Fixtures/sdk-handoff/default-runtime.json' with { type: 'json' }
import { writeJsonAtomic } from '../../src/fsutil.ts'
import { configuredRuntime, effectiveRuntime, readSdkDefault } from '../../src/sdk-thread/default-runtime.ts'
import { readSupervisorConfig } from '../../src/supervisor/main-config.ts'
import { testTempDir } from '../temp-dirs.ts'

describe('the shared sdk_default vectors', () => {
  for (const c of fx.runtime)
    it(`runtime: ${c.name}`, () => {
      expect(effectiveRuntime({}, c.thread, c.on)).toBe(c.want as 'sdk' | 'cli')
    })
  for (const c of fx.desktop)
    it(`desktop.json: ${c.name}`, () => {
      const file = join(testTempDir('talos-sdkdefault-'), 'desktop.json')
      if (c.text !== null) writeFileSync(file, c.text)
      expect(readSdkDefault({ sdk_default: true }, file)).toBe(c.want)
    })
  for (const c of fx.config)
    it(`config: ${c.name}`, () => {
      const config = { dedicated: { enabled: true }, default_thread: 'general', threads: c.threads } as never
      // every thread of the case is compared: a shared, system or archived thread must come out cli whatever the switch says
      expect(c.threads.map((t) => t.id).sort()).toEqual(Object.keys(c.want).sort())
      for (const t of c.threads)
        expect(configuredRuntime(config, t, c.on), t.id).toBe((c.want as Record<string, 'sdk' | 'cli'>)[t.id])
    })
  it('only a real opt-in lets a dedicated lead inherit SDK or a shared lead use SDK Main', () => {
    const home = testTempDir('lead-')
    const lead = { id: 'trip', kind: 'fixed', session: 'dedicated', session_opts: { fleet_lead: true } }
    for (const sdk_fleet_leads of [undefined, false, 'true', 1, true]) {
      const cfg = { dedicated: { enabled: true }, default_thread: 'general', threads: [lead], sdk_fleet_leads }
      const want = sdk_fleet_leads === true ? 'sdk' : 'cli'
      expect(configuredRuntime(cfg as never, lead, true)).toBe(want)
      expect(effectiveRuntime(cfg, lead, false)).toBe('cli')
      for (const workers of [true, false]) {
        writeJsonAtomic(join(home, 'supervisor.json'), { agent_dir: home, workers, main: { runtime: 'sdk' } })
        writeJsonAtomic(join(home, 'config.json'), workers ? { ...cfg, default_thread: lead.id } : cfg)
        const result = readSupervisorConfig(home, home)
        expect(result).toMatchObject({ runtime: want })
        expect('sdkRefusedForFleetLead' in result).toBe(want === 'cli')
      }
    }
  })
})
