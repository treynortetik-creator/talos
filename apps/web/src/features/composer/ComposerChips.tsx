// The attachment chips above the box, and the two effects that keep the list tidy.

import { DialogClose, DialogTrigger } from '@radix-ui/react-dialog'
import {
  Component,
  type Dispatch,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
  type SetStateAction,
  useEffect,
  useId,
  useState,
} from 'react'
import type { TalosClient } from '../../lib/client.ts'
import { formatBytes } from '../../lib/format.ts'
import { IconClose, IconFile, IconPencil } from '../../ui/icons.tsx'
import { Button, Dialog, DialogContent, DialogTitle } from '../../ui/index.ts'
import { lazyPage, PartCover } from '../../ui/lazyPanel.tsx'
import { hintUsed } from '../hints/hints.ts'
import { ImageAnnotationDialog } from '../registry.ts'
import { type Chip, replaceChipFile, uploadChip, useComposerStore } from './composerStore.ts'
import { needsAnotherFile } from './uploadError.ts'
import type { Note } from './useComposerSend.ts'

const Viewer = lazyPage(
  async () => (await import('./DraftPreview.tsx')).default,
  (p) => <PartCover close={p.onClose} />,
  PartCover,
)

/** The picture types a canvas can write back (T3 leaves HEIC out too); a GIF would lose its movement. */
export const canDrawOn = (file: File) => /^image\/(png|jpeg|webp)$/.test(file.type)

class DraftPreview extends Component<{ chip: Chip; onClose: () => void; children: ReactNode }> {
  override state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  override render() {
    if (this.state.failed)
      return (
        <DialogContent aria-describedby={undefined}>
          <DialogTitle>Couldn't open the preview</DialogTitle>
          <div className="mt-4 flex justify-end gap-2">
            <DialogClose asChild>
              <Button variant="outline">Close</Button>
            </DialogClose>
            {this.props.children}
          </div>
        </DialogContent>
      )
    return <Viewer {...this.props} />
  }
}

export function useChipUpkeep(o: {
  chips: Chip[]
  chipsRef: RefObject<HTMLUListElement | null>
  leftNote: MutableRefObject<boolean>
  setNote: Dispatch<SetStateAction<Note | null>>
}) {
  const { chips, chipsRef, leftNote, setNote } = o
  // The chip list scrolls while the keyboard is up (app.css caps it): a new or failed chip is brought into view.
  // biome-ignore lint/correctness/useExhaustiveDependencies: chips changing is the trigger
  useEffect(() => {
    const ul = chipsRef.current
    if (ul) ul.scrollTop = ul.scrollHeight
  }, [chips])
  // The "didn't upload" note belongs to the chips it names: once none of them is left it goes too.
  // biome-ignore lint/correctness/useExhaustiveDependencies: leftNote and setNote are stable; the list is kept as it was
  useEffect(() => {
    if (leftNote.current && !chips.some((c) => c.state === 'error')) {
      leftNote.current = false
      setNote(null)
    }
  }, [chips])
}

/** Larger images get no thumbnail: decoding a phone photo whole for a 32 px picture costs tens of MB. */
const THUMB_MAX_BYTES = 8 * 1024 * 1024

/**
 * A small picture of an image attachment, from its own bytes (an object URL, let go when the chip goes). None for a large
 * image, and none when the browser cannot draw the type (HEIC outside Safari): the name is always there.
 */
function ChipThumb({ file }: { file: File }) {
  const [url, setUrl] = useState<string | null>(null)
  const [broken, setBroken] = useState(false)
  useEffect(() => {
    let u: string | null = null
    try {
      u = URL.createObjectURL(file)
    } catch {
      // no object URLs here (an old engine, a test without them): the chip shows its name only
    }
    setUrl(u)
    return () => {
      if (u) URL.revokeObjectURL(u)
    }
  }, [file])
  if (!url || broken) return null
  return (
    <img
      src={url}
      alt=""
      onError={() => setBroken(true)}
      data-testid="chip-thumb"
      className="-ml-2 size-8 shrink-0 rounded-button border border-line bg-surface-2 object-cover"
    />
  )
}

