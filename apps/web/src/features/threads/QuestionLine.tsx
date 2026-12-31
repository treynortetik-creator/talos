// The thread's line about a question Claude Code itself asks in the terminal and Talos has no card for (protocol QUESTION_LINE). The stored row
// is fixed words, since an agent reads it too. What is asked comes with `workers.status` while it is asked and is never saved: it is screen text,
// so it stands in a box as a quotation, and the only button leads to the terminal, where it is answered. The line says it is settled only when
// Talos has looked and seen that it is gone. In any doubt (an older Mac app or bridge, no status yet) the row is the stored words.
import { type MessageT, QUESTION_LINE_NO_CARD, QUESTION_WAIT_FEATURE } from '@talos-app/protocol'
import { useNavigate } from 'react-router'
import { useTalos } from '../../lib/client.ts'
import { placeWords, useHost } from '../../lib/hostWords.ts'
import { getShell } from '../../lib/native/shell.ts'
import { Button } from '../../ui/button.tsx'
import { canOpenTerminal, openTerminal } from '../terminal/openTerminal.ts'
import { useWorkersStatus } from '../thread-sessions/store.ts'
import { MESSAGE_ACTION_LABEL } from './messageActionWords.ts'
import { QUIET_LINES_CAPTION } from './quietLinesWords.ts'

const SETTLED = "Claude's question is settled."

export function QuestionLine({ message: m, text }: { message: MessageT; text: string }) {
  const navigate = useNavigate()
  const host = useHost()
  const macFeatures = useTalos((s) => s.presence.features)
  const thread = useTalos((s) => s.threads.find((t) => t.id === m.thread_id)?.name) ?? 'this thread'
  const status = useWorkersStatus()
  const item = status?.threads.find((t) => t.thread_id === m.thread_id)
  const posted = Date.parse(m.created_at)
  // the line is posted after its question was noticed: a wait that began later is another question's
  const wait = item?.needs_you && Date.parse(item.needs_you.since) <= posted ? item.needs_you : undefined
  // an older Mac app, and the other supervisor for a prompt it finds after a restart, date a wait anew: that says nothing about this line
  const sure = status?.app_features?.includes(QUESTION_WAIT_FEATURE) || (host !== 'mac' && !item?.needs_you)
  const settled = !wait && item !== undefined && sure && Date.parse(status?.at ?? '') > posted
  const menu = wait?.menu
  return (
    <div role="status" className="px-4 py-2 text-center text-sm text-text-2" data-testid="question-line">
      <div className={!settled && text.includes('\n') ? 'whitespace-pre-line text-left' : undefined}>
        {settled ? SETTLED : menu ? text.replace(QUESTION_LINE_NO_CARD, '') : text}
      </div>
      {menu?.title && (
        <div data-mask data-no-capture="" className="mx-auto mt-2 w-fit max-w-full text-left">
          <p className="m-0 mb-0.5 text-[11px] uppercase tracking-wide text-text-3">{QUIET_LINES_CAPTION}</p>
          <blockquote className="m-0 break-words rounded bg-surface-2 px-3 py-2 text-text">
            “{menu.title}”
            {menu.choices && (
              <p className="m-0 mt-1 text-text-2">Choices: {menu.choices.map((c) => `“${c}”`).join(', ')}</p>
            )}
          </blockquote>
        </div>
      )}
      {menu &&
        (canOpenTerminal(macFeatures) ? (
          <div className="mt-2 flex flex-col items-center gap-1">
            <Button type="button" onClick={() => openTerminal(m.thread_id, navigate)}>
              {MESSAGE_ACTION_LABEL.open_terminal}
            </Button>
            {getShell() === null && (
              <p className="m-0">
                There, choose <span data-mask>{thread}</span> and tap Open to answer.
              </p>
            )}
          </div>
        ) : (
          <p className="m-0 mt-2">{placeWords("Answer it on your Mac, in this thread's terminal.", host)}</p>
        ))}
    </div>
  )
}
