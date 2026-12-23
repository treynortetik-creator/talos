import { describe, expect, it } from 'vitest'
import { tidyTail } from '../../src/features/threads/liveTail.ts'

describe('tidyTail: no half Markdown mark while a reply is written', () => {
  it.each([
    ['Plan\n\n**Aftern', 'Plan\n\n**Aftern**'],
    ['Plan\n\n**Afternoon:*', 'Plan\n\n**Afternoon:**'],
    ['**Morning:** at 8. **Mid', '**Morning:** at 8. **Mid**'],
    ['Plan\n\n**', 'Plan'],
    ['She said **', 'She said '],
    ['run `git sta', 'run `git sta`'],
    ['use `a ** b` and **c', 'use `a ** b` and **c**'],
    ['- water\n- ', '- water'],
    ['- water\n-', '- water'],
    ['Steps:\n\n1.', 'Steps:'],
    ['Done.\n\n##', 'Done.'],
    ['See [the page](https://exa', 'See the page'],
  ])('%j is drawn as %j', (sofar, drawn) => {
    expect(tidyTail(sofar)).toBe(drawn)
  })
})
