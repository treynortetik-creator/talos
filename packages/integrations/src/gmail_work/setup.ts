import type { SetupSpecT } from '@talos-app/protocol'
import { gmailSetup } from '../gmail/setup.ts'

const retired = 'Your existing work mail connection still works.'

export const gmailWorkSetup: SetupSpecT = {
  ...gmailSetup({
    id: 'gmail_work',
    name: 'Gmail (work)',
    blurb: 'New work mail.',
    category: 'work',
    steps: [{ type: 'text', md: retired }],
  }),
  retired,
}
