// `/model x` and `/effort x` for Main (sdk-thread/slash-setting.ts has the words): the live session changes and the value is saved
// (supervisor.json `main_flags`, never the owner's `args`), so a restart keeps it and the model check in the host's tick (which restarts
// Main when the saved `--model` differs from the host's model) sees no difference: the model is read back from the saved settings with
// no wait after the write. A failed save puts the live value back; a Main that restarted meanwhile saves nothing.
import type { SdkQuery } from '../sdk-thread/port.ts'
import type { SlashSettings } from '../sdk-thread/slash-setting.ts'
import type { MainDeps } from './main-deps.ts'
import { lastFlagValue } from './worker-policy.ts'

export type MainModel = {
  /** The query the host runs now: a save for an older one is refused. */
  current: () => SdkQuery | null
  model: () => string | undefined
  /** The model the CLI reported when this session started (it can differ from the saved flag, which may be unset). */
  started?: () => string | undefined
  setModel: (model: string | undefined) => void
  /** The effort now set and saved; undefined for automatic. */
  setEffort: (level: string | undefined) => void
}

/** The model and effort Main runs with now. The host keeps one; `changed` writes it where the app reads it (the live file). */
export class MainInUse implements MainModel {
  private flag: string | undefined
  /** Dropped when `/model default` hands the choice back. */
  private reported: string | undefined
  private effort: string | undefined
  constructor(
    readonly current: MainModel['current'],
    private readonly changed: () => void,
  ) {}
  /** A session starts with these arguments. */
  start(args: readonly string[]): void {
    this.flag = lastFlagValue(args, '--model')
    this.effort = lastFlagValue(args, '--effort')
    this.reported = undefined
  }
  /** The model an init message names; anything but text is no name. */
  init(model: unknown): void {
    this.reported = typeof model === 'string' && model ? model : undefined
    this.changed()
  }
  model = () => this.flag
  started = () => this.reported
  setModel = (model: string | undefined) => {
    this.flag = model
    if (model === undefined) this.reported = undefined
    this.changed()
  }
  setEffort = (level: string | undefined) => {
    this.effort = level
    this.changed()
  }
  /** What the live file says of them; no effort when none is set (automatic). */
  live(): { model: string; effort?: string } {
    return { model: this.flag ?? this.reported ?? 'default', ...(this.effort ? { effort: this.effort } : {}) }
  }
}

export function mainSettings(
  active: SdkQuery,
  d: Pick<MainDeps, 'config' | 'saveFlag'>,
  host: MainModel,
): SlashSettings {
  const config = () => {
    const cfg = d.config()
    if ('error' in cfg) throw new Error(cfg.error)
    return cfg
  }
  const save = (flag: '--model' | '--effort', value: string) => {
    if (host.current() !== active) throw new Error('Main restarted')
    d.saveFlag?.(flag, value)
    if (flag === '--model') {
      // The value is saved now. A read that fails here must not undo it: Main's own model is the one just saved, so the tick
      // watcher finds no difference and does not restart Main on a model the owner was told had failed.
      let known: string | undefined = value === 'default' ? undefined : value
      try {
        known = lastFlagValue(config().args, '--model')
      } catch {}
      host.setModel(known)
    }
  }
  return {
    savedModel: () => {
      const m = lastFlagValue(config().args, '--model')
      return m && m !== 'default' ? m : null
    },
    liveModel: () => host.model() ?? host.started?.(),
    setModel: async (model) => {
      if (!active.setModel) throw new Error('This session cannot change its model.')
      const was = host.model()
      await active.setModel(model ?? undefined)
      try {
        save('--model', model ?? 'default')
      } catch (err) {
        await active.setModel(was).catch(() => {}) // the live model goes back to the saved one
        throw err
      }
    },
    setEffort: async (level) => {
      if (!active.applyFlagSettings) throw new Error('This session cannot change its effort.')
      const was = lastFlagValue(config().args, '--effort')
      await active.applyFlagSettings({ effortLevel: level })
      try {
        save('--effort', level ?? 'auto')
      } catch (err) {
        await active.applyFlagSettings({ effortLevel: was ?? null }).catch(() => {})
        throw err
      }
      host.setEffort(level ?? undefined)
    },
  }
}
