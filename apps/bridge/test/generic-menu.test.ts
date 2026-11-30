// How risky a generic menu card is: every menu of the Claude Code fixture gets its own class, a menu the fixture does not hold is high risk,
// and only a harmless one, word for word, is an ordinary card.
import { describe, expect, test } from 'bun:test'
import { DIALOG_WORDING } from '@talos-app/protocol'
import fixture from '@talos-app/protocol/fixtures/needs-you/claude-menus-2.1.332.json' with { type: 'json' }
import { genericMenuRisk, type MenuClass } from '../src/generic-menu.ts'

const WARN = DIALOG_WORDING.menuWarning
const judge = (rows: string[], options: string[]) => genericMenuRisk(rows.join(' ⏎ '), options)

type Entry = { id: string; class: string; title: string | null; options: string[]; more?: string }
const menus = fixture.menus as Entry[]
// a stand-in for the words Claude Code fills in while it runs
const filled = (s: string) => s.replace(/<[^>]+>/g, 'Example')

describe('the generic menu card risk', () => {
  test('the warning words, one plain line per class', () => {
    expect(WARN).toEqual({
      grant: 'This gives the agent more access.',
      money: 'This can change what you spend.',
      destructive: 'This can delete or lose work.',
      outward: 'This sends or publishes something.',
      account: 'This changes your account or sign-in.',
      unknown: "Talos doesn't know this menu. Read it before you pick.",
    })
  })

  const risky = menus.filter((m) => m.class !== 'harmless')
  test('the fixture holds menus of every class', () => {
    expect(new Set(menus.map((m) => m.class))).toEqual(
      new Set(['harmless', 'grant', 'money', 'destructive', 'outward', 'account']),
    )
    expect(risky.length).toBeGreaterThan(60)
  })

  // a menu with no title and nothing but filled-in options cannot be told from any other
  const nameless = (m: Entry) => m.title === null && m.options.some((o) => /<[^>]+>/.test(o))
  test.each(risky.map((m) => [m.id, m] as const))('%s gets its class', (_id, m) => {
    const got = judge([filled(m.title ?? 'Choose one')], m.options.map(filled))
    if (nameless(m)) expect(got.warning).not.toBeNull()
    else expect(got.warning).toContain(WARN[m.class as keyof typeof WARN])
  })

  // a listed menu's title or choices on a screen that does something else: the screen's own words are said
  const lines = (...classes: (keyof typeof WARN)[]) => ({
    menu: classes[0] as MenuClass,
    warning: classes.map((c) => WARN[c]).join(' '),
  })
  test.each([
    ['Buy $100 of credit', ['Continue', 'Go Back'], ['money', 'outward']],
    ['Buy $100 credits', ['Yes, switch', 'No, cancel'], ['money', 'grant']],
    ['Rewind', ['Pay $20', 'Cancel'], ['money']],
    ['What do you want to do?', ['Delete all sessions', 'Cancel'], ['destructive']],
    ['Advisor', ['Delete the repo', 'Cancel'], ['destructive']],
    ['Remote Control', ['Delete device', 'Cancel'], ['destructive']],
  ] as const)('a borrowed title or choice list does not hide what %s does', (title, options, want) => {
    expect(judge([title], [...options])).toEqual(lines(...want))
  })

  test('a listed title without its fixed choices is judged by the words alone', () => {
    expect(judge(['Remote Control'], ['Open it', 'Stay']).menu).toBe('unknown')
    expect(judge(['Remote Control'], ['Enable Remote Control', 'Never mind'])).toEqual(lines('grant'))
  })

  test('a listed menu whose words say more shows both lines, money first', () => {
    expect(judge(['Remote Control', 'It costs extra.'], ['Enable Remote Control', 'Never mind'])).toEqual(
      lines('money', 'grant'),
    )
  })

  test.each([
    [
      ['Usage limit reached', 'Resets 4pm'],
      ['Continue with usage credits', 'Stay'],
    ],
    [['Your limit resets at 4pm. Continue with usage credits?'], ['Go on', 'Stay']],
    [['Reset my limit now for $20'], ['Go on', 'Stay']],
    [['Pay now for a limit reset'], ['Go on', 'Stay']],
  ] as [string[], string[]][])('when a limit resets is not losing work: %j is about money', (rows, options) => {
    expect(judge(rows, options)).toEqual(lines('money'))
  })

  test.each([
    ['Fast mode bills at premium rates', 'money'],
    ['Premium rate applies', 'money'],
    ['Switch to the Max plan?', 'money'],
    ['Start free trial', 'money'],
    ['Replace the file?', 'destructive'],
    ['Stop all agents?', 'destructive'],
  ] as const)('plain risky words name their class: %s', (title, cls) => {
    expect(judge([title], ['Go on', 'Stay'])).toEqual(lines(cls))
  })

  test('lines that would not fit a card drop the least serious, never money or losing work', () => {
    const got = judge(['Pick one'], ['Delete it', 'Pay $5', 'Always do this', 'Send it', 'Sign in'])
    expect(got).toEqual(lines('money', 'destructive', 'grant', 'outward'))
    expect((got.warning as string).length).toBeLessThanOrEqual(160)
  })

  test('a listed title is found with more text under it, wrapped, or in other letter case', () => {
    const useCase = ['Cyber defence', 'Life sciences (current)', 'Forget saved use case']
    for (const rows of [
      ['Choose a use case', 'Your requests get the reduced restrictions of the use case you', 'choose.'],
      ['Choose a', 'use case'],
      ['CHOOSE  A USE CASE'],
    ])
      expect(judge(rows, useCase), rows.join('|')).toEqual({ menu: 'grant', warning: WARN.grant })
    // a title that only starts with a listed one is another menu
    expect(judge(['Rewinding is fun'], ['One', 'Two']).menu).toBe('unknown')
  })

  test('a harmless menu word for word is ordinary; any difference is high risk', () => {
    expect(judge(['Export conversation'], ['Copy to clipboard', 'Save to file'])).toEqual({
      menu: 'harmless',
      warning: null,
    })
    expect(judge(['EXPORT  conversation'], ['Copy to clipboard', 'Save to file']).warning).toBeNull()
    expect(judge(['Release notes'], ['All versions', 'Version 2.1.332']).warning).toBeNull()
    for (const [rows, options] of [
      [['Export conversation'], ['Copy to clipboard', 'Keep it']],
      [['Export conversation'], ['Copy to clipboard', 'Save to file', 'Keep it']],
      [['Export conversation'], ['Save to file', 'Copy to clipboard']],
      [
        ['Export conversation', 'It goes elsewhere.'],
        ['Copy to clipboard', 'Save to file'],
      ],
      [['Release notes'], ['All versions']],
      [['Release notes'], ['All versions', 'Version latest']],
      [['Release notes'], ['All versions', ...Array<string>(6).fill('Version 2.1.3')]],
      [['Choose one'], ['Copy to clipboard', 'Save to file']],
    ] as [string[], string[]][])
      expect(judge(rows, options), `${rows} ${options}`).toEqual({ menu: 'unknown', warning: WARN.unknown })
  })

  const byWords: [Exclude<MenuClass, 'harmless'>, string[]][] = [
    [
      'grant',
      [
        'Run without asking',
        "JSON, and don't ask again",
        'JSON, and don’t ask again',
        'Skip all prompts',
        'Always use JSON',
        'Allow once',
        'Approve',
        'Trust this source',
        'Grant access',
        'Enable it for good',
        'Bypass the checks',
        'Switch to accept edits',
        'Install for all collaborators (project scope)',
        'Disable checks',
        'Turn off checks',
        'Go ahead from here on',
        'Immer erlauben',
        'Toujours autoriser',
        'Nunca preguntar',
        'Use auto mode',
        'Remember my choice',
        'Change permissions',
      ],
    ],
    [
      'money',
      [
        'Add funds to continue',
        'Switch to the bigger one (€180 a month)',
        'Add $20',
        'Raise it to 50 USD',
        'Spend more',
        'Use paid tier',
        'See the price',
        'Charge my card',
        'Upgrade now',
        'Top up usage credits',
        'Buy more',
        'Pay it',
        'Place order',
        'Renew',
      ],
    ],
    [
      'destructive',
      [
        'Delete the branch',
        'Remove worktree',
        'Discard changes',
        'Overwrite the file',
        'Reset to the start',
        'Clear history',
        'Erase it',
        'This cannot be undone',
        'You will lose your work',
        'rm -rf it',
        'Move to trash',
        'Prune',
        'Abandon changes',
        'Kill the task',
        'Revert it',
        'Force it',
        'Uninstall',
      ],
    ],
    [
      'outward',
      [
        'Send the email now',
        'Publish the post',
        'Post it now',
        'Push to main',
        'Deploy to production',
        'Merge the pull request',
        'Share my screen',
        'Upload the logs',
        'Email it to Bob',
        'Reply to Bob',
        'Invite Bob',
        'Submit',
        'Make public',
        'Go live',
        'Tweet it',
      ],
    ],
    [
      'account',
      [
        'Authenticate',
        'Sign-in with SSO',
        'Log-in',
        'Log out',
        'Logout',
        'Use my API-key',
        'Use token from env',
        'Connect',
        'Disconnect',
        'Switch account',
        'Sign up',
        'Use passkey',
        'alex@example.com',
        'Keep the password',
      ],
    ],
  ]
  for (const [cls, labels] of byWords)
    test(`an unknown menu with a ${cls} word gets that warning, in a row or in the title`, () => {
      for (const label of labels) {
        const want = { menu: cls, warning: WARN[cls] }
        expect(judge(['Choose how to go on'], [label, 'Cancel']), label).toEqual(want)
        expect(judge([label], ['Go on', 'Stay']), `title: ${label}`).toEqual(want)
      }
    })

  test.each([
    [['This will dele-', 'te it'], 'destructive'],
    [['This will de', 'lete it'], 'destructive'],
    [['Skip the per', 'mission checks'], 'grant'],
    [['It will pub', 'lish the notes'], 'outward'],
    [['Sign in with your pass', 'word'], 'account'],
  ] as const)('a word cut in two by the end of a row is still read: %j', (rows, cls) => {
    expect(judge([...rows], ['Go on', 'Stay']).warning).toContain(WARN[cls])
  })

  test('an unknown menu with none of those words gets the unknown warning', () => {
    for (const [rows, options] of [
      [['Choose an output format'], ['JSON', 'CSV', 'Cancel']],
      [['Which branch should the notes describe?'], ['main', 'release-2']],
      [['Pick a skill'], ['Cooking', 'Backdrop painting']],
      [['Claude wants to use your browser tab'], ['Let it', 'Cancel']],
      [['Pick one'], ['Рun', 'Stay']],
    ] as [string[], string[]][])
      expect(judge(rows, options), `${rows} ${options}`).toEqual({ menu: 'unknown', warning: WARN.unknown })
  })

  test('two classes at once: both lines, money first, then losing work, access, sending, the account', () => {
    expect(judge(['Pick one'], ['Delete the payment method', 'Stay'])).toEqual(lines('money', 'destructive'))
    expect(judge(['Pick one'], ['Always buy more', 'Stay'])).toEqual(lines('money', 'grant'))
    expect(judge(['Pick one'], ['Always delete it', 'Stay'])).toEqual(lines('destructive', 'grant'))
    expect(judge(['Pick one'], ['Always send it', 'Stay'])).toEqual(lines('grant', 'outward'))
    expect(judge(['Pick one'], ['Send it from my account', 'Stay'])).toEqual(lines('outward', 'account'))
  })
})
