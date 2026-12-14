import { useEffectiveAgentDraft } from './draftStore.ts'

/** True while there are edits not saved: the section and the Agent row in the Settings list both read it. */
export function useAgentUnsaved() {
  const { patch } = useEffectiveAgentDraft()
  return { names: Boolean(patch.agent || patch.owner), agent: Boolean(patch.default_thread || patch.timezone) }
}
