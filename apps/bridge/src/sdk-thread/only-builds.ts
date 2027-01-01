// Is a command only a build, a test run or a check? One that a restart cut can run again without harm outside (rerun.ts). Read strictly:
// what is not on the list, or could bring in something else, is no.

const SCRIPT = '(?:build|compile|test|typecheck|type-check|lint|check)'
const BUILDS = new RegExp(
  `^(?:${[
    `(?:pnpm|npm|yarn|bun)(?: run)? ${SCRIPT}`,
    '(?:(?:npx|bunx|pnpm exec|pnpm|yarn) )?(?:tsc|tsgo|vitest|jest|eslint|biome (?:check|lint|format)|vite build|next build)',
    '(?:swift|go|cargo) (?:build|test)',
    'cargo (?:check|clippy)',
    'go vet',
    'pytest',
    `make ${SCRIPT}$`, // another word would be a second target
  ].join('|')})(?: |$)`,
)
/** Behind a pipe: they only shorten what is shown. */
const SHORTENS = /^(?:tail|head|grep|wc)(?: |$)/
const REACHES_OUT = /deploy|publish|release|upload|push|notari|\bsend/i

/** `looks`: does a part of it only look (permission/seen.ts)? */
export function onlyBuilds(command: string, looks: (part: string) => boolean): boolean {
  const plain = command.replace(/ ?2>&1/g, '')
  if (REACHES_OUT.test(plain) || /[`<>(){}\\]|\$|(?<!&)&(?!&)/.test(plain)) return false
  let builds = false
  for (const part of plain.split(/&&|\|\||[;|\n]/)) {
    const p = part.trim().replace(/\s+/g, ' ')
    if (p === '') continue
    if (BUILDS.test(p)) builds = true
    else if (!SHORTENS.test(p) && !looks(p)) return false
  }
  return builds
}
