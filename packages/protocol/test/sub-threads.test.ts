// Sub-threads: `Thread.parent_id` reads tolerantly and survives a partial thread patch; the write rule keeps the tree one
// level deep, waits for the Mac app, and keeps a sub-thread's folder and MCP list inside its parent's; inheritance fills
// only what the sub-thread left unset.
import { describe, expect, it } from 'vitest'
import {
  AgentConfig,
  type AgentConfigT,
  effectiveSessionOpts,
  folderInside,
  leadPostThreads,
  leadReadThreads,
  leadThreadFor,
  parentThread,
  resolveThreadsPatch,
  subThreadPatchIssue,
  subThreadWarnings,
} from '../src/index.ts'
import { loadExample } from './helpers.ts'

const yes = { macSupports: true }

function withThreads(extra: Array<Record<string, unknown>>): AgentConfigT {
  const base = loadExample('default')
  const created_at = '2026-01-01T00:00:00Z'
  return AgentConfig.parse({
    ...base,
    threads: [...base.threads, ...extra.map((t) => ({ kind: 'fixed', created_at, ...t }))],
  })
}

const project = {
  id: 'project',
  name: 'Project',
  session_opts: { cwd: '/home/alex/code', mcp_allow: ['github', 'linear'] },
}
const docs = { id: 'docs', name: 'Docs', parent_id: 'project' }

describe('the parent_id field', () => {
  it('reads a value that is not a thread id as none, never failing the config', () => {
    const cfg = withThreads([project, { ...docs, parent_id: 'Not An Id' }])
    expect(cfg.threads.find((t) => t.id === 'docs')?.parent_id).toBeUndefined()
  })

  it('survives a thread patch that leaves it out (an older app renaming the thread)', () => {
    const cfg = withThreads([project, docs])
    const patched = resolveThreadsPatch(
      cfg.threads,
      cfg.threads.map(({ parent_id: _p, ...t }) => (t.id === 'docs' ? { ...t, name: 'Docs site' } : t)),
    ) as Array<Record<string, unknown>>
    expect(patched.find((t) => t.id === 'docs')).toMatchObject({ name: 'Docs site', parent_id: 'project' })
  })
})

