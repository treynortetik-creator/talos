// A helper (subagent) loads the project's instruction files by itself only in the agent folder. A thread with a folder of its own has them in
// its system prompt (worker/instruction-files.ts), which Claude Code does not hand on: a helper it started worked without them. The
// SubagentStart hook names the same files to each helper. A pointer, not the text: that would be paid for once per helper. The thread's own WORKER.md comes as
// text (at most 8,000 characters): it lies in the agent's folder, which a helper may not read without a card, and a project's not at all.
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { handedFiles } from '../worker/instruction-files.ts'

const helperRules = (files: readonly string[]): string =>
  `The rules of this thread's folder hold for you too. Read ${files.length === 1 ? 'this file' : 'these files'} first, before anything else (a later one is more specific): ${files.map((f) => JSON.stringify(f)).join(', ')}`

const threadRules = (own: string): string =>
  `The thread you work for has rules of its own (its WORKER.md, below). What they say about how to work holds for you too. Its state file and its answers to the owner are the thread's work, not yours.\n\n${own}`

export function withHelperRules(options: Options, own?: string): Options {
  const prompt = options.systemPrompt
  const append = prompt && typeof prompt === 'object' && 'append' in prompt ? prompt.append : undefined
  const files = handedFiles(append ?? '')
  // the thread's own rules first, as in its system prompt: the folder's are more specific
  const additionalContext = [
    ...(own === undefined ? [] : [threadRules(own)]),
    ...(files.length === 0 ? [] : [helperRules(files)]),
  ].join('\n\n')
  if (additionalContext === '') return options
  return {
    ...options,
    hooks: {
      ...options.hooks,
      SubagentStart: [
        ...(options.hooks?.SubagentStart ?? []),
        { hooks: [async () => ({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext } })] },
      ],
    },
  }
}
