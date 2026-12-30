// Whether the agent in the agent folder (TALOS_AGENT_DIR) has never been set up: the one case where a
// new person is greeted (onboarding-hello.ts). Stricter than the kit's session-start hook
// (kit/hooks/_talos_session.py, onboarding_block and _onb_old_agent), which owns the interview's state. Fresh only when:
//   - CLAUDE.md is there and untuned (the shipped placeholder or the default render): the folder exists, nobody made it
//     their own;
//   - no wave of wiki/_onboarding-progress.md reads `done`;
//   - .agent-state/onboarding.json is missing, or says not_offered, or `later` at wave 1 (the hook writes `later` itself
//     the moment it first offers). in_progress, declined and done mean someone chose.
// Anything unreadable, odd or unknown is NOT fresh: nobody is greeted as new over an agent this cannot vouch for.
import { join } from 'node:path'
import { readSmallFile } from './small-file.ts'

const MAX_BYTES = 65_536
/** The kit's default persona line (kit/hooks/_talos_session.py `_ONB_DEFAULT_PERSONA`): in a CLAUDE.md nobody tuned. */
export const DEFAULT_PERSONA = 'A direct, capable assistant that remembers what the owner tells it.'
const PLACEHOLDER = '<!-- talos:placeholder -->'

function anyWaveDone(progress: string): boolean {
  return /^\|\s*[1-8]\s*\|[^|\n]*\|\s*done\s*\|/m.test(progress)
}

/** True only for an agent folder that shows no setup at all. */
export function agentNeverSetUp(agentDir: string | undefined): boolean {
  if (!agentDir) return false
  // the folder is there and holds the CLAUDE.md the installer renders: a mistyped or stale TALOS_AGENT_DIR is not fresh
  const claude = readSmallFile(join(agentDir, 'CLAUDE.md'), MAX_BYTES)
  if (claude.kind !== 'data') return false
  const untuned = claude.text.includes(PLACEHOLDER) || claude.text.includes(DEFAULT_PERSONA)
  if (!untuned) return false // someone made this agent their own
  const progress = readSmallFile(join(agentDir, 'wiki', '_onboarding-progress.md'), MAX_BYTES)
  if (progress.kind === 'invalid') return false
  if (progress.kind === 'data' && anyWaveDone(progress.text)) return false
  const state = readSmallFile(join(agentDir, '.agent-state', 'onboarding.json'), MAX_BYTES)
  // absent: the kit's "old agent" rule is the untuned CLAUDE.md and no wave above; anything odd is not fresh
  if (state.kind !== 'data') return state.kind === 'absent'
  let d: unknown
  try {
    d = JSON.parse(state.text)
  } catch {
    return false
  }
  if (typeof d !== 'object' || d === null) return false
  const { state: s, wave } = d as { state?: unknown; wave?: unknown }
  // `later` is what the hook writes the moment it first offers; with a wave past the first, someone answered
  return (s === 'not_offered' || s === 'later') && (wave === undefined || wave === 1)
}
