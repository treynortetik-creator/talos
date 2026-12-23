import type { IntegrationIdT, SetupSpecT } from '@talos-app/protocol'
import { SetupSpec } from '@talos-app/protocol'

const POINTER = '^(/([^/~]|~[01])*)*$'

/** How to bring Gmail and Google Calendar in through a tool that signs in to Google itself. `flow` is the tool's word for one. */
export function googleSteps(tool: string, flow: string): string {
  return `**Gmail or Google Calendar?** Start the ${flow} with the trigger for that app and sign in to Google in ${tool}. Send the subject or event name as \`title\` and the text as \`summary\`. Set \`priority\` to \`high\` or \`normal\`, or it lands under Other without an alert. Also add an \`Idempotency-Key\` header, filled from the trigger's fields so every mail or event has its own value. For Gmail, use the message ID. For Google Calendar, join the kind of notice (such as \`changed\`), the event ID, its start time and its updated time. If the header is missing or always the same, Talos can drop a later item as a repeat for 7 days. The mail and events you pick then pass through ${tool}. For a work account, ask your IT team first.`
}

/** Setup spec shared by `generic` and the three tool-specific copies. Only the copy differs. */
export function genericSetup(args: {
  id: IntegrationIdT
  name: string
  icon: string
  blurb: string
  steps: string
  /** Shown after the body step. */
  more?: string
}): SetupSpecT {
  return {
    id: args.id,
    name: args.name,
    category: 'personal',
    icon: args.icon,
    blurb: args.blurb,
    default_thread: 'inbox',
    filters: [],
    connect: [
      { type: 'text', md: args.steps },
      { type: 'copy', label: 'URL', value_template: '{{HOOK_URL}}', secret: false },
      { type: 'copy', label: 'Authorization header', value_template: 'Bearer {{SECRET}}', secret: true },
      {
        type: 'text',
        md: 'Body: any JSON. Include `title`, `summary` and `url` and {agent} uses them as-is. Otherwise, tell us where to find them (JSON pointers like `/issue/title`).',
      },
      ...(args.more ? [{ type: 'text' as const, md: args.more }] : []),
      {
        type: 'field',
        key: 'map_title',
        label: 'Title field (optional)',
        secret: false,
        pattern: POINTER,
        help: 'Optional. JSON pointer, for example /issue/title.',
      },
      {
        type: 'field',
        key: 'map_summary',
        label: 'Summary field (optional)',
        secret: false,
        pattern: POINTER,
        help: 'Optional. JSON pointer, for example /issue/body.',
      },
      {
        type: 'field',
        key: 'map_url',
        label: 'Link field (optional)',
        secret: false,
        pattern: POINTER,
        help: 'Optional. JSON pointer, for example /issue/html_url.',
      },
    ],
    test_hint: 'Send a test request from the app, or tap Test here.',
  }
}

export const genericAppSetup: SetupSpecT = SetupSpec.parse(
  genericSetup({
    id: 'generic',
    name: 'Any app',
    icon: 'webhook',
    blurb: 'Anything that can send a webhook, in Zapier, Make, n8n or your own code.',
    steps:
      'Add a **Webhook / HTTP request** step in the app you want to hear from. Method **POST**. Use the URL and header below, and send any JSON as the body.',
  }),
)