describe('subThreadPatchIssue', () => {
  const before = withThreads([project, { id: 'docs', name: 'Docs' }])

  it('refuses a new parent while the Mac app does not support sub-threads', () => {
    expect(subThreadPatchIssue(before, withThreads([project, docs]), { macSupports: false })).toMatch(/updated/)
  })

  it('refuses a missing, archived or system parent, and itself as parent', () => {
    expect(subThreadPatchIssue(before, withThreads([project, { ...docs, parent_id: 'nope' }]), yes)).toMatch(
      /no thread/,
    )
    const archived = withThreads([{ ...project, archived: true }, docs])
    expect(
      subThreadPatchIssue(
        withThreads([
          { ...project, archived: true },
          { id: 'docs', name: 'Docs' },
        ]),
        archived,
        yes,
      ),
    ).toMatch(/archived/)
    expect(subThreadPatchIssue(before, withThreads([project, { ...docs, parent_id: 'inbox' }]), yes)).toMatch(/inbox/)
    expect(subThreadPatchIssue(before, withThreads([project, { ...docs, parent_id: 'docs' }]), yes)).toMatch(
      /own parent/,
    )
  })

  it('keeps the tree one level deep, both ways round', () => {
    const notes = { id: 'notes', name: 'Notes' }
    const twoDeep = withThreads([project, docs, { ...notes, parent_id: 'docs' }])
    expect(subThreadPatchIssue(withThreads([project, docs, notes]), twoDeep, yes)).toMatch(/one level/)
    // a parent with sub-threads can't itself be put under another thread
    const parentMoved = withThreads([{ ...project, parent_id: 'notes' }, docs, notes])
    expect(subThreadPatchIssue(withThreads([project, docs, notes]), parentMoved, yes)).toMatch(/one level/)
  })

  it("keeps a sub-thread's folder inside its parent's", () => {
    const outside = withThreads([project, { ...docs, session_opts: { cwd: '/home/alex/other' } }])
    expect(subThreadPatchIssue(before, outside, yes)).toMatch(/inside "project"'s folder/)
    const same = withThreads([project, { ...docs, session_opts: { cwd: '/home/alex/code' } }])
    expect(subThreadPatchIssue(before, same, yes)).toMatch(/inside "project"'s folder/)
    const sibling = withThreads([project, { ...docs, session_opts: { cwd: '/home/alex/code-two' } }])
    expect(subThreadPatchIssue(before, sibling, yes)).toMatch(/inside "project"'s folder/)
    const inside = withThreads([project, { ...docs, session_opts: { cwd: '/home/alex/code/docs' } }])
    expect(subThreadPatchIssue(before, inside, yes)).toBeNull()
  })

  it('refuses archiving or removing a parent while a live sub-thread still depends on it', () => {
    const cfg = withThreads([project, docs])
    expect(subThreadPatchIssue(cfg, withThreads([{ ...project, archived: true }, docs]), yes)).toMatch(
      /archive its sub-threads/,
    )
    expect(subThreadPatchIssue(cfg, withThreads([docs]), yes)).toMatch(/no thread "project"/)
    // archiving both together, or the sub-thread alone, is fine
    expect(
      subThreadPatchIssue(
        cfg,
        withThreads([
          { ...project, archived: true },
          { ...docs, archived: true },
        ]),
        yes,
      ),
    ).toBeNull()
    expect(
      subThreadPatchIssue(cfg, withThreads([project, { ...docs, archived: true }]), { macSupports: false }),
    ).toBeNull()
  })

  it('refuses restoring a sub-thread whose parent is still archived', () => {
    const both = withThreads([
      { ...project, archived: true },
      { ...docs, archived: true },
    ])
    expect(subThreadPatchIssue(both, withThreads([{ ...project, archived: true }, docs]), yes)).toMatch(/archived/)
  })

  it("lets a parent's MCP list get narrower without Mac support, never wider", () => {
    const cfg = withThreads([project, docs])
    const no = { macSupports: false }
    const narrower = withThreads([{ ...project, session_opts: { ...project.session_opts, mcp_allow: [] } }, docs])
    expect(subThreadPatchIssue(cfg, narrower, no)).toBeNull()
    const wider = withThreads([
      { ...project, session_opts: { ...project.session_opts, mcp_allow: ['github', 'linear', 'gmail'] } },
      docs,
    ])
    expect(subThreadPatchIssue(cfg, wider, no)).toMatch(/updated/)
    const moved = withThreads([
      { ...project, session_opts: { ...project.session_opts, cwd: '/home/alex/other' } },
      docs,
    ])
    expect(subThreadPatchIssue(cfg, moved, no)).toMatch(/updated/)
  })

  it("gives a sub-thread no MCP server its parent's list leaves out", () => {
    const wider = withThreads([project, { ...docs, session_opts: { mcp_allow: ['github', 'gmail'] } }])
    expect(subThreadPatchIssue(before, wider, yes)).toMatch(/"gmail"/)
    const narrower = withThreads([project, { ...docs, session_opts: { mcp_allow: ['github'] } }])
    expect(subThreadPatchIssue(before, narrower, yes)).toBeNull()
  })
})

describe('a sub-thread with its own folder outside its parent', () => {
  const own = { ...docs, session: 'dedicated', session_opts: { cwd: '/home/alex/talos-repo' } }
  const _outside = withThreads([project, own])
  const base = withThreads([project, { id: 'docs', name: 'Docs' }])
  const supports = { macSupports: true, ownFolder: true }
  it('is not widened to a sub-thread without its own session, or to relative and dotted paths', () => {
    const shared = withThreads([project, { ...docs, session_opts: { cwd: '/home/alex/talos-repo' } }])
    expect(subThreadPatchIssue(base, shared, supports)).toMatch(/inside "project"'s folder/)
    expect(subThreadWarnings(shared)).toEqual([])
    for (const cwd of ['talos-repo', '/home/alex/code/../talos-repo', '~/talos-repo']) {
      const odd = withThreads([project, { ...own, session_opts: { cwd } }])
      expect(subThreadPatchIssue(base, odd, supports)).toMatch(/inside "project"'s folder/)
    }
  })
})

describe('effectiveSessionOpts', () => {
  it('inherits nothing from an archived or missing parent, and fails closed on MCP servers', () => {
    for (const cfg of [withThreads([{ ...project, archived: true }, docs]), withThreads([docs])]) {
      expect(parentThread(cfg, 'docs')).toBeUndefined()
      expect(effectiveSessionOpts(cfg, 'docs')).toEqual({
        model: 'inherit',
        inherited: [],
        mcp_allow: [],
        orphaned: true,
      })
    }
    // its own list still stands
    const own = withThreads([
      { ...project, archived: true },
      { ...docs, session_opts: { mcp_allow: ['github'] } },
    ])
    expect(effectiveSessionOpts(own, 'docs').mcp_allow).toEqual(['github'])
  })

  it("narrows a sub-thread's own list to its parent's, whoever wrote the config", () => {
    const cfg = withThreads([project, { ...docs, session_opts: { mcp_allow: ['github', 'gmail', 'slack'] } }])
    expect(effectiveSessionOpts(cfg, 'docs')).toMatchObject({ mcp_allow: ['github'], dropped: ['gmail', 'slack'] })
  })
})

describe('folderInside', () => {
  it('refuses . and .. segments that could lead back out', () => {
    expect(folderInside('/home/alex/code/../other', '/home/alex/code')).toBe(false)
    expect(folderInside('/home/alex/code/.', '/home/alex/code')).toBe(false)
    expect(folderInside('/home/alex/code/./docs', '/home/alex/code')).toBe(false)
  })
})

describe('who answers a sub-thread, and where a lead may post and read', () => {
  const lanes = () =>
    AgentConfig.parse({
      ...withThreads([]),
      dedicated: { enabled: true },
      threads: [
        ...withThreads([]).threads,
        ...[
          { id: 'trip', name: 'Trip', session: 'dedicated' },
          { id: 'packing', name: 'Packing', parent_id: 'trip' },
          { id: 'visas', name: 'Visas', parent_id: 'trip', session: 'dedicated' },
          { id: 'old', name: 'Old', parent_id: 'trip', archived: true },
          { id: 'notes', name: 'Notes' },
          { id: 'drafts', name: 'Drafts', parent_id: 'notes' },
        ].map((t) => ({ kind: 'fixed', created_at: '2026-01-01T00:00:00Z', ...t })),
      ],
    })

  it("sends a sub-thread without its own lead to its parent's lead, and nothing else", () => {
    const cfg = lanes()
    expect(leadThreadFor(cfg, 'trip')).toBe('trip')
    expect(leadThreadFor(cfg, 'packing')).toBe('trip')
    expect(leadThreadFor(cfg, 'visas')).toBe('visas')
    expect(leadThreadFor(cfg, 'old')).toBeUndefined()
    expect(leadThreadFor(cfg, 'drafts')).toBeUndefined() // its parent has no lead: main answers
    expect(leadThreadFor({ ...cfg, dedicated: { enabled: false } }, 'packing')).toBeUndefined()
    // main's front doors are main's, whatever their parent (only a hand edit makes this)
    const general = { ...cfg, threads: cfg.threads.map((t) => (t.id === 'general' ? { ...t, parent_id: 'trip' } : t)) }
    expect(leadThreadFor(general, 'general')).toBeUndefined()
    expect(leadPostThreads(general, 'trip')).toEqual(['trip', 'packing'])
    expect(leadReadThreads(general, 'trip')).toEqual(['trip', 'packing', 'visas', 'old'])
  })

  it('lets a lead post in its own thread and the live sub-threads it answers, never a led or archived one', () => {
    const cfg = lanes()
    expect(leadPostThreads(cfg, 'trip')).toEqual(['trip', 'packing'])
    expect(leadPostThreads(cfg, 'visas')).toEqual(['visas'])
    expect(leadPostThreads(cfg, 'notes')).toEqual([])
  })
})
