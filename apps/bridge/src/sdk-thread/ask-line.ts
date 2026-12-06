// What a question or an MCP form puts on the hub's `perm` line (owner-card.ts): the same line a tool approval sends, so the same proof, the same
// ack and the same withdraw apply. A question rides as an AskUserQuestion call (the hub makes one card per question, permission/question.ts, and
// answers by the card's position); a form rides as a consent request whose body lists every field and the value Allow will send for it.
import { HUB_PERM_NOTE_MAX, permissionHiddenReasons, permissionVisibleText } from '@talos-app/protocol'
import { renderHookCall } from '../permission/hook-render.ts'
import { SDK_QUESTION_CARDS_MAX, SDK_QUESTION_CHOICES_MAX } from '../permission/question-words.ts'
import { claudeMcpElicitationAcceptance } from './ask-elicitation.ts'
import { questionCardFromAsk } from './ask-questions.ts'
import type { ToolAsk } from './can-use-tool.ts'
import { cutUtf16 } from './text-cut.ts'

export type OtherLine = { tool_name: string; tool_input: unknown; note?: string; prompt: string }
/** A reason the ask cannot be shown whole: nothing is asked, nothing is allowed, and the owner-card sink audits it. */
export type OtherProblem = { problem: string }

/** The longest form message shown, counted as the card shows it (hidden characters expanded to `[U+XXXX]`). */
const MESSAGE_SHOWN_MAX = 2000
const SERVER_IN_TITLE_MAX = 40

export function otherLine(a: ToolAsk): OtherLine | OtherProblem {
  if (a.kind === 'question') {
    const cards = questionCardFromAsk({
      requestId: a.toolUseID.slice(0, 200),
      thread: a.thread,
      tool: 'AskUserQuestion',
      input: a.toolInput,
      kind: 'user_input',
      ...(a.questions ? { questions: a.questions } : {}),
    })
    if (cards.length === 0) return { problem: 'no_questions' }
    // a card needs one choice at least, and has room for SDK_QUESTION_CHOICES_MAX (the card adds the owner's own words)
    if (cards.some((c) => c.options.length < 1)) return { problem: 'question_without_choices' }
    if (cards.length > SDK_QUESTION_CARDS_MAX || cards.some((c) => c.options.length > SDK_QUESTION_CHOICES_MAX))
      return { problem: 'too_many_choices' }
    return {
      tool_name: 'AskUserQuestion',
      tool_input: {
        questions: cards.map((c) => ({ ...c, options: c.options.map((label) => ({ label })) })),
      },
      prompt: cards[0]?.question ?? '',
    }
  }
  const e = a.elicitation
  if (!e) return { problem: 'no_form' }
  const acceptance = claudeMcpElicitationAcceptance(e)
  if (acceptance === undefined) return { problem: 'needs_more_than_consent' }
  // every field of the form and what Allow sends for it (a field Allow leaves out says so)
  const props = (e.requestedSchema?.properties ?? {}) as Record<string, unknown>
  const sends: Record<string, unknown> = {}
  for (const key of Object.keys(props)) sends[key] = key in acceptance.content ? acceptance.content[key] : '(not sent)'
  let message = e.message
  let shortened = false
  while (permissionVisibleText(message).length > MESSAGE_SHOWN_MAX) {
    message = cutUtf16(message, Math.floor(message.length * 0.8))
    shortened = true
  }
  const tool_name = `MCP form from ${cutUtf16(e.serverName, SERVER_IN_TITLE_MAX)}`
  const tool_input = {
    server: cutUtf16(e.serverName, 200),
    message: shortened ? `${message} [shortened]` : message,
    allow_sends: sends,
  }
  const note = 'Approving gives your consent and sends exactly the values listed under allow_sends.'
  // the card's own check on the final request, built as the relay builds it: anything hidden, and the form is cancelled with no card
  const call = renderHookCall(tool_name, tool_input)
  if (!call) return { problem: 'unreadable_form' }
  const hidden = permissionHiddenReasons({
    request_id: 'x',
    tool_name,
    description: [note, call.description].filter(Boolean).join(' '),
    input_preview: call.preview,
  })
  if (hidden.length > 0) return { problem: `form_hidden_${hidden.join('_')}` }
  if (note.length > HUB_PERM_NOTE_MAX) return { problem: 'note_too_long' }
  return { tool_name, tool_input, note, prompt: message }
}
