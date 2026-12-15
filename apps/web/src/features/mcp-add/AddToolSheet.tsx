// "Add a tool": a sheet with two fields (a web address, or a command), a name that is worked out and can be changed, and a "More" part
// for headers or environment values. Main-wide: there is no scope to pick. The same sheet lists the tools already added (each can be
// removed) and offers the tools Claude's own setup already has. After a web address tool is added its sign-in is started.
import { type ReactNode, useId, useState } from 'react'
import {
  Button,
  Input,
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger,
} from '../../ui/index.ts'
import { ClaudeTools } from './AddToolFromClaude.tsx'
import { AddToolMore } from './AddToolMore.tsx'
import { ADD_TOOL_TEXT } from './add-tool-text.ts'
import { type Draft, derivedName, draftProblem, emptyDraft, problemText, serverOf, withField } from './form-logic.ts'
import { ADDED_TOOLS_TEXT, failureWords, useAddedTools } from './useAddedTools.ts'

export { ADD_TOOL_TEXT }

const label = 'text-sm font-medium text-text'
const hint = 'm-0 text-xs text-text-2'

/** The sheet and the control that opens it (focus goes back to it on close). Everything inside is read from the Mac only while the sheet is open. */
export function AddToolSheet({ trigger }: { trigger: ReactNode }) {
  return (
    <Sheet>
      <SheetTrigger asChild>{trigger}</SheetTrigger>
      <SheetContent side="bottom" data-testid="add-tool-sheet" className="flex flex-col gap-3 sm:mx-auto sm:max-w-lg">
        <AddToolBody />
      </SheetContent>
    </Sheet>
  )
}

