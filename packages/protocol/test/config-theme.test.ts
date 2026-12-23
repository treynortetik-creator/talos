import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import { AgentConfig, STOCK_THEMES } from '../src/index.ts'

const parse = (extra: Record<string, unknown>) => AgentConfig.parse({ ...defaultConfig, ...extra })

describe('config theme', () => {
  for (const junk of ['neon', '', 'PAPER', 7, null, {}, ['paper'], '../paper'])
    it(`reads ${JSON.stringify(junk)} as absent instead of failing the whole config`, () => {
      const c = parse({ theme: junk })
      expect(c.theme).toBeUndefined()
      expect(c.agent.name).toBe('Talos')
    })
})

describe('config theme: a custom theme block (K9c)', () => {
  const dusk = { ...structuredClone(STOCK_THEMES[1]), name: 'dusk' }
  it('an older bridge schema (theme is a stock id only) ignores a custom theme block and keeps the rest', () => {
    const old = AgentConfig.extend({ theme: z.enum(['talos', 'paper', 'hearth']).optional().catch(undefined) })
    const c = old.parse({ ...defaultConfig, theme: dusk })
    expect(c.theme).toBeUndefined()
    expect(c.agent.name).toBe('Talos')
  })
})
