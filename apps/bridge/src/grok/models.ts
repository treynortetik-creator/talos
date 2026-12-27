// Grok's models, from the list xAI's program gives with a conversation. It also offers other companies' models and one that picks among them
// all ("Auto"); a Grok thread has Grok's own alone.
import type { AgentModel } from '../other-agents/agent.ts'

type Listed = { value?: unknown; name?: unknown }

export function modelsFrom(options: Record<string, unknown>[]): AgentModel[] {
  const model = options.find((o) => o.id === 'model')
  const rows = Array.isArray(model?.options) ? (model.options as (Listed | null)[]) : []
  const own = rows.flatMap((r) => {
    const name = /^Grok [\w .()-]{1,40}$/.exec(String(r?.name))?.[0]
    return typeof r?.value === 'string' && /^grok-/.test(r.value) && name ? [{ id: r.value, name }] : []
  })
  // the one the program would take itself, else its first
  const first = own.find((m) => m.id === model?.currentValue) ?? own[0]
  return own.map((m) => ({ ...m, default: m === first, older: false }))
}
