// A shell command in the owner's words, for the working line. Only a command whose whole line is one well-known thing is named; for
// any other the caller says its one phrase for a command, never the raw command (the curtain sheet shows that).

const RUN = '(?:(?:npm|pnpm|yarn|bun)(?: (?:-r|-w|--silent|(?:--filter|-F|-C|--prefix) \\S+))* (?:run )?)'
const EXEC = '(?:(?:npx|bunx|pnpm exec|yarn|uv run|poetry run|python3? -m) )?'
const END = '(?=[ :]|$)'

const KNOWN: readonly [RegExp, string][] = [
  [
    new RegExp(
      `^(?:${RUN}test|${EXEC}(?:vitest|jest|pytest|playwright test)|(?:cargo|go|swift|deno|make) test|xcodebuild test)${END}`,
    ),
    'Running the tests',
  ],
  [
    new RegExp(`^(?:${RUN}(?:typecheck|type-check|lint|check)|${EXEC}(?:tsc|biome|eslint|ruff|mypy))${END}`),
    'Checking the code',
  ],
  [new RegExp(`^(?:${RUN}build|(?:cargo|go|swift|make) build)${END}`), 'Building the project'],
  [
    new RegExp(`^(?:(?:npm|pnpm|yarn|bun) (?:install|ci|i|add)|pip3? install|brew install)${END}`),
    'Installing packages',
  ],
]
/** Parts that go along with a command and are not what it is for. */
const ASIDE = /^(?:cd|export|echo|true|set)(?: |$)/

/** "Running the tests" for `cd app && npm test -- x | tail`; undefined when the line is not plainly one known thing. */
export function commandWords(command: string): string | undefined {
  // quoted text is never read as a command; a here-document or a quote left open cannot be told apart from one
  const bare = command.replace(/'[^']*'|"[^"]*"/g, 'Q')
  if (/['"`]|<<|\$\(/.test(bare)) return undefined
  let words: string | undefined
  for (const part of bare.split(/&&|\|\||[;\n]|(?<!>)&(?!>)/)) {
    // the first command of a pipe, without variables set in front of it
    const cmd = (part.split('|')[0] ?? '')
      .trim()
      .replace(/\s+/g, ' ')
      .replace(/^(?:\w+=\S* )+/, '')
    if (cmd === '' || ASIDE.test(cmd)) continue
    const known = KNOWN.find(([re]) => re.test(cmd))?.[1]
    if (!known || (words && words !== known)) return undefined
    words = known
  }
  return words
}
