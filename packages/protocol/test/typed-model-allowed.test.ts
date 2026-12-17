// A typed `/model <x>` (an SDK Main has no mod) is bounded by the owner's model list, as on a mod Main.
import { describe, expect, it } from 'vitest'
import { checkSessionControl, effectiveModelList } from '../src/session.ts'
import { typedModelRefusal } from '../src/typed-model.ts'

const check = (args: string | undefined, configured: string[]) =>
  checkSessionControl(
    {
      action: 'type_command',
      ts: new Date().toISOString(),
      command: 'model',
      source: 'builtin',
      ...(args === undefined ? {} : { args }),
    },
    {
      now: Date.now(),
      state: undefined,
      inventory: undefined,
      allowedModels: effectiveModelList(configured, undefined),
    },
  )

describe('type_command /model', () => {
  it('refuses a model outside the list, credit models included', () => {
    for (const m of ['claude-fable-5-2', 'best', 'opus'])
      expect(check(m, ['sonnet', 'haiku'])).toMatchObject({ ok: false, code: 'model_not_allowed' })
  })
  it('allows a listed model, and a bare /model', () => {
    expect(check('sonnet', ['sonnet', 'haiku'])).toEqual({ ok: true })
    expect(check(' sonnet ', ['sonnet'])).toEqual({ ok: true })
    expect(check(undefined, ['sonnet'])).toEqual({ ok: true })
  })
  it('answers a malformed value with the grammar words, as the mod path does', () => {
    expect(check('x y', ['sonnet'])).toMatchObject({ ok: false, code: 'args_invalid', message: 'Pick a model.' })
    expect(check('../../', ['sonnet'])).toMatchObject({ ok: false, code: 'args_invalid' })
  })
  it('default is allowed only while it is in the list', () => {
    expect(check('default', ['default', 'sonnet'])).toEqual({ ok: true })
    expect(check('default', ['sonnet'])).toMatchObject({ ok: false, code: 'model_not_allowed' })
  })
  it('leaves other commands and other sources to the rest of the check', () => {
    expect(typedModelRefusal('builtin', 'effort', 'high', ['sonnet'])).toBeUndefined()
    expect(typedModelRefusal('plugin', 'model', 'opus', ['sonnet'])).toBeUndefined()
    expect(typedModelRefusal('builtin', 'model', '  ', ['sonnet'])).toBeUndefined()
  })
})
