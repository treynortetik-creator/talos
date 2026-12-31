// The first question a new person gets, as a screen of its own. It is a message the Mac sent once (packages/protocol/src/first-start.ts):
// it shows while nobody has answered it, on any device, and an answer on one takes it away on all. Closing it is an answer too.
import * as DialogPrimitive from '@radix-ui/react-dialog'
import {
  isStartQuestion,
  type MessageT,
  ownValue,
  START_LATER,
  START_OWN_AGENT,
  START_PROJECT,
  START_QUESTION,
  START_TASKS,
} from '@talos-app/protocol'
import { type ComponentType, type SVGProps, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { AnswerButton } from '../../ui/AnswerButton.tsx'
import { cn } from '../../ui/cn.ts'
import { Dialog, DialogTitle } from '../../ui/dialog.tsx'
import { IconChecks, IconChevron, IconClock, IconClose, IconPencil } from '../../ui/icons.tsx'
import { OVERLAY_LAYER } from '../../ui/layers.ts'
import { PotteryFrieze } from '../../ui/Meander.tsx'
import { shownChoicesIds } from '../threads/ChoiceButtons.tsx'
import { NEW_PROJECT_PATH } from '../threads/newThread.ts'

const NONE: MessageT[] = []
const TASKS = [
  { title: START_TASKS[0], line: 'A thank-you, a request, a reply.', icon: IconPencil, primary: true },
  { title: START_TASKS[1], line: 'What comes first, what can wait.', icon: IconClock },
  { title: START_TASKS[2], line: 'For a trip, a party, a move.', icon: IconChecks },
]

export function FirstStart({ threadId }: { threadId: string }) {
  const messages = useTalos((s) => ownValue(s.messages, threadId) ?? NONE)
  const caughtUp = useTalos((s) => s.readySeq !== undefined && s.connection === 'online')
  const question = useMemo(() => {
    const asked = messages.find(isStartQuestion)
    return asked && shownChoicesIds(messages, caughtUp).includes(asked.id) ? asked : undefined
  }, [messages, caughtUp])
  return question ? <Question key={question.id} m={question} /> : null
}

function Question({ m }: { m: MessageT }) {
  const client = useTalosClient()
  const navigate = useNavigate()
  const sending = useRef(false)
  const [failed, setFailed] = useState(false)
  const pick = async (text: string) => {
    if (sending.current) return
    sending.current = true
    setFailed(false)
    try {
      await client.sendMessage({ threadId: m.thread_id, text, replyTo: m.id })
      if (text === START_PROJECT) navigate(NEW_PROJECT_PATH)
    } catch {
      sending.current = false
      setFailed(true)
    }
  }
  return (
    <Dialog open onOpenChange={(open) => !open && void pick(START_LATER)}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Content
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => e.preventDefault()}
          className={cn(
            'fixed inset-0 flex flex-col overflow-y-auto bg-bg px-5 pt-[calc(3.5rem+env(safe-area-inset-top))] pb-[calc(3.5rem+env(safe-area-inset-bottom))] text-text focus:outline-none',
            OVERLAY_LAYER,
          )}
          data-testid="first-start"
          data-hint-block
        >
          <DialogPrimitive.Close
            aria-label="Close"
            className="absolute top-[calc(0.5rem+env(safe-area-inset-top))] right-2 grid size-11 place-items-center rounded-pill text-text-2 hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-focus"
          >
            <IconClose />
          </DialogPrimitive.Close>
          <div className="m-auto w-full max-w-[500px]">
            <div className="mb-8 flex justify-center">
              <PotteryFrieze />
            </div>
            <DialogTitle className="m-0 mb-6 text-center text-[2rem] leading-tight">{START_QUESTION}</DialogTitle>
            <div className="flex flex-col gap-3">
              {TASKS.map((t) => (
                <Way key={t.title} {...t} onPick={() => void pick(t.title)} />
              ))}
            </div>
            <div className="mt-5 flex flex-wrap justify-center gap-x-2">
              {[START_OWN_AGENT, START_PROJECT].map((text) => (
                <AnswerButton
                  key={text}
                  variant="ghost"
                  className="text-base font-normal text-accent-text underline underline-offset-2"
                  onClick={() => void pick(text)}
                >
                  {text}
                </AnswerButton>
              ))}
            </div>
            {failed && (
              <p role="alert" className="m-0 mt-2 text-center text-sm text-text-2">
                Couldn't send that. Tap it again.
              </p>
            )}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </Dialog>
  )
}

function Way({
  icon: Icon,
  title,
  line,
  primary = false,
  onPick,
}: {
  icon: ComponentType<SVGProps<SVGSVGElement>>
  title: string
  line: string
  primary?: boolean
  onPick: () => void
}) {
  return (
    <AnswerButton
      variant={primary ? 'primary' : 'outline'}
      onClick={onPick}
      className={cn(
        'min-h-[92px] w-full justify-start gap-3 rounded-card border px-4 py-4 sm:gap-4 sm:px-5 text-left font-normal',
        primary ? 'border-accent' : 'bg-surface',
      )}
    >
      <Icon width={28} height={28} className="shrink-0" />
      <span className="min-w-0 flex-1">
        <span className="block text-lg font-semibold">{title}</span>
        <span className={cn('block text-base', !primary && 'text-text-2')}>{line}</span>
      </span>
      <IconChevron className="shrink-0" />
    </AnswerButton>
  )
}
