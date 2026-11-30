// What the owner reads when a thread session's agent stopped to ask him something or got stuck (router/stop-watch.ts), in ONE place.
// A refusal or an API error keeps its own card and words (session-error-words.ts). Fixed phrases only: nothing from the transcript's
// text is ever put in a line. `agent` is the thread's name, as the app shows it. The "Open terminal" button's label is the app's own.
export const STOP_LINE = {
  /** An open AskUserQuestion that no card on the phone shows (tool-prompt cards off): it waits at the terminal. */
  ask: (agent: string) => `${agent} is asking you something at its terminal. Open it to answer.`,
  /** The reply ended on a question. */
  text: (agent: string) =>
    `${agent} stopped to ask you something. Answer in this thread, or open its terminal if the question isn't here.`,
  /** The same call again and again. */
  repeat: (agent: string, count: number) =>
    `${agent} looks stuck: it ran the same step with the same result ${count} times in a row. Open its terminal to check on it.`,
  /** A step with no result for longer than any step should take. */
  tool: (agent: string) =>
    `${agent} looks stuck: one step has had no result for over 30 minutes. Open its terminal to check on it.`,
  /** The session ended in the middle of a step. */
  toolExited: (agent: string) =>
    `${agent}'s session ended in the middle of a step. Send your message again to carry on.`,
  /** The reply was cut off partway. */
  cut: (agent: string) =>
    `${agent} stopped partway through its reply. Send "go on" to have it carry on, or open its terminal.`,
} as const
