// The dialogs the needs-you tests share. The signed answers in fixtures/needs-you/ were made with the committed TEST device key and are
// read from there; the generator that wrote them is in git.
import type { WorkerDialogT } from '../../src/index.ts'

export const FIXED_NOW = Date.parse('2026-11-07T10:00:00.000Z')
/** Ids the Mac makes: 128 bits of base64url. */
export const TRIP_ID = 'k3Xv9QpT2mLw8ZrNa5HdBe'
export const LOGIN_ID = 'Hc4Pq9ZtLm2Xw7RvNa5KdB'

export const dialogOn = (
  id: string,
  kind: WorkerDialogT['kind'],
  subject: string | null,
  options: string[],
): WorkerDialogT => ({
  id,
  kind,
  subject,
  options,
  cursor: kind === 'login' ? null : 1,
  seen_at: new Date(FIXED_NOW).toISOString(),
  expires_at: new Date(FIXED_NOW + 900_000).toISOString(),
})
export const QUESTION_ID = 'Ph8Zq3LmWt5RcXvNa2KdBe'
export const TOOL_ID = 'Qd6Lm9ZtRx4Cw8PkNa3HfB'
/** The agent's own question: its rows as the card shows them, `Other…` standing for the free-text row (the third). */
export const QUESTION: WorkerDialogT = {
  ...dialogOn(QUESTION_ID, 'agent_question', 'Which color do you prefer?', [
    'Red',
    'Blue',
    'Other\u2026',
    'Chat about this',
  ]),
  cursor: null,
  free_text: 2,
}
export const USAGE_ID = 'Ul7Zq3LmWt5RcXvNa2KdBe'
/** Claude Code's usage-limit menu (pane-prompts row 7): the reset in plain words, and the only two choices. */
export const USAGE: WorkerDialogT = {
  ...dialogOn(USAGE_ID, 'usage_limit', 'Fable limit reached. It resets Aug 8, 4pm (UTC).', [
    'Stop and wait',
    'Switch model',
  ]),
  cursor: null,
}
/** A tool permission: the tool and the command, and only Allow once and Deny. */
export const TOOL: WorkerDialogT = {
  ...dialogOn(TOOL_ID, 'tool_permission', 'Bash command \u00B7 touch hello.txt && ls -l hello.txt', [
    'Allow once',
    'Deny',
  ]),
  cursor: null,
}
export const TABS_ID = 'Tb4Zq3LmWt5RcXvNa2KdBe'
/** Several questions at once: no subject or options of its own; the second tab offers free text. */
export const TABS: WorkerDialogT = {
  ...dialogOn(TABS_ID, 'agent_question', null, []),
  cursor: null,
  questions: [
    { header: 'Color', question: 'Which color do you prefer?', options: ['Red', 'Blue'] },
    { header: 'Size', question: 'Which size do you want?', options: ['Small', 'Large', 'Other\u2026'], free_text: 2 },
  ],
}
export const TRIP = dialogOn(TRIP_ID, 'trust', '/home/alex/trip', ['No, exit', 'Yes, I trust this folder'])
export const LOGIN = dialogOn(LOGIN_ID, 'login', null, [])
