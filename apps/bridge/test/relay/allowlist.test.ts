// The bridge talks to Railway through one module, with a closed list of exact operations: one mutation, the rest read-only.
import { expect, test } from 'bun:test'
import { RAILWAY_ENDPOINT, RAILWAY_OPERATIONS } from '../../src/relay/railway.ts'

test('the list names the one endpoint, and holds exactly one mutation', () => {
  expect(RAILWAY_ENDPOINT).toBe('https://backboard.railway.com/graphql/v2')
  const all = Object.entries(RAILWAY_OPERATIONS)
  const mutations = all.filter(([, q]) => /^\s*mutation\b/.test(q))
  expect(mutations.map(([k]) => k)).toEqual(['serviceInstanceRedeploy'])
  for (const [k, q] of all) if (k !== 'serviceInstanceRedeploy') expect(q, k).toMatch(/^\s*query\b/)
})
