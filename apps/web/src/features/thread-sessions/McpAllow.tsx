// The MCP servers a thread's own session may use (`threads[].session_opts.mcp_allow`, docs/OPTION-C.md "Leads and the fence").
// Off = no list: the session gets what Claude Code gives it today. On = only the servers named here, plus talos-app, which it
// always has. Each change is one owner-signed thread patch through `onChange`.
import { isMcpConnector, MCP_ALLOW_MAX, McpAllowList } from '@talos-app/protocol'
import { useId, useState } from 'react'
import { Button, Input, Switch } from '../../ui/index.ts'
import { useAddedToolNames } from '../mcp-add/useAddedTools.ts'

/** The tools added from the app that this list does not name yet: one tap puts one on the list. */
function AddedChoices({
  list,
  locked,
  onPick,
}: {
  list: readonly string[]
  locked: boolean
  onPick: (name: string) => void
}) {
  const names = useAddedToolNames().filter((n) => n !== 'talos-app' && !list.includes(n))
  if (names.length === 0 || list.length >= MCP_ALLOW_MAX) return null
  return (
    <div className="flex flex-col gap-1" data-testid="mcp-allow-added">
      <span>Tools you added</span>
      <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label="Tools you added">
        {names.map((name) => (
          <li key={name} className="flex min-h-11 items-center justify-between gap-2 text-sm text-text">
            <span className="break-all">{name}</span>
            <Button variant="outline" disabled={locked} aria-label={`Allow ${name}`} onClick={() => onPick(name)}>
              Allow
            </Button>
          </li>
        ))}
      </ul>
    </div>
  )
}

export function McpAllow({
  value,
  locked,
  onChange,
  inherited,
}: {
  value: readonly string[] | undefined
  /** A sub-thread with no list of its own runs with its parent's: who it is from, that list, and the names the parent leaves out. */
  inherited?: { from: string; list: readonly string[]; dropped?: readonly string[] } | undefined
  locked: boolean
  /** `undefined` = no list. */
  onChange: (next: string[] | undefined) => Promise<unknown>
}) {
  const ids = { sw: useId(), add: useId() }
  const [text, setText] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const on = value !== undefined
  const list = value ?? []

  const add = async () => {
    const name = text.trim()
    if (!name) return
    if (name === 'talos-app') {
      setProblem('Talos is always allowed.')
      return
    }
    if (list.includes(name)) {
      setProblem(`${name} is already on the list.`)
      return
    }
    if (isMcpConnector(name)) {
      setProblem("Claude account connectors can't be given to a thread's own session.")
      return
    }
    if (list.length >= MCP_ALLOW_MAX) {
      setProblem(`The list holds up to ${MCP_ALLOW_MAX} tools.`)
      return
    }
    if (!McpAllowList.safeParse([name]).success) {
      setProblem("That name can't be used. A name is up to 80 characters, with no commas and no spaces at the ends.")
      return
    }
    setProblem(null)
    setText('')
    await onChange([...list, name])
  }

  return (
    <div className="flex flex-col gap-1 text-xs text-text-2" data-testid="mcp-allow">
      <div className="flex min-h-11 items-center justify-between gap-2">
        <label htmlFor={ids.sw} className="text-sm font-medium text-text">
          Limit tools
        </label>
        <Switch
          id={ids.sw}
          checked={on}
          disabled={locked}
          onCheckedChange={(v) => void onChange(v ? [...(inherited?.list ?? [])] : undefined)}
          data-testid="mcp-allow-switch"
        />
      </div>
      {!on && inherited && (
        <span data-testid="mcp-allow-inherited">
          Uses <span data-mask>{inherited.from}</span>’s list: Talos{inherited.list.map((n) => `, ${n}`).join('')}. Turn
          this on to set its own, starting from that list.
        </span>
      )}
      {!on && !inherited && <span>Off: this thread’s agent gets the tools it normally has.</span>}
      {on && inherited?.dropped && inherited.dropped.length > 0 && (
        <span role="status">
          Not given, because <span data-mask>{inherited.from}</span>’s list leaves them out:{' '}
          {inherited.dropped.join(', ')}.
        </span>
      )}
      {on && (
        <>
          <span>Only Talos and the tools you add here. Type each tool’s name, like github.</span>
          <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label="Allowed tools">
            {list.map((name) => (
              <li key={name} className="flex min-h-11 items-center justify-between gap-2 text-sm text-text">
                <span className="break-all">{name}</span>
                <Button
                  variant="outline"
                  disabled={locked}
                  aria-label={`Remove ${name}`}
                  onClick={() => void onChange(list.filter((n) => n !== name))}
                >
                  Remove
                </Button>
              </li>
            ))}
            {list.length === 0 && <li>No other tools.</li>}
          </ul>
          <AddedChoices list={list} locked={locked} onPick={(name) => void onChange([...list, name])} />
          <label htmlFor={ids.add}>Add a tool</label>
          <div className="flex gap-2">
            <Input
              id={ids.add}
              value={text}
              disabled={locked}
              autoCapitalize="off"
              spellCheck={false}
              onChange={(e) => {
                setProblem(null)
                setText(e.target.value)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void add()
              }}
            />
            <Button variant="outline" disabled={locked || !text.trim()} onClick={() => void add()}>
              Add
            </Button>
          </div>
          {problem && (
            <p role="alert" className="m-0 text-danger">
              {problem}
            </p>
          )}
        </>
      )}
    </div>
  )
}