function AddToolBody() {
  const { api, rows, setRows, problem, setProblem, ready, feature } = useAddedTools()
  const ids = { address: useId(), command: useId(), name: useId(), clientId: useId(), clientSecret: useId() }
  const [draft, setDraft] = useState<Draft>(emptyDraft)
  const [more, setMore] = useState(false)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)

  const taken = new Set(rows?.map((r) => r.name) ?? [])
  const found = draftProblem(draft, taken)
  // a problem is told once the owner has typed something: an empty sheet does not scold
  const touched = draft.address !== '' || draft.command !== '' || draft.name !== ''
  const isHttp = draft.address.trim() !== ''
  const set = (patch: Partial<Draft>) => {
    setNote(null)
    setDraft((d) => withField(d, patch))
  }

  const add = async () => {
    const server = found ? null : serverOf(draft)
    if (!api || !server) return
    setBusy(true)
    setNote(null)
    setProblem(null)
    try {
      const a = await api.add(server)
      setRows(a.servers)
      if (a.error) return setProblem(a.error)
      setDraft(emptyDraft())
      setMore(false)
      setNote(server.type === 'http' ? ADD_TOOL_TEXT.needsSignIn(server.name) : ADD_TOOL_TEXT.added(server.name))
    } catch (e) {
      setProblem(failureWords(e))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (name: string) => {
    if (!api) return
    setBusy(true)
    setNote(null)
    setProblem(null)
    try {
      const a = await api.remove(name)
      setRows(a.servers)
      if (a.error) setProblem(a.error)
      else setNote(ADD_TOOL_TEXT.removed(name))
    } catch (e) {
      setProblem(failureWords(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <SheetTitle className="m-0 text-lg font-semibold">{ADD_TOOL_TEXT.title}</SheetTitle>
      <SheetDescription className={hint}>{ADD_TOOL_TEXT.intro}</SheetDescription>

      {feature !== 'on' || !api ? (
        <p role="status" className="m-0 text-sm text-text-2" data-testid="add-tool-unavailable">
          {feature === 'needs_mac' ? ADDED_TOOLS_TEXT.offline : ADDED_TOOLS_TEXT.updateMac}
        </p>
      ) : (
        <>
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault()
              void add()
            }}
          >
            <div className="flex flex-col gap-1">
              <label htmlFor={ids.address} className={label}>
                {ADD_TOOL_TEXT.address}
              </label>
              <Input
                id={ids.address}
                value={draft.address}
                disabled={draft.command !== ''}
                inputMode="url"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                placeholder="https://tools.example.test/mcp"
                onChange={(e) => set({ address: e.target.value })}
                aria-invalid={found?.field === 'address'}
              />
            </div>
            <p className={`${hint} text-center`}>or</p>
            <div className="flex flex-col gap-1">
              <label htmlFor={ids.command} className={label}>
                {ADD_TOOL_TEXT.command}
              </label>
              <Input
                id={ids.command}
                value={draft.command}
                disabled={draft.address !== ''}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                placeholder="npx -y example-tool-server"
                onChange={(e) => set({ command: e.target.value })}
                aria-invalid={found?.field === 'command'}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor={ids.name} className={label}>
                {ADD_TOOL_TEXT.name}
              </label>
              <Input
                id={ids.name}
                value={draft.name}
                autoCapitalize="off"
                spellCheck={false}
                placeholder={derivedName(draft) || 'example-notes'}
                onChange={(e) => {
                  setNote(null)
                  setDraft((d) => ({ ...d, name: e.target.value, nameEdited: e.target.value !== '' }))
                }}
                aria-invalid={found?.field === 'name'}
              />
              <span className={hint}>{ADD_TOOL_TEXT.nameHint}</span>
            </div>

            <div className="flex flex-col gap-2">
              <Button
                variant="ghost"
                aria-expanded={more}
                aria-controls="add-tool-more"
                className="justify-start px-0"
                onClick={() => setMore((m) => !m)}
              >
                {ADD_TOOL_TEXT.more} {more ? '▾' : '▸'}
              </Button>
              {more && <AddToolMore draft={draft} set={set} isHttp={isHttp} ids={ids} />}
            </div>

            {touched && found && (
              <p role="alert" className="m-0 text-sm text-danger" data-testid="add-tool-problem">
                {problemText(found)}
              </p>
            )}
            {problem && (
              <p role="alert" className="m-0 text-sm text-danger" data-testid="add-tool-error">
                {problem}
              </p>
            )}
            {note && (
              <p role="status" className="m-0 text-sm text-text" data-testid="add-tool-note">
                {note}
              </p>
            )}
            <Button type="submit" disabled={busy || !!found || !ready}>
              {busy ? ADD_TOOL_TEXT.adding : ADD_TOOL_TEXT.add}
            </Button>
          </form>

          <section className="flex flex-col gap-1" aria-label={ADD_TOOL_TEXT.yours}>
            <h3 className="m-0 text-sm font-semibold">{ADD_TOOL_TEXT.yours}</h3>
            {rows === null ? (
              <p className={hint}>{problem ?? ADD_TOOL_TEXT.loading}</p>
            ) : rows.length === 0 ? (
              <p className={hint}>{ADD_TOOL_TEXT.none}</p>
            ) : (
              <ul className="m-0 flex list-none flex-col divide-y divide-line p-0" data-testid="add-tool-list">
                {rows.map((r) => (
                  <li key={r.name} className="flex min-h-11 items-center justify-between gap-2 py-1">
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium">{r.name}</span>
                      <span className="block truncate text-xs text-text-2">{r.target}</span>
                    </span>
                    <Button
                      variant="outline"
                      disabled={busy}
                      aria-label={`Remove ${r.name}`}
                      onClick={() => void remove(r.name)}
                    >
                      {ADD_TOOL_TEXT.remove}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <ClaudeTools
            api={api}
            taken={taken}
            busy={busy}
            setBusy={setBusy}
            setNote={setNote}
            setProblem={setProblem}
            setRows={setRows}
          />
        </>
      )}
      <SheetClose asChild>
        <Button variant="ghost">{ADD_TOOL_TEXT.done}</Button>
      </SheetClose>
    </>
  )
}
