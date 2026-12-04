// A page that cannot draw a pairing code is refused by the relay with `app_update_needed`. This app reads an unlisted code as `internal`
// (protocol errors.ts), and the card's error line then shows the relay's own sentence, in plain words, with no code name.
import { newUlid, parseFrame } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { errorCopy } from '../../src/features/cards/CardView.tsx'
import { TalosClientError } from '../../src/lib/client.ts'

const WORDS = 'Update the app on this device to approve this card.'

describe('the relay refuses a peer link tap from an older page', () => {
  it('the card shows the relay words, not "Something went wrong"', () => {
    const r = parseFrame(
      {
        v: 1,
        type: 'error',
        id: newUlid(),
        ts: new Date().toISOString(),
        ref: newUlid(),
        code: 'app_update_needed',
        message: WORDS,
      },
      { direction: 'relay_to_app' },
    )
    expect(r.ok).toBe(true)
    const f = r.ok ? (r.frame as { code: string; message: string }) : { code: '', message: '' }
    expect(errorCopy(new TalosClientError(f.code as never, f.message), 'Talos', null)).toBe(WORDS)
  })
})
