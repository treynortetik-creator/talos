import { SetupSpec, type SetupSpecT } from '@talos-app/protocol'
import { genericSetup, googleSteps } from '../generic/setup.ts'

export const zapierSetup: SetupSpecT = SetupSpec.parse(
  genericSetup({
    id: 'zapier',
    name: 'Zapier',
    icon: 'zap',
    blurb: 'Send your agent a note from a Zap, such as new Gmail mail or a Google Calendar event.',
    steps:
      'In Zapier add a **Webhooks by Zapier** action, choose **POST**, set Payload Type to **json**, and add the header below under **Headers**.',
    more: googleSteps('Zapier', 'Zap'),
  }),
)
