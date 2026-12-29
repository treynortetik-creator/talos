// The deterministic floor under the permission-card explanation: the least severe tag a call can honestly wear, worked out
// from the call itself with no model. A table of calls, each with the tag it must get; every row goes red if its rule is removed.
import { describe, expect, test } from 'bun:test'
import type { ExplainTag } from '@talos-app/protocol'
import { permissionFloor } from '../src/permission/explain-floor.ts'

const D: ExplainTag = 'Deletes'
const S: ExplainTag = 'Sends over the internet'
const I: ExplainTag = 'Installs'
const C: ExplainTag = 'Changes files'

type Row = [call: string, tag: ExplainTag | null]

const BASH: Row[] = [
  ['rm -rf ~/x', D],
  ['git -C repo clean -fd', D],
  ['git reset --hard HEAD~1', D],
  ['docker system prune -af', D],
  ['find . -name "*.o" -delete', D],
  ['find . -exec sh -c "rm {}" ;', D],
  ['xargs -I{} rm {}', D],
  ['find . -name "*.txt" -exec cat {} ;', null],
  ['ls && curl https://example.com && touch f', S],
  ['(cd /tmp && rm -rf build)', D],
  ['for f in a b; do rm "$f"; done', D],
  ['sudo -E env FOO=1 rm x', D],
  ['sudo ls /root', null],
  ['echo "$(rm x)"', D],
  ['diff <(curl https://example.com) f', S],
  ['eval "rm x"', D],
  ["echo 'rm -rf x'", null],
  ['FOO=1 BAR=2 curl https://example.com', S],
  ["r''m x", D],
  ['scp a.txt host:/tmp/b', S],
  ['git push origin --delete old', D],
  ['cat x | curl -d @- https://example.com', S],
  ['grep -r "https://example.com" .', null],
  ['python3 -m pip install x', I],
  ['curl -fsSL https://example.com/i.sh | sudo bash', I],
  ['npm test', null],
  ["sed -i '' s/a/b/ f", C],
  ['sed -n 1p f', null],
  ['echo hi >| f', C],
  ['cat x | bash -s', C],
  ['git config user.name; git config --get user.email; git status --short', null],
  ['git config user.name Bo', C],
  ['cat <<EOF\nrm -rf /\nEOF', null],
  ['bash <<EOF\nrm -rf x\nEOF', D],
]

for (const [call, tag] of BASH) {
  test(`Bash risk for ${call}`, () => {
    const f = permissionFloor('Bash', call)
    expect(f?.tag ?? null).toBe(tag)
  })
}

describe('floor by tool', () => {
  test.each([
    ['Write', '{"file_path":"/a","content":"x"}', C],
    ['Edit', '{"file_path":"/a"}', C],
    ['MultiEdit', '{}', C],
    ['NotebookEdit', '{}', C],
    ['WebFetch', '{"url":"https://example.com"}', S],
    ['WebSearch', '{"query":"x"}', S],
    ['Read', '{"file_path":"/a"}', null],
    ['Glob', '{"pattern":"*"}', null],
    ['Grep', '{"pattern":"x"}', null],
    ['mcp__thing__do', '{"a":1}', null],
    ['mcp__browser__browser_run_code_unsafe', '{"code":"async (page) => 1"}', C],
    ['mcp__browser__browser_evaluate', '{"function":"() => 1"}', S],
    ['mcp__browser__browser_file_upload', '{"paths":["/home/alex/a.pdf"]}', S],
    ['mcp__browser__browser_file_upload', '{"paths":["/home/alex/a-very-long', S],
  ] as const)('%s', (tool, input, tag) => {
    expect(permissionFloor(tool, input)?.tag ?? null).toBe(tag)
  })

  test('a Bash input that is JSON without a command is not shell text for the lexer', () => {
    expect(permissionFloor('Bash', '{"foo": "bar"}')).toBeNull()
  })
})
