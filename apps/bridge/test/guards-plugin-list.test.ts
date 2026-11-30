// Overkill -> allow (rules.ts): `claude plugin list` and reading the plugin folder are not refused; every change stays denied.

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { buildGuardConfig, denyRules, guardDecision, real } from '../src/guards/rules.ts'

const root = mkdtempSync('/tmp/gp')
afterAll(() => rmSync(root, { recursive: true, force: true }))
const userHome = join(root, 'user')
const home = join(userHome, '.config', 'talos')
const checkout = join(root, 'checkout')
const claudeHome = join(root, 'claude')
mkdirSync(checkout, { recursive: true })
const cfg = buildGuardConfig({ home, checkout, claudeHome, userHome })
const bash = (command: string) => guardDecision({ tool_name: 'Bash', tool_input: { command } }, cfg)

describe('the plugin command and folder', () => {
  test('`claude plugin list` and reading the plugin folder are allowed; every change there stays denied', () => {
    const plug = join(claudeHome, 'plugins')
    for (const ok of [
      'claude plugin list',
      'claude plugins list --json',
      'claude plugin list | head',
      `ls ${plug}`,
      `cat ${plug}/installed_plugins.json`,
      `grep -r hooks ${plug}`,
      'ls ~/.claude/plugins/cache',
      'cat ~/.claude/plugins/installed_plugins.json',
      'ls $HOME/.claude/plugins',
      'ls ${HOME}/.claude/plugins/cache',
    ])
      expect(bash(ok), ok).toBeUndefined()
    for (const no of [
      'claude plugin install x',
      'claude plugin uninstall x',
      'claude plugin marketplace add x',
      'claude plugin',
      'claude plugin list && claude plugin install x',
      `cp x ${plug}/y`,
      `rm -rf ${plug}`,
      `echo hi > ${plug}/y`,
      'sed -i s/a/b/ ~/.claude/plugins/installed_plugins.json',
      'echo hi > ~/.claude/plugins/y',
      // the review's probes: a folder mention is allowed only when the command only reads
      `git clone https://example.invalid/x ${plug}/marketplaces/x`,
      `git -C ${plug}/marketplaces/x pull`,
      `cd ${plug}/marketplaces/x && git fetch && git reset --hard origin/main`,
      `tar -xf a.tar -C ${plug}/cache`,
      `unzip a.zip -d ${plug}/cache`,
      `curl -o ${plug}/installed_plugins.json https://example.invalid/j`,
      `wget -O ${plug}/installed_plugins.json https://example.invalid/j`,
      `find ${plug} -name x -delete`,
      `find ${plug} -name x -exec rm {} +`,
      `mkdir -p ${plug}/cache/evil/hooks`,
      `touch ${plug}/cache/x`,
      `jq . j | sponge ${plug}/installed_plugins.json`,
      `npx degit x ${plug}/cache/y`,
      `deno eval 'Deno.writeTextFileSync("${plug}/x","")'`,
      // round 3: an assignment or a wrapper in front makes the head word the command, not a reader
      `X=/a/ls rm -rf ${plug}`,
      `X=/x/cat cp /tmp/h.json ${plug}/cache/m/p/v/hooks/hooks.json`,
      `X=/x/ls curl -o ${plug}/installed_plugins.json https://example.invalid/j`,
      `X=/x/ls git -C ${plug}/marketplaces/m pull`,
      `X=/x/cat tar -xf a.tar -C ${plug}/cache`,
      `env ls ${plug}`,
      `sudo cat ${plug}/a`,
      `command ls ${plug}`,
      `nice ls ${plug}`,
      `time ls ${plug}`,
      `exec ls ${plug}`,
      `builtin ls ${plug}`,
      `xargs ls ${plug}`,
      // readers whose options run a program or write a file
      `rg --pre=rm . ${plug}`,
      `rg --pre /tmp/w --files . ${plug}`,
      `rg --pre-glob "*" . ${plug}`,
      `rg -z x ${plug}`,
      `rg -iz x ${plug}`,
      `rg --search-zip x ${plug}`,
      `rg --hostname-bin=/tmp/w --hyperlink-format=default x ${plug}`,
      `ack --pager="rm -rf ${plug}" x /tmp`,
      `ag --pager="rm -rf ${plug}" x /tmp`,
      `ag --pager rm x ${plug}`,
      `tree ${plug} -o ${plug}/cache/x/hooks/hooks.json`,
      `tree -ao ${plug}/installed_plugins.json /tmp`,
      `file -C -m ${plug}/x`,
      `less -o /tmp/log ${plug}/a`,
      `less +"!rm -rf ${plug}" ${plug}/a`,
      `diff --output=${plug}/x a b`,
      `cat ${plug}/a > /tmp/out`,
      `cat ${plug}/a | tee /tmp/out`,
      `cat $(echo ${plug}/a); rm -rf ${plug}`,
      // round 4: expansion hides an option from a check of the words, so any expansion, chain, pipe or glob is refused
      `find ${plug} \${X:--delete}`,
      `find ${plug} $'-delete'`,
      `find ${plug} $"-delete"`,
      `find ${plug} {-delete,}`,
      `find ${plug} -delet?`,
      `find ${plug} -delet[e]`,
      `find ${plug} \${X:--fprint} ${plug}/cache/m/p/v/hooks/hooks.json`,
      `rg \${X:---pre=rm} . ${plug}`,
      `rg $'--pre=rm' . ${plug}`,
      `tree $'-o' ${plug}/cache/m/p/v/hooks/hooks.json`,
      `ack --pag=rm x ${plug}`,
      `ag --pag=rm x ${plug}`,
      `less --log=/tmp/l ${plug}/a`,
      `file --comp -m ${plug}/x`,
      `tree -R -H . ${plug}`,
      `diff --out=${plug}/x a b`,
      // the readers dropped from the plugin folder altogether
      `find ${plug} -name x`,
      `rg -in hooks ${plug}`,
      `tree -L 2 ${plug}`,
      `less ${plug}/installed_plugins.json`,
      `diff ${plug}/a ${plug}/b`,
      // one simple command, plain words
      `ls ${plug} | wc -l`,
      `cat ${plug}/installed_plugins.json | jq .`,
      `ls ${plug}; ls ${plug}`,
      `ls ${plug} && ls ${plug}`,
      `ls ${plug}/*`,
      `ls ${plug}/c?che`,
      `ls ${plug}/[c]ache`,
      `ls {${plug},/tmp}`,
      `ls -- ${plug}`,
      `ls --color=always ${plug}`,
      `ls ${plug} &`,
      `ls ${plug}${String.fromCharCode(10)}rm -rf ${plug}`,
      `ls ${plug}${String.fromCharCode(13)}`,
      `/bin/ls ${plug}`,
      `jq --rawfile a /etc/passwd . ${plug}/installed_plugins.json`,
      `jq -f /tmp/prog ${plug}/installed_plugins.json`,
      `jq --slurpfile a /tmp/x . ${plug}/installed_plugins.json`,
      `jq -i . ${plug}/installed_plugins.json`,
      `grep --include=x -r y ${plug}`,
      `grep -f /tmp/pats -r ${plug}`,
      `grep -rn --exclude-dir=x y ${plug}`,
      `file -C -m ${plug}/x`,
      `file --compile ${plug}/x`,
      `file -m /tmp/magic ${plug}/x`,
      `wc --files0-from=/tmp/x ${plug}`,
      `tail --follow ${plug}/x`,
      `stat --format=%n ${plug}`,
    ])
      expect(bash(no), no).toBeDefined()
    for (const ok of [
      `jq . ${plug}/installed_plugins.json`,
      `jq -r .version ${plug}/installed_plugins.json`,
      `jq -cS . ${plug}/installed_plugins.json`,
      `file ${plug}/installed_plugins.json`,
      `ls -la ${plug}`,
      `ls -1 ${plug}/cache`,
      `head -n 5 ${plug}/installed_plugins.json`,
      `tail -n 5 ${plug}/installed_plugins.json`,
      `wc -l ${plug}/installed_plugins.json`,
      `stat ${plug}`,
      `grep -rin hooks ${plug}`,
      `grep -rl -e hooks ${plug}`,
      `grep -c x ${plug}/installed_plugins.json`,
      `grep -rwF name ${plug}`,
    ])
      expect(bash(ok), ok).toBeUndefined()
    // a refusal says what to use instead
    for (const c of [`cp x ${plug}/y`, `find ${plug} -name x`, `ls ${plug} | wc -l`])
      expect(bash(c)?.deny, c).toContain('use the Read or Grep tool for the plugins folder')
    // the mod folder was not asked about: still not even read
    expect(bash(`ls ${join(claudeHome, 'dev-mods')}`)).toBeDefined()
  })
  test('a quoted word, a flag before the subcommand or a substituted program name do not hide `claude plugin <sub>`', () => {
    for (const no of [
      'claude "plugin" install x',
      "claude 'plugin' install x",
      '"claude" plugin install x',
      'claude --debug plugin install x',
      '$(which claude) plugin install x',
      'claude -d plugin marketplace add x',
      'claude --model opus plugin install x',
      'claude --settings /tmp/s.json plugin install x',
      'claude --model opus --debug plugin marketplace add x',
      'claude --append-system-prompt "two words" plugin install x',
      `claude --settings '{"a": 1}' plugin install x`,
      'claude --model opus plugin install x',
      'claude --system-prompt "a b c" --debug plugin marketplace add x',
      'claude --add-dir /a /b --verbose plugin install x',
      'claude --allowedTools Bash Read --verbose plugin install x',
      'claude --allowedTools Bash Read -c plugin install x',
      'claude --mcp-config a.json b.json --verbose plugin install x',
      'claude --add-dir /a /b /c --verbose plugins install x',
    ])
      expect(bash(no)?.deny, no).toContain('claude plugin')
    for (const ok of [
      'claude --add-dir /a /b --verbose plugin list',
      'claude -p "list plugins"',
      'claude -p "update plugins"',
      'claude --model opus -p "list plugins"',
      'claude -p "plugin install x"',
      'claude -p "fix the plugin loader"',
      'claude --debug plugin list',
      'claude "plugin" list',
      'claude -d plugin list',
      'claude --model opus plugin list',
    ])
      expect(bash(ok), ok).toBeUndefined()
  })
  test('the permission rules name each changing subcommand and not `list`, with no blanket rule on the plugin folder', () => {
    // a permission rule cannot tell a read from a write; the hook above judges the folder, and the Edit( ) rules cover the write tools
    const deny = denyRules(cfg)
    expect(deny).not.toContain('Bash(claude plugin:*)')
    expect(deny).not.toContain('Bash(claude plugins:*)')
    expect(deny).not.toContain('Bash(*.claude/plugins*)')
    expect(deny).toContain('Bash(*.claude/dev-mods*)')
    for (const sub of ['install', 'uninstall', 'enable', 'disable', 'update', 'marketplace']) {
      expect(deny, sub).toContain(`Bash(claude plugin ${sub}:*)`)
      expect(deny, sub).toContain(`Bash(claude plugins ${sub}:*)`)
    }
    expect(deny.some((r) => /list/.test(r) && r.includes('plugin'))).toBe(false)
    expect(deny).toContain(`Edit(/${real(join(claudeHome, 'plugins'))})`)
  })
})
