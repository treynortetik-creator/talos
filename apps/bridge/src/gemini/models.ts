// Gemini's models, from the list Google's program gives with a conversation. It also offers other companies' models and pairs of models;
// a Gemini thread has Gemini's own alone.
import type { AgentModel } from '../other-agents/agent.ts'

/** What Google says of them (antigravity.google/docs/models, December 2026), in words for people who don't write code. */
const LINES: Readonly<Record<string, string>> = {
  neon: 'Thinks the most, for hard work',
  carbon: 'Also for hard work',
  helium: 'Fast, for everyday work',
  hydrogen: 'Also fast, for everyday work',
}

type Listed = { value?: unknown; name?: unknown }

export function modelsFrom(options: Record<string, unknown>[]): AgentModel[] {
  const model = options.find((o) => o.id === 'model')
  const rows = Array.isArray(model?.options) ? (model.options as (Listed | null)[]) : []
  const own = rows.flatMap((r) => {
    const name = /^Gemini (?:[\d.]+ )?([A-Z][A-Za-z0-9 .-]{0,40})$/.exec(String(r?.name))?.[1]
    return typeof r?.value === 'string' && /^gemini-/.test(r.value) && name ? [{ id: r.value, name }] : []
  })
  // the one the program would take itself, else its first
  const first = own.find((m) => m.id === model?.currentValue) ?? own[0]
  return own.map((m) => {
    const line = LINES[m.name.toLowerCase()]
    return { ...m, ...(line ? { line } : {}), default: m === first, older: false }
  })
}
