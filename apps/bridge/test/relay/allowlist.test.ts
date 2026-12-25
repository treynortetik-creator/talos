// The bridge talks to Railway through one module, with a closed list of exact operations: one mutation, the rest read-only.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { RAILWAY_ENDPOINT, RAILWAY_OPERATIONS } from '../../src/relay/railway.ts'

const src = join(import.meta.dir, '..', '..', 'src')
describe('the Railway allowlist', () => {
  test('the list is frozen, names the one endpoint, and holds exactly one mutation', () => {
    expect(RAILWAY_ENDPOINT).toBe('https://backboard.railway.com/graphql/v2')
    expect(Object.isFrozen(RAILWAY_OPERATIONS)).toBe(true)
    const all = Object.entries(RAILWAY_OPERATIONS)
    expect(all.map(([k]) => k).sort()).toEqual([
      'domains',
      'me',
      'project',
      'projectToken',
      'service',
      'serviceInstanceRedeploy',
    ])
    const mutations = all.filter(([, q]) => /^\s*mutation\b/.test(q))
    expect(mutations.map(([k]) => k)).toEqual(['serviceInstanceRedeploy'])
    for (const [k, q] of all) if (k !== 'serviceInstanceRedeploy') expect(q, k).toMatch(/^\s*query\b/)
  })
  test('the module holds no other GraphQL operation than the listed ones', () => {
    const text = readFileSync(join(src, 'relay', 'railway.ts'), 'utf8')
    const ops = [...text.matchAll(/(?:^|[`'"])\s*(query|mutation|subscription)\s+\w+/g)].map((m) => m[0].trim())
    expect(ops).toHaveLength(Object.keys(RAILWAY_OPERATIONS).length)
  })
})
