// ChatGPT's models, from Codex's own list (`model/list`: no message, nothing of the plan is used). The newest of each family goes by the
// family's name ("Sol"); older ones keep their number.
import type { AgentModel } from '../other-agents/agent.ts'

/** Codex's own descriptions, in words for people who don't write code. A family not named here has Codex's words. */
const LINES: Readonly<Record<string, string>> = {
  astra: 'The strongest',
  sol: 'Fast, for everyday work',
  terra: 'Good with pictures and screens',
  luna: 'Quick, for easy things',
}
const LINE_MAX = 120

type Listed = { id?: unknown; displayName?: unknown; description?: unknown; hidden?: unknown; isDefault?: unknown }

/** `gpt-6.2-sol`: the family and its number. */
function familyOf(id: string): { family: string; number: string; at: number } | null {
  const [, major, minor = '0', family] = /^gpt-(\d+)(?:\.(\d+))?-([a-z]+)$/.exec(id) ?? []
  if (!major || !family) return null
  return { family, number: minor === '0' ? major : `${major}.${minor}`, at: Number(major) * 1000 + Number(minor) }
}

/** The answer to `model/list` as the app shows it, in Codex's order; what cannot be read is left out. */
export function modelsFrom(answer: unknown): AgentModel[] {
  const data = (answer as { data?: unknown } | null)?.data
  const rows = (Array.isArray(data) ? (data as (Listed | null)[]) : []).flatMap((m) =>
    m && typeof m.id === 'string' && m.hidden !== true ? [{ m, id: m.id, of: familyOf(m.id) }] : [],
  )
  return rows.map(({ m, id, of }) => {
    const older = of !== null && rows.some((r) => r.of?.family === of.family && r.of.at > of.at)
    const name = of && `${of.family.charAt(0).toUpperCase()}${of.family.slice(1)}${older ? ` ${of.number}` : ''}`
    const said = typeof m.description === 'string' ? m.description.trim().replace(/\.$/, '') : ''
    const line = older ? '' : ((of && LINES[of.family]) ?? said)
    return {
      id,
      name: name ?? (typeof m.displayName === 'string' && m.displayName ? m.displayName : id),
      ...(line && line.length <= LINE_MAX ? { line } : {}),
      default: m.isDefault === true,
      older,
    }
  })
}
