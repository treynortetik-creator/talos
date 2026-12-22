// Undo ships switched off (undo-off.test.ts); a file that tests undo itself calls this at its top to have it on.
import { afterAll, beforeAll } from 'bun:test'
import { UNDO } from '@talos-app/protocol'

export function undoOn(): void {
  const shipped = UNDO.on
  beforeAll(() => {
    UNDO.on = true
  })
  afterAll(() => {
    UNDO.on = shipped
  })
}
