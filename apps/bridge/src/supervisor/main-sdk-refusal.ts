// The owner-facing line for a Main SDK start that was refused, by the stage it failed in (main-sdk.ts).
import { SdkOptionsRefused } from '../sdk-thread/options.ts'
import { exitOf, TimedOut } from '../sdk-thread/runner-util.ts'

export function startRefusalLine(error: unknown, stage: string): string {
  if (error instanceof TimedOut) return 'Claude timed out while starting Main.'
  if (stage === 'SDK initialization') {
    const { code, signal } = exitOf(error)
    if (error instanceof SdkOptionsRefused) return error.message
    if (signal) return `Claude stopped on signal ${signal} while starting Main.`
    if (code !== null) return `Claude exited with code ${code} while starting Main.`
    return 'Claude could not initialize Main’s SDK session.'
  }
  if (stage === 'bridge') {
    const why = error instanceof Error && error.message ? ` (${error.message.replace(/[.!?]+$/, '')})` : ''
    return `The Talos bridge did not start for Main${why}. Its log is bridge.log in the Talos folder.`
  }
  if (error instanceof SyntaxError) return 'Main could not read a launch file because it contains invalid JSON.'
  if (!(error instanceof Error) || !error.message) return 'Main could not read its launch settings.'
  if (error.message.startsWith('a stray argument in the plan:'))
    return 'Main has an unexpected argument in its launch settings.'
  return /[.!?]$/.test(error.message) ? error.message : `${error.message}.`
}
