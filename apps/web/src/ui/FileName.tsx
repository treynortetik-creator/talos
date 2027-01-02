// A file's name in a card's bar, beside its buttons (FILE_BAR). A name too long for its place is shortened in the middle, so its start and its
// ending both stay.

/** The bar: where the name and the buttons do not fit side by side, the buttons go on a line of their own, and none is cut off. */
export const FILE_BAR =
  'flex flex-wrap items-center gap-x-2 border-b border-line bg-surface-2 py-1 pl-3 pr-1 font-mono text-xs text-text-2'
export const FILE_BAR_BUTTONS = 'ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end'

const LONG = 24
const ENDING = 12

export function FileName({ name, drag }: { name: string; drag?: React.HTMLAttributes<HTMLSpanElement> | undefined }) {
  const letters = [...name]
  if (letters.length <= LONG)
    return (
      <span className="min-w-0 truncate" {...drag}>
        {name}
      </span>
    )
  return (
    <span className="flex min-w-0 grow basis-40 whitespace-pre" title={name} {...drag}>
      <span className="overflow-hidden text-ellipsis">{letters.slice(0, -ENDING).join('')}</span>
      <span className="shrink-0">{letters.slice(-ENDING).join('')}</span>
    </span>
  )
}
