import { SetupSpec, type SetupSpecT } from '@talos-app/protocol'
import { genericSetup, googleSteps } from '../generic/setup.ts'

export const makeSetup: SetupSpecT = SetupSpec.parse(
  genericSetup({
    id: 'make',
    name: 'Make',
    icon: 'workflow',
    blurb: 'Send your agent a note from a Make scenario, such as new Gmail mail or a Google Calendar event.',
    steps:
      'In Make add an **HTTP > Make a request** module, method **POST**, body type **Raw**, content type **JSON (application/json)**, and add the header below.',
    more: googleSteps('Make', 'scenario'),
  }),
)
