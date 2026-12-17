// @vitest-environment node
import { AgentConfig, resolveThreadsPatch, subThreadPatchIssue, type ThreadT } from '@talos-app/protocol'
import { loadExampleConfig } from '@talos-app/testkit'
import { describe, expect, it } from 'vitest'
import { withArchiveToggled } from '../../src/features/threads/archiveTree.ts'
import { wireThreads } from '../../src/features/threads/manage/useThreadPatch.ts'

const mk = (id: string, order: number, extra: Partial<ThreadT> = {}): ThreadT =>
  ({
    id,
    name: id,
    kind: 'fixed',
    order,
    notify: 'all',
    archived: false,
    created_at: '2026-10-28T00:00:00.000Z',
    ...extra,
  }) as ThreadT
function cfg(threads: ThreadT[]) {
  const base = loadExampleConfig('default')
  return AgentConfig.parse({ ...base, threads: [...base.threads, ...threads] })
}
function macVerdict(before: ReturnType<typeof cfg>, id: string) {
  const list = withArchiveToggled(before.threads as ThreadT[], id)
  const wire = wireThreads(list, true, { base: before.threads as ThreadT[] })
  const after = { ...before, threads: resolveThreadsPatch(before.threads, wire) as ThreadT[] }
  return { issue: subThreadPatchIssue(before, after, { macSupports: true }), after: after.threads as ThreadT[] }
}

describe('archive / restore on a thread tree builds a patch the Mac accepts', () => {
  it('Archive on a parent takes its live sub-threads with it', () => {
    const c = cfg([mk('project', 10), mk('docs', 11, { parent_id: 'project' })])
    const { issue, after } = macVerdict(c, 'project')
    expect(issue).toBeNull()
    expect(after.find((t) => t.id === 'docs')?.archived).toBe(true)
    expect(after.find((t) => t.id === 'project')?.archived).toBe(true)
  })
  it('Restore on a sub-thread under an archived parent restores the parent too', () => {
    const c = cfg([mk('project', 10, { archived: true }), mk('docs', 11, { parent_id: 'project', archived: true })])
    const { issue, after } = macVerdict(c, 'docs')
    expect(issue).toBeNull()
    expect(after.find((t) => t.id === 'docs')?.archived).toBe(false)
    expect(after.find((t) => t.id === 'project')?.archived).toBe(false)
  })
  it('Restore on a parent leaves its archived sub-threads archived', () => {
    const c = cfg([mk('project', 10, { archived: true }), mk('docs', 11, { parent_id: 'project', archived: true })])
    const { issue, after } = macVerdict(c, 'project')
    expect(issue).toBeNull()
    expect(after.find((t) => t.id === 'docs')?.archived).toBe(true)
  })
})
