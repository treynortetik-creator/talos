// The signed reads' fixtures (read aloud, the folder picker, the Files pane, the bug reporter's Mac context): one part of
// gen-fixtures.ts, kept apart so that file stays under the size budget. The helpers are gen-fixtures.ts's own, passed in.
type Frame = Record<string, unknown>
export type FixtureHelpers = {
  env: (type: string, n: number) => Frame
  ulid: (n: number) => string
  msgId: (n: number) => string
  mdId: (n: number) => string
  owner: Frame
  SHA: string
}

export function waitingFixtures({ env, ulid, owner }: FixtureHelpers): {
  unsigned: Record<string, Frame>
  signed: Record<string, Frame>
} {
  const unsigned: Record<string, Frame> = {}
  const signed: Record<string, Frame> = {}
  // the owner began to type into a sleeping thread
  signed['thread.warm'] = { ...env('thread.warm', 900), thread_id: 'general', ...owner }
  // a waiting message's new words, and what still waits afterwards
  signed['waiting.request'] = {
    ...env('waiting.request', 236),
    request_id: ulid(237),
    thread_id: 'general',
    op: 'replace',
    message_id: `m_${ulid(238)}`,
    text: 'Book the hostel',
    ...owner,
  }
  unsigned['waiting.result'] = {
    ...env('waiting.result', 239),
    request_id: ulid(237),
    thread_id: 'general',
    items: [{ message_id: `m_${ulid(238)}`, editable: true }],
    outcome: 'done',
  }
  // a list the agent made: ticked by the owner, answered, and told to every app
  const widget = {
    id: `wd_${ulid(910)}`,
    title: 'Packing for Friday',
    elements: [{ type: 'list', items: [{ text: 'Passport', done: true, at: '2026-11-01T18:01:00.000Z' }] }],
    thread_id: 'general',
    created_at: '2026-11-01T18:00:00.000Z',
    updated_at: '2026-11-01T18:01:00.000Z',
  }
  signed['widget.request'] = {
    ...env('widget.request', 911),
    request_id: ulid(912),
    widget_id: widget.id,
    ticks: [{ element: 0, item: 0, text: 'Passport', done: true }],
    ...owner,
  }
  unsigned['widget.result'] = { ...env('widget.result', 913), request_id: ulid(912), widget }
  unsigned['widget.state'] = {
    ...env('widget.state', 914),
    ids: [widget.id],
    widget,
    runs: [{ at: '2026-11-02T01:00:00.000Z', name: 'Plan for tomorrow' }],
  }
  unsigned['widget.ticks'] = {
    ...env('widget.ticks', 915),
    widget_id: widget.id,
    ticks: [{ element: 0, item: 0, text: 'Passport', done: true, at: '2026-11-01T18:01:00.000Z' }],
  }
  return { unsigned, signed }
}

export function folderDropFixtures({ env, ulid, owner }: FixtureHelpers): {
  unsigned: Record<string, Frame>
  signed: Record<string, Frame>
} {
  const unsigned: Record<string, Frame> = {}
  const signed: Record<string, Frame> = {}
  // a folder dropped in the Mac app: counted first, then copied under the name it got
  signed['files.folder'] = {
    ...env('files.folder', 446),
    request_id: ulid(447),
    thread_id: 'general',
    op: 'copy',
    drop: '5F0C2E7A9B1D4C3E8A6F7B2D1E9C0A54',
    ...owner,
  }
  unsigned['files.folder_result'] = {
    ...env('files.folder_result', 448),
    request_id: ulid(447),
    thread_id: 'general',
    op: 'copy',
    name: 'Family recipes (2)',
    place: 'Documents › Kitchen',
    files: 38,
    bytes: 12_400_000,
    left_out: 3,
  }
  return { unsigned, signed }
}

