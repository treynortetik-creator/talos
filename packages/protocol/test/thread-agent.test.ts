import { expect, test } from 'vitest'
import { leadThreadFor, NO_CLAUDE_PARENT, settleAgentThreads, Thread, threadAgentIssue } from '../src/index.ts'

// A thread whose agent this build does not know, or cannot read, never turns into one of Claude's: not on reading it, not with thread
// sessions switched off, not by a tool and not by a later change.
test.each(['later_agent', 'ChatGPT', 7, ''])('the agent %j of a thread never turns into Claude', (agent) => {
  const made = { id: 'trip', name: 'Trip', kind: 'fixed', created_at: '2030-03-04T05:06:07.000Z' }
  const trip = Thread.parse({ ...made, agent })
  expect(trip.agent).toBeTruthy()
  const config = (t: typeof trip) => ({ threads: [t], default_thread: 'general', dedicated: { enabled: false } })
  expect(leadThreadFor(config(trip), 'trip')).toBe('trip')
  expect(settleAgentThreads(config(trip)).threads[0]).toMatchObject({ runtime: 'sdk', parent_id: NO_CLAUDE_PARENT })
  // an older Talos drops the name, and only the parent it was saved under is left
  const dropped = Thread.parse({ ...made, parent_id: NO_CLAUDE_PARENT })
  expect(leadThreadFor(config(dropped), 'trip')).toBe('trip')
  const offers = ['chatgpt']
  const claude = Thread.parse(made)
  expect(threadAgentIssue(config(trip), config(claude), { owner: true, offers })).not.toBeNull()
  expect(threadAgentIssue({ threads: [] }, config(trip), { owner: true, offers })).not.toBeNull()
  const chatgpt = config({ ...claude, agent: 'chatgpt' })
  expect(threadAgentIssue({ threads: [] }, chatgpt, { owner: true, offers })).toBeNull()
  expect(threadAgentIssue({ threads: [] }, chatgpt, { owner: false, offers })).not.toBeNull()
})
