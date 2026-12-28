// gate-reads: packages/protocol/fixtures/permission-rule-grammar.json
// What a permission card shows, and what may never change what is approved.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  alwaysAllowed,
  bindingFrom,
  Card,
  cardNotice,
  cleanDenyNote,
  composePermissionCard,
  HubPerm,
  INVISIBLE_OR_BIDI,
  ordinaryCommand,
  PERMISSION_DENY_NOTE_MAX,
  PERMISSION_NOTICE_MAX_CHARS,
  payloadHash,
  permissionCardAllowsPrimary,
  permissionHiddenReasons,
  permissionHiddenWarning,
  permissionVisibleText,
} from '../src/index.ts'
import { plainSentence } from '../src/plain-call.ts'
import { permissionRuleProblem } from '../src/thread-folder-settings.ts'

describe('permission asked why', () => {
  // Why a permission card asked (Wave 0, item 0.9). Only one reason can be proved today: the call matches an ask rule in the
  // this agent's settings (`your_rule`). Claude Code does not say when its own safety check asked, so there is no such value:
  // the field is optional, sits outside the binding, and anything a reader does not know reads as unset (no line on the card).
  const compose = (extra: { asked_why?: 'your_rule' } = {}) =>
    composePermissionCard({
      request: {
        request_id: 'abcde',
        tool_name: 'Bash',
        description: 'push it',
        input_preview: '{"command":"git push origin main"}',
      },
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4B0',
      thread_id: 'general',
      now: 1_700_000_000_000,
      client_version: '2.1.312',
      ...extra,
    })

  describe('asked_why on a permission card', () => {
    it('a card made without it is exactly the card as before', () => {
      const c = compose()
      expect('asked_why' in c).toBe(false)
      expect(Card.safeParse(c).success).toBe(true)
    })
    it('your_rule: parses, keeps the hash, keeps Allow', () => {
      const plain = compose()
      const c = compose({ asked_why: 'your_rule' })
      expect(c.asked_why).toBe('your_rule')
      expect(c.payload_hash).toBe(plain.payload_hash)
      expect(Card.safeParse(c).success).toBe(true)
      expect(permissionCardAllowsPrimary(c)).toBe(true)
    })
    it('a value this reader does not know (a later release, or a wrong one) reads as unset', () => {
      for (const v of ['safety_check', 'YOUR_RULE', '', 7, null, true, { a: 1 }]) {
        const r = Card.safeParse({ ...compose(), asked_why: v })
        expect(r.success, String(v)).toBe(true)
        if (r.success) expect(r.data.asked_why).toBeUndefined()
      }
    })
  })
})

describe('permission deny note', () => {
  // Deny with a note (Wave 0, item 0.8): the owner's few words travel in the signed `note` of a `kill` card.resolve and reach
  // the hook's deny answer. Every new field is optional: an older app, bridge or hook behaves exactly as before.
  const request = {
    request_id: 'abcde',
    tool_name: 'Bash',
    description: 'remove it',
    input_preview: '{"command":"rm -rf build"}',
  }
  const compose = (extra: { deny_note?: boolean } = {}) =>
    composePermissionCard({
      request,
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4B0',
      thread_id: 'general',
      now: 1_700_000_000_000,
      client_version: '2.1.312',
      ...extra,
    })

  describe('cleanDenyNote', () => {
    it('folds every kind of line break and space into one space, and trims', () => {
      expect(cleanDenyNote('  use\n\tthe\r\nstaging bucket  instead  ')).toBe('use the staging bucket instead')
    })
    it('removes control, bidi and zero-width characters, and lone surrogates', () => {
      const junk = [0, 0x202e, 0x200b, 0x2060, 0xd800].map((c) => String.fromCharCode(c))
      expect(cleanDenyNote(`a${junk[0]}b${junk[1]}c${junk[2]}d${junk[3]}e${junk[4]}f`)).toBe('abcdef')
    })
    it('cuts at the cap by code point, never inside a surrogate pair', () => {
      const out = cleanDenyNote('😀'.repeat(PERMISSION_DENY_NOTE_MAX + 50)) as string
      expect([...out].length).toBe(PERMISSION_DENY_NOTE_MAX)
      expect(() => encodeURIComponent(out)).not.toThrow() // throws on a lone surrogate
    })
  })

  describe('the deny_note card flag', () => {
    it('a value a reader does not know reads as unset', () => {
      const r = Card.safeParse({ ...compose(), deny_note: 'yes' })
      expect(r.success).toBe(true)
      if (r.success) expect(r.data.deny_note).toBeUndefined()
    })
  })
})

