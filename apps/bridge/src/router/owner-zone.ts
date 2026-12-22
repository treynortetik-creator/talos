import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** The owner's time zone: config.json's `timezone` in the bridge home. Undefined (the process zone) when it is unset, unreadable or not a zone. */
export function ownerZone(home: string): string | undefined {
  try {
    const tz = (JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as { timezone?: unknown }).timezone
    if (typeof tz !== 'string' || !tz) return undefined
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return tz
  } catch {
    return undefined
  }
}