export function readFixtures({ env, ulid, msgId, mdId, owner, SHA }: FixtureHelpers): {
  unsigned: Record<string, Frame>
  signed: Record<string, Frame>
} {
  const unsigned: Record<string, Frame> = {}
  const signed: Record<string, Frame> = {}
  // card.code (frames-cards.ts): a pairing code, made up here on an example host
  unsigned['card.code'] = {
    ...env('card.code', 151),
    ref: ulid(152),
    card_id: `c_${ulid(153)}`,
    code: `talos-link:relay.example.com/cn_${ulid(154).slice(0, 22).toLowerCase()}/${'A'.repeat(43)}`,
  }
  // thread.done (frames-thread-done.ts): the `since` of the needs_you it was made on
  unsigned['thread.done'] = { ...env('thread.done', 38), thread_id: 'general', since: '2026-10-28T15:32:10.120Z' }
  // nyx.connect / nyx.callback (frames-nyx.ts): a made-up state, issuer and code
  unsigned['nyx.connect'] = {
    ...env('nyx.connect', 420),
    state: 'N'.repeat(43),
    consumer: 'memory',
    client_id: 'client-example',
    issuer: 'https://nyx.example.com',
  }
  unsigned['nyx.callback'] = {
    ...env('nyx.callback', 421),
    state: 'N'.repeat(43),
    code: 'code-example',
    iss: 'https://nyx.example.com',
  }
  signed['readiness.request'] = { ...env('readiness.request', 410), request_id: ulid(411), ...owner }
  unsigned['readiness.response'] = {
    ...env('readiness.response', 412),
    request_id: ulid(411),
    report: {
      claude: { found: true, tooOld: false },
      account: { signedIn: true, planLabel: 'Claude Pro Subscription', problem: null },
    },
  }
  signed['speak.request'] = {
    ...env('speak.request', 132),
    request_id: ulid(133),
    message_id: msgId(2),
    thread_id: 'general',
    fresh: true,
    ...owner,
  }
  unsigned['speak.result'] = {
    ...env('speak.result', 134),
    request_id: ulid(133),
    state: 'ready',
    media: {
      media_id: mdId(135),
      kind: 'audio',
      role: 'voice_reply',
      mime: 'audio/mp4',
      name: 'read-aloud.m4a',
      size: 48213,
      sha256: SHA,
    },
    chars: 66,
    total_chars: 66,
    truncated: false,
  }

  signed['fs.list'] = {
    ...env('fs.list', 136),
    request_id: ulid(137),
    path: '/Users/alex/Projects',
    hidden: false,
    ...owner,
  }
  unsigned['fs.listing'] = {
    ...env('fs.listing', 138),
    request_id: ulid(137),
    home: '/Users/alex',
    agent_dir: '/Users/alex/talos-agent',
    path: '/Users/alex/Projects',
    parent: '/Users/alex',
    entries: [{ name: 'alpha' }, { name: 'beta' }],
    more: 0,
  }
  signed['files.list'] = {
    ...env('files.list', 150),
    request_id: ulid(151),
    thread_id: 'general',
    path: 'docs',
    ...owner,
  }
  unsigned['files.listing'] = {
    ...env('files.listing', 152),
    request_id: ulid(151),
    thread_id: 'general',
    root: '/Users/alex/talos-agent',
    path: 'docs',
    entries: [
      { name: 'drafts', kind: 'dir' },
      { name: 'plan.md', kind: 'file', size: 120 },
    ],
    more: 0,
  }
  signed['files.read'] = {
    ...env('files.read', 153),
    request_id: ulid(154),
    thread_id: 'general',
    path: 'docs/plan.md',
    offset: 0,
    ...owner,
  }
  unsigned['files.file'] = {
    ...env('files.file', 155),
    request_id: ulid(154),
    thread_id: 'general',
    path: 'docs/plan.md',
    kind: 'text',
    size: 15,
    mtime: '2026-11-10T09:00:00.000Z',
    text: '# Plan\n\n1. Files\n',
    offset: 0,
    next_offset: null,
    truncated: false,
  }

  signed['bug.context'] = {
    ...env('bug.context', 140),
    request_id: ulid(141),
    lines: 200,
    ...owner,
  }
  unsigned['bug.context_result'] = {
    ...env('bug.context_result', 142),
    request_id: ulid(141),
    bridge_version: '0.4.2',
    claude_code: '2.1.312',
    recent_errors: ['web: TypeError: x is not a function'],
    logs: '2026-11-10T04:00:00.000Z info     bridge up',
  }

  // the thread's AGENTS.md in its settings: a read, a save against the sha the editor loaded, the file as the Mac has it
  signed['agents_md.read'] = {
    ...env('agents_md.read', 160),
    request_id: ulid(161),
    thread_id: 'general',
    ...owner,
  }
  signed['agents_md.write'] = {
    ...env('agents_md.write', 162),
    request_id: ulid(163),
    thread_id: 'general',
    text: '# Trip\n\nKeep the packing list in packing.md.\n',
    base_sha: 'a'.repeat(64),
    ...owner,
  }
  unsigned['agents_md.file'] = {
    ...env('agents_md.file', 164),
    request_id: ulid(163),
    thread_id: 'general',
    exists: true,
    sha: 'b'.repeat(64),
    text: '# Trip\n\nKeep the packing list in packing.md.\n',
    saved: true,
  }
  // an upload into a thread's folder: the file went up the media path, then the Mac is asked to put it in a folder
  signed['files.put'] = {
    ...env('files.put', 165),
    request_id: ulid(166),
    thread_id: 'general',
    dir: 'docs',
    name: 'plan.md',
    media: {
      media_id: 'md_01JBF3V7Q8K2M4N6P8R0S2T4AB',
      name: 'plan.md',
      mime: 'text/markdown',
      size: 7,
      sha256: 'c'.repeat(64),
      kind: 'file',
      role: 'attachment',
    },
    ...owner,
  }
  unsigned['files.put_result'] = {
    ...env('files.put_result', 167),
    request_id: ulid(166),
    thread_id: 'general',
    dir: 'docs',
    name: 'plan (2).md',
    size: 7,
  }
  // the Files sheet: the files sent in Talos, newest first; a name filter holding % and _ is matched as text
  signed['files.sent'] = {
    ...env('files.sent', 168),
    request_id: ulid(169),
    filters: { type: 'docs', name: '50%_plan', thread_ids: [], from: 'any', after: null, before: null },
    cursor: null,
    limit: 50,
    ...owner,
  }
  // Settings -> Memory folders: the agent folder's own folders by name, and the owner's pick
  signed['memory.folders'] = { ...env('memory.folders', 230), request_id: ulid(231), ...owner }
  signed['memory.roots_set'] = { ...env('memory.roots_set', 232), request_id: ulid(233), names: ['notes'], ...owner }
  unsigned['memory.folders_result'] = {
    ...env('memory.folders_result', 234),
    request_id: ulid(233),
    folders: [
      { name: 'journal', notes: 1 },
      { name: 'notes', notes: 2 },
    ],
    chosen: ['notes'],
    enabled: true,
    index: { state: 'ok', notes: 2 },
    saved: true,
  }
  // Memory -> Graph: notes as indexes, links as pairs of them
  signed['memory.graph'] = { ...env('memory.graph', 240), request_id: ulid(241), ...owner }
  unsigned['memory.graph_result'] = {
    ...env('memory.graph_result', 242),
    request_id: ulid(241),
    roots: [{ id: 'notes', label: 'Notes' }],
    nodes: [
      { r: 0, p: 'alpha.md', t: 'Alpha' },
      { r: 0, p: 'beta.md', t: 'Beta' },
    ],
    edges: [[0, 1]],
    total_nodes: 2,
    truncated: false,
  }
  // Settings -> Voice on this Mac: ask, start the download, remove, sample, pick
  signed['voice.local'] = {
    ...env('voice.local', 250),
    request_id: ulid(251),
    action: 'set',
    engine: 'local',
    voice: 'af_heart',
    ...owner,
  }
  unsigned['voice.local_result'] = {
    ...env('voice.local_result', 252),
    request_id: ulid(251),
    phase: 'installing',
    step: 'model',
    percent: 40,
    engine: 'local',
    voice: 'af_heart',
    using: 'say',
    has_command: false,
    need_mb: 1500,
    free_mb: 200000,
  }
  // Hands-free: the page asks for a pass, the Mac answers with it and the month so far
  signed.handsfree = {
    ...env('handsfree', 930),
    request_id: ulid(931),
    action: 'start',
    thread_id: 'general',
    ...owner,
  }
  unsigned['handsfree.result'] = {
    ...env('handsfree.result', 932),
    request_id: ulid(931),
    enabled: true,
    has_key: true,
    minutes: 42.5,
    usd: 1.35,
    cap_usd: 20,
    session_id: `hf_${ulid(933)}`,
    pass: 'ek_example',
    news: [{ n: 1, type: 'offer', thread_id: 'general' }],
  }
  // an SDK thread's trace (Behind the curtain): a signed read and its answer, never stored
  signed['thread.trace.request'] = {
    ...env('thread.trace.request', 258),
    request_id: ulid(259),
    thread_id: 'general',
    after_seq: 0,
    limit: 50,
    ...owner,
  }
  unsigned['thread.trace.response'] = {
    ...env('thread.trace.response', 260),
    request_id: ulid(259),
    thread_id: 'general',
    events: [
      { seq: 1, at: '2026-01-01T00:00:00.000Z', kind: 'text', text: 'Reading the inbox.' },
      {
        seq: 2,
        at: '2026-01-01T00:00:01.000Z',
        kind: 'tool_use',
        id: 'toolu_1',
        name: 'Read',
        input: { file_path: '/home/alex/a.txt' },
      },
    ],
    next_seq: 2,
    has_more: false,
  }
  unsigned['files.sent_list'] = {
    ...env('files.sent_list', 170),
    request_id: ulid(169),
    files: [
      {
        message_id: msgId(2),
        thread_id: 'general',
        author: 'agent',
        created_at: '2026-01-01T00:00:00.000Z',
        index: 0,
        file: {
          media_id: 'md_01JBF3V7Q8K2M4N6P8R0S2T4AC',
          kind: 'file',
          role: 'attachment',
          mime: 'text/markdown',
          name: '50%_plan.md',
          size: 7,
          sha256: SHA,
        },
        removed: false,
      },
    ],
    next_cursor: null,
    days: 90,
  }
  return { unsigned, signed }
}
