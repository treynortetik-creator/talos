// `/model <x>` and `/effort <level>` for a session whose settings the host keeps (SDK Main). Typed into the stream the CLI would change the
// live session and say so, but the host's saved launch settings would still hold the old value: the next start (or the host's own
// model-change check) would undo it. So the host changes both: the live session and the saved settings, together. A value that does
// not pass the protocol's checks is refused here and never reaches either.
import { DOCUMENTED_EFFORTS, ModelValue } from '@talos-app/protocol'
import type { SlashAnswer } from './slash.ts'

/** What a host does for a session setting: the live change and the saved one. `null` puts the setting back to the default. */
export interface SlashSettings {
  setModel(model: string | null): Promise<void>
  setEffort(level: string | null): Promise<void>
  /** The model Main starts with next time (the saved one), or null for the default. */
  savedModel(): string | null
  /** The model the live session runs now: the one last set, else the one the CLI reported when it started; undefined when it runs the default and none was reported. */
  liveModel(): string | undefined
}

const WORDS = {
  badModel: 'Pick a model, such as /model sonnet.',
  badEffort: `Pick an effort level: ${DOCUMENTED_EFFORTS.join(', ')} or auto.`,
  model: (m: string) => `Set model to ${m}. It stays set across restarts.`,
  modelDefault: 'Set model to the default. Nothing is saved: a restart resumes with the model this session last used.',
  effort: (l: string) => `Set effort to ${l}. It stays set across restarts.`,
  effortAuto: 'Set effort to automatic. It stays set across restarts.',
  modelKept: (m: string) => `Model: ${m}. Main keeps it after a restart.`,
  modelDiffers: (live: string, saved: string) => `Model now: ${live}. Saved for the next start: ${saved}.`,
  modelNothingSaved: (live: string | null) =>
    `Model now: ${live ?? 'the default'}. Nothing is saved: a restart resumes with the model this session last used.`,
  modelUnread: (live: string | null) =>
    `Model now: ${live ?? 'the default'}. Couldn't read the saved model, so what the next start uses is not known.`,
  failed: (what: string) => `Couldn't change the ${what}. Nothing was saved.`,
}

/** The answer to `/model <x>` or `/effort <x>` (x is not empty): done and saved, or refused in words. */
export async function answerSetting(
  settings: SlashSettings,
  name: 'model' | 'effort',
  args: string,
): Promise<SlashAnswer> {
  if (name === 'model') {
    if (!ModelValue.safeParse(args).success) return { ok: false, text: WORDS.badModel }
    const asDefault = args === 'default'
    try {
      await settings.setModel(asDefault ? null : args)
    } catch {
      return { ok: false, text: WORDS.failed('model') }
    }
    return { ok: true, text: asDefault ? WORDS.modelDefault : WORDS.model(args) }
  }
  const auto = args === 'auto'
  if (!auto && !(DOCUMENTED_EFFORTS as readonly string[]).includes(args)) return { ok: false, text: WORDS.badEffort }
  try {
    await settings.setEffort(auto ? null : args)
  } catch {
    return { ok: false, text: WORDS.failed('effort') }
  }
  return { ok: true, text: auto ? WORDS.effortAuto : WORDS.effort(args) }
}

/** The answer to a bare `/model` on a host that keeps the model: the model running now and the saved one Main restarts with (the CLI's own text calls it this session only). */
export function answerModelNow(settings: SlashSettings): SlashAnswer {
  const live = settings.liveModel() ?? null
  let saved: string | null
  try {
    saved = settings.savedModel()
  } catch {
    return { ok: true, text: WORDS.modelUnread(live) }
  }
  if (!saved) return { ok: true, text: WORDS.modelNothingSaved(live) }
  return { ok: true, text: live === null || live === saved ? WORDS.modelKept(saved) : WORDS.modelDiffers(live, saved) }
}
