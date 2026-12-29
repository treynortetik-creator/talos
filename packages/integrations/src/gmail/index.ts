import type { ModuleExtras } from '../generic/common.ts'
import { verifyStandard } from '../standard-webhooks.ts'
import type { IntegrationModule } from '../types.ts'
import { gmailSample, gmailToggle, normalizeGmail } from './normalize.ts'
import { gmailPersonalSetup } from './setup.ts'

export const integration: IntegrationModule & ModuleExtras = {
  claim: true,
  id: 'gmail',
  setup: gmailPersonalSetup,
  verify: verifyStandard,
  normalize: (raw, conn) => normalizeGmail('gmail', raw, conn),
  toggle: gmailToggle,
  sample: () =>
    gmailSample(
      'owner@example.com',
      'Test message from Talos',
      [],
      false,
      'If you can read this, the Gmail connection works.',
    ),
}
