// Ported from T3 Code (MIT) apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts @ a22a4f9bba
// Ported from T3 Code (MIT) apps/server/src/provider/CodexMcpElicitation.ts @ a22a4f9bba
import { stripVTControlCharacters } from 'node:util'
import { clipUnits, type SdkApprovalDecisionT, type SdkElicitationT } from '@talos-app/protocol'
import { z } from 'zod'

const nullableText = z.string().nullable().optional()
const nullableTextList = z.array(z.string()).nullable().optional()
const McpElicitationFormField = z.object({
  type: nullableText,
  title: nullableText,
  description: nullableText,
  default: z.json().optional(),
  enum: nullableTextList,
  enumNames: nullableTextList,
  oneOf: z
    .array(z.object({ const: z.string(), title: nullableText }))
    .nullable()
    .optional(),
})
const McpElicitationForm = z.object({
  properties: z.record(z.string(), McpElicitationFormField).optional(),
  required: nullableTextList,
})
type McpElicitationFormFieldT = z.infer<typeof McpElicitationFormField>

function mcpElicitationPersistenceDecision(value: string): 'acceptForSession' | 'persistent' | null {
  const normalized = value.toLowerCase()
  if (normalized.includes('session')) return 'acceptForSession'
  if (
    normalized.includes('always') ||
    normalized.includes('permanent') ||
    normalized.includes('forever') ||
    normalized.includes('persistent')
  ) {
    return 'persistent'
  }
  return null
}

type McpElicitationResponseInput = { readonly mode: string; readonly requestedSchema?: unknown }

function mcpElicitationFormFields(payload: McpElicitationResponseInput) {
  if (payload.mode === 'url') return undefined
  const form = McpElicitationForm.safeParse(payload.requestedSchema)
  return form.success ? form.data : undefined
}

function mcpElicitationFieldOptions(field: McpElicitationFormFieldT) {
  if (field.oneOf) return field.oneOf.map((option) => ({ value: option.const, label: option.title }))
  return (field.enum ?? []).map((value, index) => ({ value, label: field.enumNames?.[index] }))
}

function isMcpElicitationPersistenceField(key: string, field: McpElicitationFormFieldT): boolean {
  return (
    mcpElicitationPersistenceDecision(key) !== null ||
    key.toLowerCase() === 'persist' ||
    mcpElicitationPersistenceDecision(field.title ?? '') !== null ||
    mcpElicitationPersistenceDecision(field.description ?? '') !== null
  )
}

function toMcpElicitationResponse(payload: McpElicitationResponseInput, decision: SdkApprovalDecisionT) {
  if (decision === 'decline' || decision === 'cancel') return { action: decision } as const
  if (payload.mode === 'url') return { action: 'cancel' } as const

  const persist = decision === 'acceptForSession' ? 'session' : undefined
  const form = mcpElicitationFormFields(payload)
  const content = new Map<string, unknown>()
  for (const [key, field] of Object.entries(form?.properties ?? {})) {
    const options = mcpElicitationFieldOptions(field)
    const chosenOption = options.find((option) =>
      persist
        ? mcpElicitationPersistenceDecision(option.value) === decision
        : /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/i.test(
            option.value.trim(),
          ) && mcpElicitationPersistenceDecision(option.value) === null,
    )
    if (chosenOption) content.set(key, chosenOption.value)
    else if (field.type === 'boolean' && isMcpElicitationPersistenceField(key, field)) content.set(key, false)
    else if (field.default !== undefined && field.default !== null) content.set(key, field.default)
  }

  if (form?.required?.some((key) => !content.has(key))) return { action: 'cancel' } as const
  return {
    action: 'accept' as const,
    ...(persist ? { _meta: { persist } } : {}),
    ...(form ? { content: Object.fromEntries(content) } : {}),
  }
}

export const ELICITATION_OPTIONS = [
  { decision: 'cancel', label: 'Cancel' },
  { decision: 'decline', label: 'Decline' },
  { decision: 'acceptForSession', label: 'Always allow this session' },
  { decision: 'accept', label: 'Approve' },
] as const satisfies readonly { decision: SdkApprovalDecisionT; label: string }[]

type ClaudeMcpElicitationValue = string | number | boolean | string[]
type ElicitationAcceptance = { action: 'accept'; content: Record<string, ClaudeMcpElicitationValue> }

const isClaudeMcpElicitationValue = (value: unknown): value is ClaudeMcpElicitationValue =>
  typeof value === 'string' ||
  typeof value === 'number' ||
  typeof value === 'boolean' ||
  (Array.isArray(value) && value.every((item) => typeof item === 'string'))

const withoutSchemaDefaults = (schema: Record<string, unknown>): Record<string, unknown> => {
  const properties = schema.properties
  if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) return schema
  return {
    ...schema,
    properties: Object.fromEntries(
      Object.entries(properties).map(([key, field]) => [
        key,
        typeof field === 'object' && field !== null && !Array.isArray(field)
          ? Object.fromEntries(Object.entries(field).filter(([name]) => name !== 'default'))
          : field,
      ]),
    ),
  }
}

// The card collects consent only; schema defaults must never grant unseen permissions.
export function claudeMcpElicitationAcceptance(request: SdkElicitationT): ElicitationAcceptance | undefined {
  if (request.mode === 'url' || request.requestedSchema === undefined) return undefined
  const response = toMcpElicitationResponse(
    { mode: 'form', requestedSchema: withoutSchemaDefaults(request.requestedSchema) },
    'accept',
  )
  // The helper leaves content out when the schema is not a form it can read.
  if (response.action !== 'accept' || !response.content) return undefined
  const content: Array<[string, ClaudeMcpElicitationValue]> = []
  for (const [key, value] of Object.entries(response.content)) {
    if (!isClaudeMcpElicitationValue(value)) return undefined
    content.push([key, value])
  }
  return { action: 'accept', content: Object.fromEntries(content) }
}

export function elicitationGrantKey(serverName: string, message: string): string {
  // The boundary must be the first NUL, even if the server name itself contains one.
  return `${serverName.replaceAll('%', '%25').replaceAll('\0', '%00')}\0${message}`
}

export function elicitationResult(
  decision: SdkApprovalDecisionT,
  acceptance: ElicitationAcceptance | undefined,
): ElicitationAcceptance | { action: 'decline' | 'cancel' } {
  if (decision === 'decline' || decision === 'cancel') return { action: decision }
  return acceptance ?? { action: 'cancel' }
}

export function elicitationRefusalLine(request: SdkElicitationT): string {
  const server = clipUnits(stripVTControlCharacters(request.serverName).replace(/\s+/gu, ' ').trim(), 120)
  return `Cancelled ${request.mode} request from ${server || 'an unnamed server'} because it requires more than consent.`
}