function RemoveFile({ chip, remove, preview }: { chip: Chip; remove: () => void; preview?: boolean }) {
  const ask = !!chip.paste
  const button = preview ? (
    <Button variant="danger" onClick={ask ? undefined : remove}>
      Remove
    </Button>
  ) : (
    <button
      type="button"
      aria-label={chip.state === 'uploading' ? `Cancel upload of ${chip.name}` : `Remove ${chip.name}`}
      className="grid size-8 place-items-center"
      onClick={ask ? undefined : remove}
    >
      <IconClose width={16} height={16} />
    </button>
  )
  if (!ask) return button
  return (
    <Dialog>
      <DialogTrigger asChild>{button}</DialogTrigger>
      <DialogContent aria-describedby={undefined}>
        <DialogTitle>Delete the pasted text?</DialogTitle>
        <div className="mt-4 flex justify-end gap-2">
          <DialogClose asChild>
            <Button variant="outline">Keep</Button>
          </DialogClose>
          <Button variant="danger" onClick={remove}>
            Delete
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function ChipList({
  chips,
  chipsRef,
  client,
  threadId,
  keepAndClear,
  removeFileChip,
}: {
  chips: Chip[]
  chipsRef: RefObject<HTMLUListElement | null>
  client: TalosClient
  threadId: string
  keepAndClear: (key: string, body: string) => Promise<void>
  removeFileChip: (c: Chip) => void
}) {
  const nameId = useId()
  const [preview, setPreview] = useState<string>()
  const drawnIndex = chips.findIndex((c) => c.drawing)
  const drawn = chips[drawnIndex]
  const setDrawing = (key: string, next: (cur: Chip['drawing']) => Chip['drawing']) =>
    useComposerStore
      .getState()
      .setChips(threadId, (cur) => cur.map((c) => (c.key === key ? { ...c, drawing: next(c.drawing) } : c)))
  return (
    <ul ref={chipsRef} className="composer-chips m-0 mb-2 flex list-none flex-wrap gap-2 p-0">
      {chips.map((c, index) => (
        <li
          key={c.key}
          data-testid="chip"
          data-state={c.state}
          className="flex min-h-9 items-center gap-2 rounded-pill border border-line bg-surface px-3 text-sm"
        >
          {c.file || c.ref ? (
            <Dialog open={preview === c.key} onOpenChange={(open) => setPreview(open ? c.key : undefined)}>
              <DialogTrigger asChild>
                <button type="button" className="flex min-h-9 items-center gap-2" aria-label={`Preview ${c.name}`}>
                  {c.file?.type.startsWith('image/') && c.file.size <= THUMB_MAX_BYTES ? (
                    <ChipThumb file={c.file} />
                  ) : null}
                  <span id={`${nameId}-${index}`} className="max-w-40 truncate">
                    {c.page ? (
                      <>
                        <span className="block truncate">{c.name.replace(/\.png$/, '')}</span>
                        <span className="block truncate text-xs text-text-2">{c.page.text?.split('\n')[1]}</span>
                      </>
                    ) : (
                      c.name
                    )}
                  </span>
                </button>
              </DialogTrigger>
              {preview === c.key && (
                <DraftPreview chip={c} onClose={() => setPreview(undefined)}>
                  <RemoveFile chip={c} preview remove={() => removeFileChip(c)} />
                </DraftPreview>
              )}
            </Dialog>
          ) : (
            <>
              {c.memory && <IconFile width={16} height={16} className="shrink-0 text-text-2" />}
              <span className="max-w-40 truncate">{c.name}</span>
            </>
          )}
          <span className="text-text-2" data-testid="chip-status">
            {c.state === 'uploading'
              ? c.preparing
                ? 'Getting ready…'
                : c.progress && c.progress > 0
                  ? `Uploading ${Math.round(c.progress * 100)}%`
                  : 'Uploading…'
              : c.state === 'error'
                ? (c.note ?? "Couldn't upload")
                : c.local
                  ? `Saved here · ${formatBytes(c.local.file.size)}`
                  : ''}
          </span>
          {c.state === 'error' && c.file && !needsAnotherFile(c.note) && (
            <button
              type="button"
              data-testid="chip-retry"
              aria-label={`Retry ${c.name}`}
              className="min-h-8 px-1 underline"
              onClick={async () => {
                const from = c.fromText
                if ((await uploadChip(client, threadId, c.file as File, c.key, from)) && from !== undefined && !c.paste)
                  await keepAndClear(c.key, from)
              }}
            >
              Retry
            </button>
          )}
          {c.file && canDrawOn(c.file) && (
            <button
              type="button"
              data-draw
              aria-label="Draw on this picture"
              aria-describedby={`${nameId}-${index}`}
              title="Draw on this picture"
              className="grid size-8 place-items-center"
              onClick={() => {
                hintUsed('draw')
                setDrawing(c.key, () => [])
              }}
            >
              <IconPencil width={16} height={16} />
            </button>
          )}
          <RemoveFile chip={c} remove={() => removeFileChip(c)} />
        </li>
      ))}
      {drawn?.file && drawn.drawing && (
        <ImageAnnotationDialog
          key={drawn.key}
          file={drawn.file}
          marks={drawn.drawing}
          setMarks={(next) => setDrawing(drawn.key, (cur) => cur && next(cur))}
          onSave={(file) => void replaceChipFile(client, threadId, drawn.key, file)}
          onClose={() => setDrawing(drawn.key, () => undefined)}
          // the chip is a new one after Done: focus goes to the pencil now in its place
          returnFocus={() => chipsRef.current?.children[drawnIndex]?.querySelector<HTMLElement>('[data-draw]')?.focus()}
        />
      )}
    </ul>
  )
}
