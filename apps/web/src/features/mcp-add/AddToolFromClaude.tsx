// The "Use tools you already set up in Claude" part of the Add a tool sheet: Claude's own setup read-only, one button per tool. Only the
// tool's NAME (and the values and client secret typed here) goes to the Mac, which copies the address and arguments itself.
import { hasControlChar, MCP_ADDED_WORDING, type McpAddedCandidateT, type McpAddedRowT } from '@talos-app/protocol'
import { useId, useState } from 'react'
import type { McpAddedClient } from '../../lib/v2Client.ts'
import { Button, Input } from '../../ui/index.ts'
import { ClientSecretField } from './AddToolMore.tsx'
import { ADD_TOOL_TEXT } from './add-tool-text.ts'
import { clientSecretProblem, missingValues } from './form-logic.ts'
import { failureWords } from './useAddedTools.ts'

const hint = 'm-0 text-xs text-text-2'

export function ClaudeTools({
  api,
  taken,
  busy,
  setBusy,
  setNote,
  setProblem,
  setRows,
}: {
  api: McpAddedClient | undefined
  taken: ReadonlySet<string>
  busy: boolean
  setBusy: (b: boolean) => void
  setNote: (n: string | null) => void
  setProblem: (p: string | null) => void
  setRows: (r: McpAddedRowT[]) => void
}) {
  const [candidates, setCandidates] = useState<{ list: McpAddedCandidateT[]; leftOut: number } | null>(null)
  const [claudeError, setClaudeError] = useState<string | null>(null)
  /** The tool of Claude's setup whose written values are being typed again, and what has been typed. */
  const [picked, setPicked] = useState<string | null>(null)
  const [typed, setTyped] = useState<Record<string, string>>({})

  /** The sign-in client secret typed for the picked tool: the Mac never reads one from Claude's setup. */
  const [secret, setSecret] = useState('')
  const secretId = useId()
  const secretProblem = clientSecretProblem(secret)

  const loadClaude = async () => {
    if (!api) return
    setClaudeError(null)
    try {
      const a = await api.candidates()
      if (a.error) setClaudeError(a.error)
      else setCandidates({ list: a.candidates ?? [], leftOut: a.leftOut ?? 0 })
    } catch (e) {
      setClaudeError(failureWords(e))
    }
  }

  // a tool of Claude's own setup: only its name (and the values typed again) goes to the Mac, which copies the rest itself
  const importFrom = async (c: McpAddedCandidateT, values: Record<string, string>, clientSecret = '') => {
    if (!api) return
    setBusy(true)
    setNote(null)
    setProblem(null)
    try {
      const a = await (clientSecret ? api.importTool(c.name, values, clientSecret) : api.importTool(c.name, values))
      setRows(a.servers)
      if (a.error) return setProblem(a.error)
      setPicked(null)
      setTyped({})
      setSecret('')
      setCandidates(
        (cur) => cur && { ...cur, list: cur.list.map((x) => (x.name === c.name ? { ...x, added: true } : x)) },
      )
      setNote(c.type === 'http' ? ADD_TOOL_TEXT.needsSignIn(c.name) : ADD_TOOL_TEXT.added(c.name))
    } catch (e) {
      setProblem(failureWords(e))
    } finally {
      setBusy(false)
    }
  }
  const pick = (c: McpAddedCandidateT) => {
    setNote(null)
    setTyped({})
    setSecret('')
    // a tool with a client id stops here even with no value to type again: its sign-in may need a secret only the owner has
    if (c.values_to_enter.length === 0 && !c.has_client_id) void importFrom(c, {})
    else setPicked(c.name)
  }

  return (
    <section className="flex flex-col gap-1" aria-label={ADD_TOOL_TEXT.fromClaude}>
      <Button variant="outline" onClick={() => void loadClaude()}>
        {ADD_TOOL_TEXT.fromClaude}
      </Button>
      <p className={hint}>{ADD_TOOL_TEXT.fromClaudeHint}</p>
      {claudeError && (
        <p role="alert" className="m-0 text-sm text-danger">
          {claudeError}
        </p>
      )}
      {candidates &&
        (candidates.list.length === 0 ? (
          <p className={hint}>{ADD_TOOL_TEXT.noneInClaude}</p>
        ) : (
          <ul className="m-0 flex list-none flex-col divide-y divide-line p-0" data-testid="add-tool-claude">
            {candidates.list.map((c) => {
              const done = c.added || taken.has(c.name)
              return (
                <li key={c.name} className="flex flex-col gap-1 py-1">
                  <div className="flex min-h-11 items-center justify-between gap-2">
                    <span className="min-w-0 truncate text-sm">
                      {c.name}
                      {c.project ? <span className="text-xs text-text-2"> ({c.project})</span> : null}
                      <span className="block truncate text-xs text-text-2">{c.target}</span>
                    </span>
                    <Button
                      variant="outline"
                      disabled={done || busy}
                      aria-label={`${ADD_TOOL_TEXT.fill} ${c.name}`}
                      onClick={() => pick(c)}
                    >
                      {done ? ADD_TOOL_TEXT.already : ADD_TOOL_TEXT.fill}
                    </Button>
                  </div>
                  {picked === c.name && !done && (
                    <div className="flex flex-col gap-2" data-testid="add-tool-type-again">
                      {c.values_to_enter.length > 0 && <p className={hint}>{MCP_ADDED_WORDING.importValues}</p>}
                      {c.values_to_enter.map((n) => (
                        <Input
                          key={n}
                          aria-label={ADD_TOOL_TEXT.typeAgain(n)}
                          value={typed[n] ?? ''}
                          type="password"
                          autoComplete="off"
                          autoCapitalize="off"
                          spellCheck={false}
                          onChange={(e) => setTyped((t) => ({ ...t, [n]: e.target.value }))}
                        />
                      ))}
                      {c.has_client_id && (
                        <>
                          <ClientSecretField
                            id={secretId}
                            value={secret}
                            onChange={setSecret}
                            describedBy={`${secretId}-hint`}
                          />
                          <p id={`${secretId}-hint`} className={hint}>
                            {ADD_TOOL_TEXT.clientSecretHint}
                          </p>
                          {secretProblem && (
                            <p role="alert" className="m-0 text-sm text-danger">
                              {secretProblem}
                            </p>
                          )}
                        </>
                      )}
                      <Button
                        disabled={
                          busy ||
                          missingValues(c, typed).length > 0 ||
                          Object.values(typed).some(hasControlChar) ||
                          (!!c.has_client_id && !!secretProblem)
                        }
                        onClick={() => void importFrom(c, typed, c.has_client_id ? secret : '')}
                      >
                        {ADD_TOOL_TEXT.add}
                      </Button>
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        ))}
      {candidates && candidates.leftOut > 0 && <p className={hint}>{ADD_TOOL_TEXT.notCopied(candidates.leftOut)}</p>}
    </section>
  )
}
