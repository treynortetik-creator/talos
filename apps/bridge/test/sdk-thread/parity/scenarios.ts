export const scenarios = {
  inbound: [
    {
      name: 'answers the owner in the same thread',
      input: {
        message: 'What is ready?',
        reply: 'The notes are ready.',
      },
      expected: {
        thread: 'trip',
        posts: ['The notes are ready.'],
        attachments: [],
      },
    },
    {
      name: 'posts one attachment reference',
      input: {
        message: 'Send the notes.',
        reply: 'Here they are.',
        file: 'notes.txt',
      },
      expected: {
        thread: 'trip',
        posts: ['Here they are.'],
        attachments: ['notes.txt'],
      },
    },
  ],
  channel: [
    {
      name: 'reads the inbox without asking',
      input: {
        tool: 'read_inbound',
      },
      expected: {
        registered: true,
        allowed: true,
      },
    },
    {
      name: 'posts a reply without asking',
      input: {
        tool: 'reply',
      },
      expected: {
        registered: true,
        allowed: true,
      },
    },
    {
      // Not a gap (lead decision 2026-12-05): neither runtime gives a worker a reaction tool, and none is planned.
      name: 'has no reaction tool',
      input: {
        tool: 'react',
      },
      expected: {
        registered: false,
        allowed: false,
      },
    },
  ],
  schedules: [
    {
      name: 'proposes a job for its thread',
      input: {
        tool: 'schedule_propose',
      },
      expected: {
        card: 'schedule' as const,
        thread: 'trip',
      },
    },
    {
      name: 'starts and finishes a handed-over run',
      input: {
        tool: 'schedule_run_start',
      },
      expected: {
        start: 'GO',
        done: 'recorded',
        settled: true,
      },
    },
  ],
  resume: [
    {
      name: 'resumes after the idle limit',
      input: {
        restart: false,
      },
      expected: {
        parked: true,
        resumed: true,
        sameSession: true,
        pointers: 1,
      },
    },
    {
      name: 'restores a parked session after restart',
      input: {
        restart: true,
      },
      expected: {
        parked: true,
        resumed: true,
        sameSession: true,
        pointers: 1,
      },
    },
  ],
  stop: [
    {
      name: 'stops a busy turn then receives one fresh message',
      input: {
        message: 'Stop here',
        next: 'Start again',
      },
      expected: {
        ended: true,
        duplicate: false,
        nextPointers: 1,
        rerun: false,
      },
    },
  ],
  cut: [
    {
      name: 'recovers a cut before any tool',
      input: {
        usedTool: false,
      },
      expected: {
        rerun: true,
      },
    },
    {
      name: 'recovers a cut after an inbox read',
      afterObservedTool: { rerun: false, notice: 'tools' },
      input: {
        usedTool: true,
      },
      expected: {
        rerun: true,
      },
    },
  ],
  permission: [
    {
      name: 'asks the owner before allowing a tool',
      input: {
        tool: 'Bash',
      },
      expected: {
        card: 'permission' as const,
      },
    },
  ],
  usage: [
    {
      name: 'records one turn in the token ledger',
      input: {
        input: 7,
        output: 3,
      },
      expected: {
        input: 7,
        output: 3,
        turns: 1,
      },
    },
  ],
}
