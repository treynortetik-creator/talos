// Ported from t3code apps/server/src/provider/ClaudeModelCatalog.ts, commit a154aa719262b714f65e043f020516cfb3764ef1, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// Which models the installed Claude Code offers, and the effort levels of each, as it says itself (the SDK's `supportedModels()`). There is
// no list of models kept here: a newer Claude brings its new ones by itself, and an older one names only what it knows.
import { MAX_SUPPORTED_MODELS, ModelValue, type SupportedModelT } from '@talos-app/protocol'

/** One model as the SDK lists it. Every field is checked: an older Claude Code leaves some out. */
type ReportedModel = {
  value?: unknown
  resolvedModel?: unknown
  displayName?: unknown
  description?: unknown
  supportedEffortLevels?: unknown
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

function stripClaudeContextWindowSuffix(value: string): string {
  return value.replace(/\[[^\]]*\]$/, '').trim()
}

/** The reported models (T3's claudeReportedModels, without its own catalog): one row per model, only names `/model` can take. */
export function supportedModelsFrom(reported: readonly unknown[]): SupportedModelT[] {
  const known = new Set<string>()
  const models: SupportedModelT[] = []
  for (const row of reported) {
    if (models.length >= MAX_SUPPORTED_MODELS) break
    const info = (row ?? {}) as ReportedModel
    const slug = text(info.value)
    // `default` is Claude Code's pointer at its own default model, not a model.
    if (slug === 'default' || !ModelValue.safeParse(slug).success) continue
    const ids = [slug, text(info.resolvedModel)]
      .map((id) => stripClaudeContextWindowSuffix(id).toLowerCase())
      .filter((id) => id.length > 0)
    if (ids.some((id) => known.has(id))) continue
    for (const id of ids) known.add(id)
    const levels = Array.isArray(info.supportedEffortLevels) ? info.supportedEffortLevels : []
    const line = text(info.description)
    models.push({
      value: slug,
      label: (text(info.displayName) || slug).slice(0, 60),
      efforts: levels.filter((e): e is string => typeof e === 'string' && e.length > 0 && e.length <= 16).slice(0, 8),
      ...(line && line.length <= 120 ? { line } : {}),
    })
  }
  return models
}

/** Asks the session. Undefined when it cannot say (an older SDK, no answer in time, an empty list): unknown is not "none". */
export async function askSupportedModels(
  q: { supportedModels?: () => Promise<unknown> },
  within: <T>(p: Promise<T>) => Promise<T>,
): Promise<SupportedModelT[] | undefined> {
  if (!q.supportedModels) return undefined
  try {
    const got = await within(q.supportedModels())
    const models = Array.isArray(got) ? supportedModelsFrom(got) : []
    return models.length > 0 ? models : undefined
  } catch {
    return undefined
  }
}
