import { join } from 'node:path'
import { isIanaZone } from '@talos-app/protocol'
import { readJsonFile } from '../fsutil.ts'

/** The owner's time zone: config.json's `timezone` in the bridge home. Undefined (the process zone) when it is unset, unreadable or not a zone. */
export function ownerZone(home: string): string | undefined {
  const tz = readJsonFile<{ timezone?: unknown }>(join(home, 'config.json'))?.timezone
  return typeof tz === 'string' && tz && isIanaZone(tz) ? tz : undefined
}
