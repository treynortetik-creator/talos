// How risky a generic menu card is (docs/OPTION-C.md "A menu with no reader of its own"). The Mac sends every numbered menu it can read whole;
// this says whether the card is ordinary or high risk, and the warning a high-risk card carries. The menus Claude Code is known to draw, each
// with its class, are packages/protocol/fixtures/needs-you/claude-menus-2.1.332.json: that file is the one list. A menu it does not hold is high
// risk: the list and the words below only choose which lines it gets. Nothing here refuses a menu.
import { DIALOG_WORDING, type GenericMenuWarning } from '@talos-app/protocol'
import fixture from '@talos-app/protocol/fixtures/needs-you/claude-menus-2.1.332.json' with { type: 'json' }

/** How the Mac joins a menu's rows of text into the card's subject (`PaneSelect.rowBreak`). */
const ROW_BREAK = ' ⏎ '
/** The most rows an entry's `more` pattern may stand for: a card holds 6 options in all. */
const MAX_MORE = 5
/** The longest `warning` a card takes (`Card` in the protocol). */
const WARNING_MAX = 160

type RiskyClass = Exclude<keyof typeof DIALOG_WORDING.menuWarning, 'unknown'>
export type MenuClass = RiskyClass | 'harmless'
type Entry = { class: MenuClass; title: string | null; options: string[]; more?: string }
const MENUS = fixture.menus as Entry[]

const fold = (s: string): string =>
  s.normalize('NFKC').toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim()
const same = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i])
/** `<…>` in an entry stands for words Claude Code fills in while it runs. */
const filledIn = (s: string): boolean => /<[^>]*>/.test(s)

/** A harmless menu, word for word: all the text above the options and every option in order. Anything else is another menu. */
function isHarmless(rows: string[], options: string[]): boolean {
  const text = rows.join(' ')
  return MENUS.some((m) => {
    if (m.class !== 'harmless' || m.title === null || fold(m.title) !== text) return false
    if (!same(options.slice(0, m.options.length), m.options.map(fold))) return false
    const rest = options.slice(m.options.length)
    if (m.more === undefined) return rest.length === 0
    const row = new RegExp(`^(?:${m.more})$`, 'i')
    return rest.length >= 1 && rest.length <= MAX_MORE && rest.every((r) => row.test(r))
  })
}

/**
 * The classes of the listed menus that are not harmless and that this one matches. A titled entry needs its title as the first rows of the
 * menu's text and every choice of its own that Claude Code does not fill in; an entry with no title needs exactly its choices.
 */
function listedClasses(rows: string[], options: string[]): RiskyClass[] {
  const leading = rows.map((_, i) => rows.slice(0, i + 1).join(' '))
  const found = MENUS.filter((m) => {
    if (m.class === 'harmless') return false
    if (m.title === null) return !m.options.some(filledIn) && same(options, m.options.map(fold))
    if (filledIn(m.title) || !leading.includes(fold(m.title))) return false
    return m.options.every((o) => filledIn(o) || options.includes(fold(o)))
  })
  return found.map((m) => m.class as RiskyClass)
}

/**
 * Words that name a class, each matched from a word's start. In the order the lines are said: what costs money first, then what loses work.
 * `resets` and a limit's reset are when a usage limit ends, not losing work.
 */
const WORDS: ReadonlyArray<readonly [RiskyClass, RegExp]> = [
  [
    'money',
    /\p{Sc}|\b(money|funds?\b|spend|spent|paid|pay|buy|billing|billed|bills?\b|charg|price|pricing|rates?\b|plans?\b|trials?\b|cost|credits?\b|purchas|upgrad|subscri|checkout|dollar|euros?\b|(usd|eur|gbp)\b|invoice|refund|wallet|fees?\b|usage|limit|monthly|a month\b|top up\b|place order\b|renew)/u,
  ],
  [
    'destructive',
    /\b(remov|delet|discard|overwrit|replac|(?<!limit )reset(?!s)(?! (my |your |the )?(usage )?limit)|clear|eras|wip(e|ing)|destroy|purg|revert|rollback|drop|forc|stop|terminat|kill|undone|irreversib|lose\b|losing\b|lost\b|uninstall|trash|prun|abandon|rm -)/,
  ],
  [
    'grant',
    /\b(always|don't ask|dont ask|do not ask|never ask|without|ask(ing)? again|permi|allow|approv|grant|trust|consent|enabl|disabl|turn(ing)? (it |them )?(on|off)\b|bypass|accept|install|auto\b|auto[ -]mode|skip|from now on|from here on|go ahead|remember|sandbox|mcp\b|unrestricted|yolo|danger|collaborator|restriction|use case|ohne\b|nachfrage|nunca\b|jamais\b|siempre\b|permitir|toujours\b|autoriser|sempre\b|consenti|immer\b|erlaub|zulassen|altijd\b|toestaan)/,
  ],
  [
    'outward',
    /\b(send|publish|post(s|ing)?\b|push|deploy|merg|shar(e|ing)|upload|e-?mail (it|to|them)\b|mail (it|to|them)\b|reply|tweet|invit|submit|public\b|pull request|go(ing)? live\b)/,
  ],
  [
    'account',
    /[^\s@]+@[^\s@]+|\b(account|auth|token|log[ -]?(in|on|out)\b|sign(ed|ing)?[ -]?(in|on|out|up)\b|sso\b|api[ -]?key|secret|credential|passkey|password|passphrase|(dis)?connect)/,
  ],
]

/** What the card says about the menu: `warning` null for a harmless menu (an ordinary card), else the lines of a high-risk card. */
export function genericMenuRisk(subject: string, options: readonly string[]): GenericMenuWarning {
  const rows = subject.split(ROW_BREAK).map(fold)
  const picks = options.map(fold)
  if (isHarmless(rows, picks)) return { menu: 'harmless', warning: null }
  // read twice: every row and choice apart, and the rows joined by nothing (a word cut in two by a row's end, hyphen or not)
  const texts = [[...rows, ...picks].join(' · '), rows.map((r) => r.replace(/-$/, '')).join('')]
  const listed = listedClasses(rows, picks)
  // every class the list or the words name: where the two disagree, both are said
  const named = WORDS.filter(([cls, words]) => listed.includes(cls) || texts.some((t) => words.test(t)))
  const [first] = named
  if (!first) return { menu: 'unknown', warning: DIALOG_WORDING.menuWarning.unknown }
  // all five lines are longer than a card takes: the last, least serious, is left off
  const warning = named.reduce((said, [cls]) => {
    const next = said === '' ? DIALOG_WORDING.menuWarning[cls] : `${said} ${DIALOG_WORDING.menuWarning[cls]}`
    return next.length <= WARNING_MAX ? next : said
  }, '')
  return { menu: first[0], warning }
}
