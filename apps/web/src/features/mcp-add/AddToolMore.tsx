// The "More" part of the Add a tool sheet: headers (web address) or environment values (command), and the sign-in client for a web address.
import { Button, Input } from '../../ui/index.ts'
import { ADD_TOOL_TEXT } from './add-tool-text.ts'
import { type Draft, newVar } from './form-logic.ts'

const label = 'text-sm font-medium text-text'

/** The sign-in client secret: typed by hand here, and for a tool copied from Claude's setup (AddToolFromClaude.tsx). */
export function ClientSecretField({
  id,
  value,
  onChange,
  describedBy,
}: {
  id: string
  value: string
  onChange: (value: string) => void
  describedBy?: string
}) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className={label}>
        {ADD_TOOL_TEXT.clientSecret}
      </label>
      <Input
        id={id}
        value={value}
        type="password"
        autoComplete="off"
        aria-describedby={describedBy}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  )
}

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
          <ClientSecretField
            id={ids.clientSecret}
            value={draft.clientSecret}
            onChange={(clientSecret) => set({ clientSecret })}
          />
        </>
      )}
    </div>
  )
}
