// The live server's company spend meter: the owner's own `claude` on PATH, run by spend-runner.ts on spend-meter.ts's schedule.
// `TALOS_APP_NO_SPEND_METER=1` turns it off (a kill switch in flags.json); test runs set it, as they do for the explainer. No setting is added.
import { resolveClaude } from '../claude-path.ts'
import { flag } from '../config.ts'
import type { Logger } from '../log.ts'
import { SpendMeter } from './spend-meter.ts'
import { createUsageRunner } from './spend-runner.ts'

/** The `claude` the meter may run, or undefined (switched off, or none on PATH). */
export function resolveSpendClaude(env: Record<string, string | undefined>): string | undefined {
  if (flag('TALOS_APP_NO_SPEND_METER', [env])) return undefined
  return resolveClaude(env.PATH)
}

/** The meter the live bridge uses, or undefined: the usage pool is then exactly what it was without it. */
export function createSpendMeterFromEnv(
  env: Record<string, string | undefined>,
  log: Logger,
  /** Whether the relay is connected (the meter runs only then). */
  connected?: () => boolean,
): SpendMeter | undefined {
  const claude = resolveSpendClaude(env)
  if (!claude) return undefined
  const runner = createUsageRunner({ claude, env })
  return new SpendMeter({
    run: () => runner.run(),
    close: () => runner.close(),
    log,
    ...(connected ? { connected } : {}),
  })
}
