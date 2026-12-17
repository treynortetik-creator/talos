// A typed `/model <x>` (an SDK Main has no mod, and a tmux Main whose mod is offline is typed into) changes the model, and an
// SDK Main saves it across restarts. The owner's model list (`session_models`) bounds it as it does on a mod Main, where
// planPaletteRun's `model` case answers: the grammar first, then the list, with the same words.
import { ModelValue } from './config.ts'
import type { ErrorCodeT } from './errors.ts'

/** The refusal for a typed `/model <x>` that is malformed or not offered; undefined for anything else (a bare `/model` too). */
export function typedModelRefusal(
  source: string,
  command: string | undefined,
  args: string | undefined,
  allowedModels: readonly string[],
): { ok: false; code: ErrorCodeT; message: string } | undefined {
  const model = source === 'builtin' && command === 'model' ? (args ?? '').trim() : ''
  if (model === '') return undefined
  if (!ModelValue.safeParse(model).success) return { ok: false, code: 'args_invalid', message: 'Pick a model.' }
  if (!allowedModels.includes(model))
    return { ok: false, code: 'model_not_allowed', message: 'That model is not in your model list.' }
  return undefined
}
