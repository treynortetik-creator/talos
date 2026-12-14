// The live server's company spend meter: the owner's own `claude` on PATH, run by spend-runner.ts on spend-meter.ts's schedule.
// `TALOS_APP_NO_SPEND_METER=1` turns it off (a kill switch in flags.json); test runs set it, as they do for the explainer. No setting is added.
import { resolveClaude } from '../claude-path.ts'
import { flag } from '../config.ts'
import type { Logger } from '../log.ts'
import { SpendMeter } from './spend-meter.ts'
import { createUsageRunner } from './spend-runner.ts'

/**
 * The `claude` the meter may run, or undefined (switched off, or none found). With `userHome` (the bridge's BridgeEnv.userHome, the
 * one Main's launch and readiness use) the installer's folder counts too, so "installed" means the same thing here as there.
 */
export function resolveSpendClaude(env: Record<string, string | undefined>, userHome?: string): string | undefined {
  if (flag('TALOS_APP_NO_SPEND_METER', [env])) return undefined
  return resolveClaude(env.PATH, undefined, userHome)
}

/** The meter the live bridge uses, or undefined: the usage pool is then exactly what it was without it. */
export function createSpendMeterFromEnv(
  env: Record<string, string | undefined>,
  log: Logger,
  /** Whether the relay is connected (the meter runs only then). */
  connected?: () => boolean,
  userHome?: string,
): SpendMeter | undefined {
  const claude = resolveSpendClaude(env, userHome)
  if (!claude) {
    // the kill switch is the owner's own choice and stays silent; no claude found is worth one fixed line (no path, no account)
    if (!flag('TALOS_APP_NO_SPEND_METER', [env])) log.info('spend meter: off, no claude found')
    return undefined
  }
  const runner = createUsageRunner({ claude, env })
  return new SpendMeter({
    run: () => runner.run(),
    close: () => runner.close(),
    log,
    ...(connected ? { connected } : {}),
  })
}
