// "These files come along", under the handover note: each file with a tick and its size, then the total.
import { dialogVisibleText } from '@talos-app/protocol'
import { A_LOT, type ComingFile, isTicked, sizeWords, tooMuchToBring } from './comingFiles.ts'

export function ComingFiles({
  files,
  ticks,
  disabled,
  onTick,
}: {
  files: ComingFile[] | null
  ticks: Record<string, boolean> | undefined
  disabled: boolean
  onTick: (key: string, on: boolean) => void
}) {
  if (files === null)
    return (
      <p role="status" className="m-0 text-base text-text-2">
        Looking for the files in the note…
      </p>
    )
  if (files.length === 0) return null
  const picked = files.filter((f) => isTicked(f, ticks))
  const total = picked.reduce((n, f) => n + f.size, 0)
  const tooMuch = tooMuchToBring(picked)
  return (
    <fieldset className="m-0 min-w-0 border-0 p-0" disabled={disabled}>
      <legend className="p-0 pb-2 text-base font-medium">These files come along</legend>
      <div className="flex flex-col rounded-button border border-line bg-surface py-1">
        {files.map((f) => (
          <label key={f.key} className="flex min-h-12 items-center gap-3 px-3 py-1.5 text-base">
            <input
              type="checkbox"
              className="size-5 shrink-0 accent-accent"
              checked={isTicked(f, ticks)}
              onChange={(e) => onTick(f.key, e.target.checked)}
            />
            <span className="min-w-0 flex-1">
              <span className="block break-words">{dialogVisibleText(f.name)}</span>
              {f.what && <span className="block text-sm text-text-2">{f.what}</span>}
            </span>
            <span className="shrink-0 text-sm text-text-2">{sizeWords(f.size)}</span>
          </label>
        ))}
      </div>
      <p role="status" className="m-0 pt-1 text-sm text-text-2">
        {tooMuch ??
          (picked.length === 0
            ? 'No file comes along.'
            : `${picked.length === 1 ? '1 file' : `${picked.length} files`}, ${sizeWords(total)}. They are copied into the project’s folder; the originals stay where they are.`)}
      </p>
      {!tooMuch && total > A_LOT && (
        <p role="status" className="m-0 pt-1 text-sm font-medium">
          That is a lot. Copying can take a moment, and the copies need the same space again.
        </p>
      )}
    </fieldset>
  )
}
