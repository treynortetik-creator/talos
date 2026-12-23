import type { SetupSpecT } from '@talos-app/protocol'
import { retired } from '../retired.ts'

export const gcalSetup: SetupSpecT = {
  id: 'gcal',
  name: 'Google Calendar',
  category: 'personal',
  icon: 'calendar',
  blurb: 'Invites, changes and meetings starting soon.',
  default_thread: 'inbox',
  filters: [
    { key: 'invites', label: 'New invites', default: true },
    { key: 'changes', label: 'Changes to events', default: true },
    { key: 'cancellations', label: 'Cancellations', default: true },
    { key: 'starting', label: 'Meetings starting in 15 minutes', default: true },
  ],
  ...retired('Google Calendar', 'your calendar events'),
  test_hint: 'Invite yourself to an event from another account, or move one of your events.',
}
