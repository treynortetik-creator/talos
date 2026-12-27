import { expect, test } from 'vitest'
import cases from '../fixtures/projects.json'
import {
  clearArchivedSessions,
  dedicatedPatchIssue,
  leadThreadFor,
  otherAgent,
  PROJECT_PARENT,
  projectIssue,
  projectKey,
  projectOf,
  settleAgentThreads,
  settleProjects,
  stampProjects,
  Thread,
  type ThreadT,
  UNREADABLE_AGENT,
} from '../src/index.ts'

const made = { id: 'site', name: 'Site', kind: 'fixed', created_at: '2030-03-04T05:06:07.000Z' }
const config = (t: object) => ({ threads: [Thread.parse({ ...made, ...t })], default_thread: 'general' })

test.each(cases.threads)('$thread is read as $key, from the file and by the schema', ({ thread, key }) => {
  for (const t of [thread, config(thread).threads[0]]) {
    const p = projectOf(t)
    expect(p ? projectKey(p) : null).toBe(key)
  }
})

test('a project is never Main’s, keeps its mark when an older Talos drops it, and is the owner’s alone to make', () => {
  const cwd = '/home/alex/Documents/Site'
  const project = settleProjects(config({ session_opts: { cwd, project: true } }))
  expect(project.threads[0]).toMatchObject({ session: 'dedicated', parent_id: PROJECT_PARENT })
  expect(leadThreadFor({ ...project, dedicated: { enabled: false } }, 'site')).toBe('site')
  const dropped = settleProjects(config({ parent_id: PROJECT_PARENT, session_opts: { cwd } }))
  expect(dropped.threads[0]?.session_opts?.project).toBe(true)
  const plain = config({ session_opts: { cwd } })
  const makes = (owner: boolean, macSupports: boolean) => projectIssue(plain, project, { owner, macSupports }) === null
  expect([makes(true, true), makes(false, true), makes(true, false)]).toEqual([true, false, false])
  expect(projectIssue(project, plain, { owner: false, macSupports: true })).not.toBeNull()
  const early = config({ session_opts: { cwd, project: true, project_since: '1960-01-01T00:00:00.000Z' } })
  const fresh = stampProjects(plain, early)
  const got = [project, early, fresh].map((was) => stampProjects(was, project, { thread: 'site', at: 0 }))
  const since = [fresh, ...got].map((c) => projectOf(c.threads[0])?.since?.slice(0, 4)).join()
  expect(since).toBe(',,1960,1970')
  const chatgpt = settleProjects(settleAgentThreads(config({ agent: 'chatgpt', session_opts: { cwd, project: true } })))
  expect(projectIssue(plain, chatgpt, { owner: true, macSupports: true })).toBeNull()
  const { agent, session_opts, ...left } = chatgpt.threads[0] as ThreadT
  expect([otherAgent(left), projectOf(left)?.lookup]).toEqual([UNREADABLE_AGENT, true])
  // an archived one keeps its own session: an older Mac gives a restored thread without one to Main
  const archived = settleProjects(clearArchivedSessions(config({ ...project.threads[0], archived: true })))
  expect(archived.threads[0]).toMatchObject({ session: 'dedicated', parent_id: PROJECT_PARENT })
  expect(dedicatedPatchIssue(project, archived)).toBeNull()
})
