import { stripVTControlCharacters } from 'node:util'
import { clipUnits } from '@talos-app/protocol'

export function dialogCancelLine(dialogKind: string): string {
  const kind = clipUnits(stripVTControlCharacters(dialogKind).replace(/\s+/gu, ' ').trim(), 64)
  return `Cancelled unsupported dialog ${kind || '(unnamed)'}.`
}
