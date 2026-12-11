// The fake Mac's Nyx for Memory > Nyx (fake mode and the browser specs): signed out until the made-up sign-in is "finished" (which
// is at once), a few neutral pages, and the same refusals as the real Mac. The search words pick the outcome: "slow" times out,
// "gone" leads to a page that has stopped being visible.
import { TalosClientError } from './client.ts'
import type { NyxAgentRow, NyxHit, NyxReadClient, NyxReadResult } from './v2Client.ts'

const hit = (id: string, scope: NyxHit['scope'], team_name: string | null, title: string): NyxHit => ({
  id,
  title,
  scope,
  team_name,
  citation: `https://nyx.example.com/page/${id}`,
  snippet: `A few words from ${title}.`,
})

const ON = ['nyx_search', 'nyx_open']

const rowOf = (id: string): NyxAgentRow =>
  /fail/.test(id)
    ? { id, state: 'failed', why: 'The session could not connect to Nyx.' }
    : /wait/.test(id)
      ? { id, state: 'pending', why: 'Takes effect when the agent restarts.' }
      : { id, state: 'on', tools: ON }
const fakeAuth = (base: string | undefined) =>
  `${base ? new URL(base).origin : 'https://nyx.example.com'}/authorize?client_id=fake`

export function createFakeNyxRead(d: { macOnline: () => boolean; nyxUrl: () => string | undefined }): NyxReadClient {
  let signedIn = false
  // agents the fake Mac has added Nyx to; a word in the id picks the outcome: "fail" says why it failed, "wait" stays pending
  const added = new Set<string>()
  const online = () => {
    if (!d.macOnline()) throw new TalosClientError('mac_offline', 'Your Mac is away.')
  }
  const needSignIn = (): NyxReadResult | null => (signedIn ? null : { state: 'signed_out' })
  return {
    async status() {
      online()
      return { state: signedIn ? 'signed_in' : 'signed_out' }
    },
    async signIn() {
      online()
      signedIn = true
      const base = d.nyxUrl()
      return {
        state: 'signed_out',
        url: `${base ? new URL(base).origin : 'https://nyx.example.com'}/authorize?client_id=fake`,
      }
    },
    async search(q) {
      online()
      const out = needSignIn()
      if (out) return out
      if (/slow/i.test(q)) return { state: 'timeout' }
      if (/gone/i.test(q)) return { state: 'ok', items: [hit('gone', 'company', null, 'Retired policy')] }
      if (!/juniper/i.test(q)) return { state: 'ok', items: [] }
      return {
        state: 'ok',
        items: [
          hit('p1', 'mine', null, 'Juniper notes'),
          hit('p2', 'team', 'Atlas', 'Juniper team plan'),
          hit('p3', 'company', null, 'Juniper policy'),
        ],
      }
    },
    async open(id) {
      online()
      const out = needSignIn()
      if (out) return out
      if (id === 'gone') return { state: 'gone' }
      return {
        state: 'ok',
        page: {
          ...hit(id, 'team', 'Atlas', 'Juniper team plan'),
          body: 'Minutes of the planning call.',
          source: null,
          version: 1,
        },
      }
    },
    async signOut() {
      online()
      signedIn = false
      added.clear()
      return { state: 'signed_out' }
    },
    async agents() {
      online()
      return { state: 'ok', agents: [...added].map(rowOf) }
    },
    async agentAdd(agent) {
      online()
      added.add(agent)
      return { state: 'ok', agents: [...added].map(rowOf), ...(signedIn ? {} : { url: fakeAuth(d.nyxUrl()) }) }
    },
    async agentRemove(agent) {
      online()
      added.delete(agent)
      return { state: 'ok', agents: [...added].map(rowOf) }
    },
  }
}
