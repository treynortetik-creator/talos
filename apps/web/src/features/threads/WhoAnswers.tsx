// "Who answers?" on the New thread screen: one button for each company, and under them "Model: Astra", which opens the short list of that
// company's models: a bottom sheet on a phone, a menu on a computer. Shown only when this Mac has more than one agent ready. Everything in
// it comes from the Mac's own list.
import type { OfferedAgentT } from '@talos-app/protocol'
import { type ComponentProps, useId, useState } from 'react'
import { cn } from '../../ui/cn.ts'
import { IconChevron, IconClose } from '../../ui/icons.tsx'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
  Sheet,
  SheetClose,
  SheetContent,
  SheetTitle,
  SheetTrigger,
} from '../../ui/index.ts'
import { ChoiceColumn } from '../session/ModelRow.tsx'
import { agentModelRow } from '../session/modelChoice.ts'
import { PHONE_QUERY, useMediaQuery } from '../settings/useMedia.ts'
import { agentModel } from '../thread-sessions/threadAgent.ts'

type Props = {
  agents: readonly OfferedAgentT[]
  /** Who is chosen. */
  agent: OfferedAgentT
  /** The model tapped; undefined: the agent's own default. */
  model: string | undefined
  /** Without a model: that agent's own default. */
  onPick: (agent: OfferedAgentT, model?: string) => void
  /** Among the fields of a form: the question stands where their names do. */
  form?: boolean
}

function Companies({ agents, agent, onPick, form }: Props) {
  const name = useId()
  return (
    <fieldset className="m-0 w-full border-0 p-0" data-testid="who-answers">
      <legend className={cn('p-0 pb-2 text-base font-medium', !form && 'mx-auto md:text-sm')}>Who answers?</legend>
      <div className={cn('grid gap-2', agents.length === 3 ? 'grid-cols-3' : 'grid-cols-2')}>
        {agents.map((a) => {
          const on = a.id === agent.id
          return (
            <label
              key={a.id}
              className={cn(
                'relative flex min-h-11 min-w-0 cursor-pointer items-center justify-center rounded-button border px-3 py-1 text-center text-base focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-focus md:text-sm',
                on ? 'border-text bg-surface-2 font-semibold' : 'border-line text-text-2 hover:bg-surface-2',
              )}
            >
              <input
                type="radio"
                name={name}
                value={a.id}
                checked={on}
                onChange={() => onPick(a)}
                className="absolute inset-0 cursor-pointer opacity-0"
              />
              <span className="min-w-0 break-words">{a.name}</span>
            </label>
          )
        })}
      </div>
    </fieldset>
  )
}

function ModelButton({ words, ...props }: { words: string } & ComponentProps<'button'>) {
  return (
    <button
      type="button"
      data-testid="new-thread-model"
      className="flex min-h-11 max-w-full items-center gap-1.5 rounded-button px-3 text-base text-text-2 hover:bg-surface-2 md:text-sm"
      {...props}
    >
      <span className="min-w-0 truncate">{words}</span>
      <IconChevron width={16} height={16} className="shrink-0 rotate-90" />
    </button>
  )
}

function ModelLine({ agent, model, onPick }: Props) {
  const phone = useMediaQuery(PHONE_QUERY)
  const [open, setOpen] = useState(false)
  const now = agentModel(agent, model)
  const words = now ? `Model: ${now.name}` : 'Model'
  if (agent.models.length === 0) return null
  // the one it has anyway: nothing to choose
  if (agent.models.length === 1 && now)
    return (
      <p data-testid="new-thread-model" className="m-0 flex min-h-11 items-center text-base text-text-2 md:text-sm">
        {words}
      </p>
    )
  const button = <ModelButton words={words} />
  const list = (
    <ChoiceColumn
      label={agent.name}
      rows={agent.models.map(agentModelRow)}
      current={now?.id}
      disabled={false}
      onPick={(id) => {
        onPick(agent, id)
        setOpen(false)
      }}
    />
  )
  return phone ? (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>{button}</SheetTrigger>
      <SheetContent
        aria-describedby={undefined}
        data-testid="new-thread-models"
        className="pb-[max(1rem,env(safe-area-inset-bottom))]"
      >
        <div className="mb-2 flex items-center justify-between pl-3">
          <SheetTitle className="m-0 font-display text-xl font-semibold">Which model?</SheetTitle>
          <SheetClose aria-label="Close" className="grid size-11 place-items-center rounded-pill hover:bg-surface-2">
            <IconClose />
          </SheetClose>
        </div>
        {list}
      </SheetContent>
    </Sheet>
  ) : (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{button}</PopoverTrigger>
      <PopoverContent
        aria-label="Which model?"
        data-testid="new-thread-models"
        className="max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[92vw] overflow-y-auto p-2"
      >
        {list}
      </PopoverContent>
    </Popover>
  )
}

export function WhoAnswers(props: Props) {
  return (
    <div className={cn('flex w-full flex-col items-center gap-1', !props.form && 'mx-auto max-w-[25rem] px-6 pb-8')}>
      <Companies {...props} />
      <ModelLine {...props} />
    </div>
  )
}