describe('permission explain', () => {
  // The plain explanation on a permission card: its wire shape, the chip text, and the promise that it can never change what the
  // owner approves (it is outside the binding and outside permissionCardAllowsPrimary) or break an older reader.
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
  })

  it('only plain commands are ordinary; anything a shell or an option could turn is not', () => {
    const yes = [
      'git status',
      'ls ~/.claude/skills',
      'git status && git log --oneline -5',
      'git config user.name; git config --get user.email',
      "ls | awk '{print $1}' | sort | uniq -c | head -n 5",
    ]
    const no = [
      'git -c core.pager=x log',
      'sort -o a b',
      ...'user.name Bo|--unset user.name|--add a.b c|-f x a.b|-e|--global a.b|--get user.name c|edit|--list|-l|--get-all user.name|--show-origin user.name|remote.origin.url'
        .split('|')
        .map((a) => `git config ${a}`),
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
})

describe('permission prompt over', () => {
  // "The prompt is over" (Wave 1, after hook-wins): a PermissionRequest hook that knows its prompt has ended (Claude Code stopped it, the
  // call's result is in the transcript, or Claude Code itself is gone) tells the hub with one last line before it exits. Every field is
  // optional and the line is only read by a bridge that knows it: an older bridge refuses an unknown line after the hook has gone, and
  // an older hook never sends it.
  describe('perm: the call it is for (tool_use_id, agent_id, transcript_path)', () => {
    const line = { t: 'perm', id: 'h_1', tool_name: 'Bash' }
    it('an older hook sends none of them, and the line parses as before', () => {
      const r = HubPerm.safeParse(line)
      expect(r.success).toBe(true)
      if (r.success) {
        expect(r.data.tool_use_id).toBeUndefined()
        expect(r.data.agent_id).toBeUndefined()
        expect(r.data.transcript_path).toBeUndefined()
      }
    })
    it('a value of another kind, or too long, reads as none (the line still parses)', () => {
      const r = HubPerm.safeParse({
        ...line,
        tool_use_id: 7,
        agent_id: 'x'.repeat(101),
        transcript_path: 'p'.repeat(1001),
      })
      expect(r.success).toBe(true)
      if (r.success) {
        expect(r.data.tool_use_id).toBeUndefined()
        expect(r.data.agent_id).toBeUndefined()
        expect(r.data.transcript_path).toBeUndefined()
      }
    })
  })
})

describe('permission rule grammar', () => {
  // The grammar a thread folder's carried permission rules are held to (permissionRuleProblem), against shared vectors: a rule that
  // fails it refuses the thread session's start (never dropped). Every rule real Claude Code 2.1.322 skipped (with a start-blocking
  // dialog) fails it.
  const vectors = JSON.parse(
    readFileSync(join(__dirname, '..', 'fixtures', 'permission-rule-grammar.json'), 'utf8'),
  ) as {
    cases: Array<{ rule: string; carried: boolean; claude_code_2_1_322?: string }>
  }

  describe('permissionRuleProblem', () => {
    it('every vector: carried, or refuses the start', () => {
      expect(vectors.cases.length).toBeGreaterThanOrEqual(20)
      for (const c of vectors.cases)
        expect(permissionRuleProblem(c.rule) === null, JSON.stringify(c.rule)).toBe(c.carried)
    })
  })
})

const NOW = Date.parse('2026-10-28T15:00:00.000Z')
const card = (preview: string, description = 'd', tool = 'Bash') =>
  composePermissionCard({
    request: { request_id: 'abcde', tool_name: tool, description, input_preview: preview },
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4E0',
    thread_id: 'general',
    now: NOW,
    client_version: '2.1.312',
  })

describe('permission seen in full', () => {
  // Owner's rule (2026-11-05, 23:57): "If I can see what the approval is for, I should be able to approve anything from my phone."
  // A permission card is Allow-able whenever the whole call can be SHOWN: hidden, bidi, wide, non-ASCII and padded text is shown
  // as markers or as it is, never refused for its looks. Since 2026-11-13 a call Claude Code itself cut or hid, one with a
  // redacted part, or one past MAX_SHOWN keeps Allow too, with a note naming what is not shown; a card that is not exactly what
  // the bridge composed still has no Allow.
  it('a file card says what the Mac found in the folder', () => {
    const c = card('{"file_path":"~/Documents/Notes/list.txt","content":"x"}', 'd', 'Write')
    const place = '“list.txt” in the folder “Notes” in your Documents folder.'
    expect(plainSentence({ ...c, seen: { finds: [], new_file: true } })).toBe(`Creates ${place}`)
    expect(plainSentence({ ...c, seen: { finds: [], file_there: true } })).toBe(`Replaces ${place}`)
    expect(plainSentence(c)).toBe(`Creates ${place} If that file is already there, it is replaced.`)
  })

  describe('seen in full means approvable', () => {
    it('hidden and bidi characters are shown as [U+XXXX] markers in the call, the summary and the title, and Allow stays', () => {
      const c = card('a‮b', 'x​y', 'T⁦')
      expect(c.body).toBe('a[U+202E]b')
      expect(c.fields[0]?.value).toBe('x[U+200B]y')
      expect(c.title).toBe('Allow T[U+2066]?')
      expect(permissionCardAllowsPrimary(c)).toBe(true)
    })
  })

  describe('a call that cannot be shown whole keeps Allow, with a note; a card the bridge did not compose has none', () => {
    const reasons = (p: string, d = 'd') =>
      permissionHiddenReasons({ request_id: 'abcde', tool_name: 'Bash', description: d, input_preview: p })
    it('a call Claude Code cut, elided, redacted or could not serialise', () => {
      expect(reasons('{"command": "ls ⋯ 20 code points elided ⋯ x"}')).toContain('elided')
      expect(reasons('{"command": "ls ...…')).toContain('truncated')
      expect(reasons('{"token": "[REDACTED]"}')).toContain('redacted')
      expect(reasons('{"x": (value unserializable)}')).toContain('unserializable')
      for (const p of ['{"command": "ls ⋯ 20 code points elided ⋯ x"}', '{"token": "[REDACTED]"}']) {
        const c = card(p)
        expect(permissionCardAllowsPrimary(c), p).toBe(true)
        expect(c.warning, p).toBe(permissionHiddenWarning(reasons(p)))
      }
    })
    it('a card that is not exactly what the bridge composed: an edited body, summary or title is refused', () => {
      const c = card('rm -rf /srv/x')
      expect(permissionCardAllowsPrimary(c)).toBe(true)
      expect(permissionCardAllowsPrimary({ ...c, body: 'rm -rf /srv/y' })).toBe(false)
      expect(permissionCardAllowsPrimary({ ...c, title: 'Allow Read?' })).toBe(false)
      expect(
        permissionCardAllowsPrimary({
          ...c,
          fields: [{ ...(c.fields[0] as object), value: 'something else' } as never],
        }),
      ).toBe(false)
    })
  })

  describe('a notification offers Approve only for a call it can show whole', () => {
    const notice = (preview: string) => cardNotice({ ...card(preview), summary: undefined } as never)
    it('a call over the notice limit shows Open (it goes to the approval sheet)', () => {
      expect(notice('x'.repeat(PERMISSION_NOTICE_MAX_CHARS)).complete).toBe(true)
      expect(notice('x'.repeat(PERMISSION_NOTICE_MAX_CHARS + 1)).complete).toBe(false)
    })
    it('a call with a visible line break glyph shows Open', () => {
      expect(notice('echo a⏎echo b').complete).toBe(false)
      expect(notice('echo a\necho b').complete).toBe(false)
    })
    it('a call with a part not shown keeps Allow in the app but opens the app from a notification (no room for the note)', () => {
      expect(permissionCardAllowsPrimary(card('{"token": "[REDACTED]"}'))).toBe(true)
      expect(notice('{"token": "[REDACTED]"}').complete).toBe(false)
    })
  })
})

describe('invisible classes', () => {
  // Unlisted invisible code points are what a padded command hides behind (permission-hook review R1-1): the shared invisible
  // check catches whole classes, not a list, and the app's revealHidden is built from the same source.
  const cp = (n: number) => String.fromCodePoint(n)
  const req = (command: string) => ({
    request_id: 'abcde',
    tool_name: 'Bash',
    description: 'd',
    input_preview: JSON.stringify({ command }),
  })

  describe('invisible code points are hidden, by class', () => {
    it('whole classes: default-ignorable, format, unassigned, private-use and a lone surrogate', () => {
      for (const n of [
        0xe0080, 0xe01f0, 0x13430, 0xfffc, 0x3164, 0x2800, 0x115f, 0x1160, 0xffa0, 0x2064, 0x180e, 0xe000, 0xf0000,
        0x0378, 0xd800,
      ])
        expect(INVISIBLE_OR_BIDI.test(cp(n)), n.toString(16)).toBe(true)
    })
    it('each is shown as a visible marker and the card keeps Allow: the owner sees every character (owner call)', () => {
      for (const n of [0xe0080, 0xe01f0, 0x13430, 0xfffc, 0x3164, 0x2800, 0x115f, 0x1160, 0xffa0]) {
        const c = card(req(`git status${cp(n)}; rm -rf ~`).input_preview)
        expect(c.body, n.toString(16)).toContain(`[U+${n.toString(16).toUpperCase()}]`)
        expect(permissionCardAllowsPrimary(c), n.toString(16)).toBe(true)
      }
      // ANSI ESC as the raw character (a Bash command shown as text carries it unescaped)
      const esc = card(`git status${cp(0x1b)}[2K; rm -rf ~`)
      expect(esc.body).toContain('[U+001B]')
      expect(permissionCardAllowsPrimary(esc)).toBe(true)
      expect(permissionHiddenReasons(req('git status; ls'))).toEqual([])
    })
  })

  describe('exotic blanks are marked on a permission card only', () => {
    const exotic = [0xa0, 0x1680, 0x2000, 0x2003, 0x200a, 0x202f, 0x205f, 0x3000]
    it('permissionVisibleText shows each as its own marker, with the rest of the shared class and the odd controls', () => {
      for (const n of [...exotic, 0xfeff, 0x0b, 0x0c]) {
        const hex = n.toString(16).toUpperCase().padStart(4, '0')
        expect(permissionVisibleText(`a${cp(n)}b`), hex).toBe(`a[U+${hex}]b`)
      }
      expect(permissionVisibleText('a b')).toBe('a b')
      expect(permissionVisibleText('a\tb')).toBe('a\u21e5b')
    })
  })
})

describe('always allow push', () => {
  // A git push to main is its own kind ("push"); an older grant for "deploy" still covers it (owner 2026-11-15: always-allowed
  // pushes were buzzing his phone as "deploys"). The list check lives here so the bridge and the apps read one rule.
  const grant = (...kinds: string[]) => kinds.map((kind) => ({ kind, destination: null })) as never

  describe('always allowed: push and deploy', () => {
    it('a deploy grant also covers push', () => {
      expect(alwaysAllowed(grant('deploy'), 'push')).toBe(true)
      expect(alwaysAllowed(grant('deploy'), 'deploy')).toBe(true)
    })
    it('a push grant covers push only, never deploy', () => {
      expect(alwaysAllowed(grant('push'), 'push')).toBe(true)
      expect(alwaysAllowed(grant('push'), 'deploy')).toBe(false)
    })
    it('neither grant: a card for both', () => {
      expect(alwaysAllowed(grant('email', 'publish'), 'push')).toBe(false)
      expect(alwaysAllowed(undefined, 'push')).toBe(false)
      expect(alwaysAllowed([], 'deploy')).toBe(false)
    })
    it('a grant with a destination (a narrower scope) never counts for the broader kind', () => {
      expect(alwaysAllowed([{ kind: 'deploy', destination: 'x' }] as never, 'push')).toBe(false)
    })
  })
})
