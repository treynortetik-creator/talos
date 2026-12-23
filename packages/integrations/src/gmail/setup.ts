import type { IntegrationIdT, SetupSpecT } from '@talos-app/protocol'
import { retired } from '../retired.ts'
import { MAX_FORWARD_LABEL, MAX_QUERY } from './apps-script.ts'

/** The Gmail spec both accounts share. `steps` come before the optional settings, `after` after them (the script is made from what they hold). */
export function gmailSetup(args: {
  id: IntegrationIdT
  name: string
  blurb: string
  category: 'personal' | 'work'
  steps: SetupSpecT['connect']
  after?: SetupSpecT['connect']
}): SetupSpecT {
  return {
    id: args.id,
    name: args.name,
    category: args.category,
    icon: 'mail',
    blurb: args.blurb,
    default_thread: args.category === 'work' ? 'work' : 'inbox',
    filters: [
      { key: 'primary', label: 'Mail in your Primary inbox', default: true },
      { key: 'vips', label: 'Mail from your VIPs', default: true },
      { key: 'forwarded', label: 'Mail you forward to {agent}', default: true },
    ],
    connect: [
      ...args.steps,
      {
        type: 'field',
        key: 'vips',
        label: 'VIP addresses (optional)',
        secret: false,
        help: 'Optional. Comma-separated email addresses whose mail always reaches you.',
      },
      {
        type: 'field',
        key: 'query',
        label: 'Gmail search (optional)',
        secret: false,
        pattern: `^.{1,${MAX_QUERY}}$`,
        help: 'Optional. Default: in:inbox category:primary. It goes into the script below: fill it in before you copy.',
      },
      {
        type: 'field',
        key: 'forward_label',
        label: 'Forward label (optional)',
        secret: false,
        pattern: `^.{1,${MAX_FORWARD_LABEL}}$`,
        help: 'Optional. Default: Talos/Inbound. Mail with this label arrives in full. It goes into the script below: fill it in before you copy.',
      },
      ...(args.after ?? []),
    ],
    test_hint: 'Send yourself an email. It should show up within 5 minutes.',
  }
}

const personal = retired('Gmail', 'new mail')

export const gmailPersonalSetup: SetupSpecT = {
  ...gmailSetup({
    id: 'gmail',
    name: 'Gmail',
    blurb: 'New mail in your Primary inbox, within 5 minutes.',
    category: 'personal',
    steps: personal.connect,
  }),
  retired: personal.retired,
}
