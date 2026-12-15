// The "More" part of the Add a tool sheet: headers (web address) or environment values (command), and the sign-in client for a web address.
import { Button, Input } from '../../ui/index.ts'
import { ADD_TOOL_TEXT } from './add-tool-text.ts'
import { type Draft, newVar } from './form-logic.ts'

const label = 'text-sm font-medium text-text'

export function AddToolMore({
  draft,
  set,
  isHttp,
  ids,
}: {
  draft: Draft
  set: (patch: Partial<Draft>) => void
  isHttp: boolean
  ids: { clientId: string; clientSecret: string }
}) {
  const varsLabel = isHttp ? ADD_TOOL_TEXT.headers : ADD_TOOL_TEXT.env
  return (
    <div id="add-tool-more" className="flex flex-col gap-2" data-testid="add-tool-more">
      <span className={label}>{varsLabel}</span>
      {draft.vars.map((v) => (
        <div key={v.id} className="flex flex-wrap gap-2">
          <Input
            className="min-w-0 flex-1 basis-32"
            aria-label={`${varsLabel}: ${ADD_TOOL_TEXT.rowName}`}
            value={v.name}
            autoCapitalize="off"
            spellCheck={false}
            onChange={(e) => set({ vars: draft.vars.map((x) => (x.id === v.id ? { ...x, name: e.target.value } : x)) })}
          />
          <Input
            className="min-w-0 flex-1 basis-32"
            aria-label={`${varsLabel}: ${ADD_TOOL_TEXT.rowValue}`}
            value={v.value}
            type="password"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            onChange={(e) =>
              set({ vars: draft.vars.map((x) => (x.id === v.id ? { ...x, value: e.target.value } : x)) })
            }
          />
          <Button
            variant="outline"
            aria-label={`Remove row ${v.name || ''}`.trim()}
            onClick={() => set({ vars: draft.vars.filter((x) => x.id !== v.id) })}
          >
            ×
          </Button>
        </div>
      ))}
      <Button variant="outline" onClick={() => set({ vars: [...draft.vars, newVar()] })}>
        {ADD_TOOL_TEXT.addRow}
      </Button>
      {isHttp && (
        <>
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.clientId} className={label}>
              {ADD_TOOL_TEXT.clientId}
            </label>
            <Input
              id={ids.clientId}
              value={draft.clientId}
              autoCapitalize="off"
              spellCheck={false}
              onChange={(e) => set({ clientId: e.target.value })}
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.clientSecret} className={label}>
              {ADD_TOOL_TEXT.clientSecret}
            </label>
            <Input
              id={ids.clientSecret}
              value={draft.clientSecret}
              type="password"
              autoComplete="off"
              onChange={(e) => set({ clientSecret: e.target.value })}
            />
          </div>
        </>
      )}
    </div>
  )
}
