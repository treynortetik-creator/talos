// A file change on the face of a permission card, as text (fileChange.ts). The content stands in boxes of its own, so nothing in it can
// pass for a line of Talos's. Lines are cut by count, never by height, so none is sliced in half; the rest is behind Details.
import type { CutText, FileChange } from './fileChange.ts'

const BOX =
  'mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] rounded-button bg-surface-2 p-2 font-sans text-sm text-text'

function More({ text, onOpen }: { text: string; onOpen: () => void }) {
  return (
    <button type="button" className="mt-1 min-h-6 text-sm text-text-2 underline" onClick={onOpen}>
      {text}
    </button>
  )
}

function Ends({ label, text }: { label: string; text: string }) {
  return (
    <div>
      <p className="mt-1 text-sm text-text-2">{label}</p>
      <pre className={BOX}>{text}</pre>
    </div>
  )
}

function Cut({ text, onOpen }: { text: CutText; onOpen: () => void }) {
  return (
    <>
      <pre className={BOX}>{text.head === '' ? '\u27e8empty\u27e9' : text.head}</pre>
      {text.more ? <More text={text.more} onOpen={onOpen} /> : null}
      {text.end ? <Ends label="Ends with" text={text.end} /> : null}
    </>
  )
}

export function FileChangeBox({ change, onOpen }: { change: FileChange; onOpen: () => void }) {
  return (
    <div data-testid="permission-change" className="mt-2">
      {change.parts.map((p) => (
        <div key={p.label} className="mt-2">
          <p className="text-sm font-semibold text-text-2">{p.label}</p>
          <Cut text={p.text} onOpen={onOpen} />
        </div>
      ))}
      {change.others ? (
        <>
          <More text={change.others.more} onOpen={onOpen} />
          <Ends label={change.others.label} text={change.others.end} />
        </>
      ) : null}
    </div>
  )
}
