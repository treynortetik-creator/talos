// The harness config plus one thread `trip` with its own session.
export const withTrip = ((c: Record<string, unknown> & { threads: unknown[] }) => ({
  ...c,
  threads: [
    ...c.threads,
    {
      id: 'trip',
      name: 'Trip',
      kind: 'fixed',
      order: 5,
      notify: 'all',
      archived: false,
      created_at: '2026-10-28T00:00:00.000Z',
      session: 'dedicated',
      session_opts: { cwd: '/home/alex/trip' },
    },
  ],
  dedicated: { enabled: true },
})) as never
