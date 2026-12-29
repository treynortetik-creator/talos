// Forwarded email (personal), no longer offered (see setup.ts): a Gmail filter applies the label `Talos/Inbound`; the script the
// owner once pasted sends ONLY labelled mail, with the full body (up to 4,000 characters), as `email.forwarded` at high priority.
// The transport, signing and claim flow are the ones the Gmail module owns.
import type { ModuleExtras } from '../generic/common.ts'
import { gmailSample, normalizeGmail } from '../gmail/normalize.ts'
import { verifyStandard } from '../standard-webhooks.ts'
import type { IntegrationModule } from '../types.ts'
import { forwardSetup } from './setup.ts'

export const integration: IntegrationModule & ModuleExtras = {
  id: 'forward',
  setup: forwardSetup,
  verify: verifyStandard,
  claim: true,
  normalize: (raw, conn) =>
    normalizeGmail('forward', raw, conn).map((e) => {
      const dedup_key = e.dedup_key.replace(/^gmail:(fwd:)?/, 'forward:')
      return e.kind === 'gmail.message'
        ? { ...e, kind: 'email.forwarded', priority: 'high' as const, dedup_key }
        : { ...e, dedup_key }
    }),
  toggle: (key, enabled, event) => (key === 'forwarded' && event.kind === 'email.forwarded' ? enabled : true),
  sample: () =>
    gmailSample(
      'owner+talos@example.com',
      'Test forward from Talos',
      ['Talos/Inbound'],
      true,
      'If you can read this, forwarding works.',
    ),
}
