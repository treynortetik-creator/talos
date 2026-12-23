import type { SetupSpecT } from '@talos-app/protocol'
import { retired } from '../retired.ts'

export const forwardSetup: SetupSpecT = {
  id: 'forward',
  name: 'Forwarded email',
  category: 'personal',
  icon: 'mail-forward',
  blurb: 'Forward any email to your agent with one Gmail filter.',
  default_thread: 'inbox',
  filters: [{ key: 'forwarded', label: 'Mail you forward to {agent}', default: true }],
  ...retired('forwarded email', 'mail with your Gmail label'),
  test_hint: 'Send an email to your +talos address. It should show up within 5 minutes.',
}
