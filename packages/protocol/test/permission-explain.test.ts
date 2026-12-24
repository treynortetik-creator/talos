// The plain explanation on a permission card: its wire shape, the chip text, and the promise that it can never change what the
// owner approves (it is outside the binding and outside permissionCardAllowsPrimary) or break an older reader.
import { describe, expect, it } from 'vitest'
import {
  bindingFrom,
  Card,
  CardUpdateFrame,
  composePermissionCard,
  EXPLAIN_FAILED_TEXT,
  EXPLAIN_GIVE_UP_MS,
  explainShown,
  ordinaryCommand,
  payloadHash,
  permissionCardAllowsPrimary,
} from '../src/index.ts'

const NOW = Date.parse('2026-11-07T12:00:00.000Z')
const compose = (explain?: boolean) =>
  composePermissionCard({
    request: {
      request_id: 'abcde',
      tool_name: 'Bash',
      description: 'Run the tests',
      input_preview: '{"command": "pnpm test"}',
    },
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4E0',
    thread_id: 'general',
    now: NOW,
    client_version: '2.1.312',
    ...(explain ? { explain: true } : {}),
  })

describe('the explanation shape', () => {
  it('what a card shows: waiting until the give-up time, then the failed text; a ready one always', () => {
    const created = new Date(NOW).toISOString()
    expect(explainShown({ status: 'pending' }, created, NOW + 1000)).toEqual({ kind: 'waiting' })
    expect(explainShown({ status: 'pending' }, created, NOW + EXPLAIN_GIVE_UP_MS)).toEqual({ kind: 'failed' })
    expect(explainShown({ status: 'failed' }, created, NOW)).toEqual({ kind: 'failed' })
    const ready = { status: 'ready', tag: 'Reads files', mismatch: false, sentence: 'Lists.' } as const
    expect(explainShown(ready, created, NOW + 10 * EXPLAIN_GIVE_UP_MS)).toEqual({ kind: 'ready', explain: ready })
    expect(explainShown(undefined, created, NOW)).toEqual({ kind: 'none' })
    expect(EXPLAIN_FAILED_TEXT).toBe("Talos can't tell what this does. If you're not sure, press Deny.")
  })
})

describe('on the card', () => {
  it('the explanation is outside the binding: the hash and Allow are the same with or without it', () => {
    const plain = compose(false)
    const withIt = compose(true)
    expect(withIt.payload_hash).toBe(plain.payload_hash)
    expect(payloadHash(bindingFrom(withIt))).toBe(withIt.payload_hash)
    expect(permissionCardAllowsPrimary(withIt)).toBe(true)
    const ready = { ...withIt, explain: { status: 'ready', tag: 'Deletes', mismatch: true, sentence: 'x' } as const }
    expect(permissionCardAllowsPrimary(ready)).toBe(true)
    expect(payloadHash(bindingFrom(ready))).toBe(plain.payload_hash)
  })

  it('a card with a malformed explain still parses; the field is just dropped', () => {
    const c = JSON.parse(JSON.stringify(compose(true)))
    c.explain = { status: 'ready', tag: 'Weird' }
    const parsed = Card.parse(c)
    expect(parsed.explain).toBeUndefined()
    expect(parsed.id).toBe(c.id)
  })

  it('a card.update may carry the explanation; one without it parses as before', () => {
    const base = {
      v: 1,
      id: '01JBF3V7Q8K2M4N6P8R0S2T4E1',
      ts: '2026-11-07T12:00:00.000Z',
      type: 'card.update',
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4E0',
      state: 'pending',
    }
    expect(CardUpdateFrame.safeParse(base).success).toBe(true)
    const withIt = CardUpdateFrame.parse({ ...base, explain: { status: 'failed' } })
    expect(withIt.explain).toEqual({ status: 'failed' })
    // a frame an older reader (no explain field in its schema) gets: the object parser drops the unknown key and nothing else changes
    const old = CardUpdateFrame.omit({ explain: true }).parse({ ...base, explain: { status: 'failed' } })
    expect(old).toEqual(CardUpdateFrame.omit({ explain: true }).parse(base))
  })
})

it('only plain commands are ordinary; anything a shell or an option could turn is not', () => {
  const yes = [
    'git status',
    'ls ~/.claude/skills',
    'git status && git log --oneline -5',
    "ls | awk '{print $1}' | sort | uniq -c | head -n 5",
  ]
  const no = [
    'git -c core.pager=x log',
    'sort -o a b',
    'cat ~/.aws/credentials',
    'ls; make',
    'ls $(x)',
    'ls\nx',
    'echo a > b',
    'cd ~/.ssh && cat id',
    'cat pass*.txt',
    'git add .env',
    'git add -A',
    'git add .',
    'git commit -am "Notes"',
    'git commit -m "Notes"',
    'git add src',
    'grep -n x a.txt',
    'cd work && ls',
    'cat data.json',
    'zip -r a.zip notes',
    'git push',
    'git diff',
    'git show HEAD:config.yml',
    'git log -p',
    'git status -v',
    'git add notes.md',
    'cat notes.md',
    'ls | head -n 5 notes.md',
    'zip a.zip notes.md',
  ]
  expect(yes.filter((c) => !ordinaryCommand(c))).toEqual([])
  expect(no.filter(ordinaryCommand)).toEqual([])
})
