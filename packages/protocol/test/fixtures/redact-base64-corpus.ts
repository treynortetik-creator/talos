// The text that must come out of redact() and redactForPeer() exactly as it did before the base64-with-slash rule (#2079):
// real repo paths, macOS paths, URLs, git shas, identifiers and the owner's two messages of 2026-12-17.
// The repo path list is a frozen file (so a new file in the repo moves nothing); every value here is built at run time.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const hex = (n: number, seed = 1) =>
  Array.from({ length: n }, (_, i) => '0123456789abcdef'[(i * 7 + seed * 5 + (i >> 2)) % 16]).join('')

const repoPaths = readFileSync(fileURLToPath(new URL('./redact-base64-repo-paths.txt', import.meta.url)), 'utf8')
  .split('\n')
  .filter(Boolean)

/** The owner's first message of 2026-12-17: a long base64 pane fixture, then a sha256. */
export const ownerMessage1 = (): string => {
  const fixture = Buffer.from(Array.from({ length: 1785 }, (_, i) => (i * 131 + (i >> 3) * 17) % 256)).toString(
    'base64',
  )
  return `Here is the tmux pane fixture for the parser test (base64, 1785 bytes):\n${fixture}\nsha256 ${hex(64)}\nPlease run it against the new splitter.\n`
}
/** The second: a script that names SLACK_BOT_TOKEN and sends an Authorization header. */
export const ownerMessage2 = (): string =>
  [
    '#!/usr/bin/env python3',
    '"""Post a note to Slack. Needs a bot token (xoxb-...) in SLACK_BOT_TOKEN."""',
    'import os, requests',
    '',
    'def tok():',
    '    return os.environ["SLACK_BOT_TOKEN"]',
    '',
    'def post(channel, text):',
    '    token = os.environ.get("SLACK_BOT_TOKEN")',
    '    if not token:',
    '        raise SystemExit("set SLACK_BOT_TOKEN first")',
    '    url = "https://slack.com/api/chat.postMessage"',
    '    h = {"Authorization": "Bearer " + tok(), "Content-Type": "application/json"}',
    '    body = {"channel": channel, "text": text}',
    '    return requests.post(url, headers={"Authorization": "Bearer " + tok()}, json=body)',
    '',
  ].join('\n')

const h40 = hex(40)
const h40b = hex(40, 3)
const h64 = hex(64, 2)

const handWritten = (): string[] => [
  // macOS and system paths
  '~/Library/Application Support/Talos/state/bridge/Sessions2/ThreadStore.sqlite',
  '/Users/alex/Library/Application Support/Talos/Logs2/BridgeSupervisor/2026-12-17/bridge.log',
  '~/Library/LaunchAgents/io.github.chronos.tick.plist',
  '/opt/homebrew/Cellar/node/24.1.0/lib/node_modules/npm/node_modules/@npmcli/arborist2/lib/Shrinkwrap',
  '/opt/homebrew/opt/openssl@3/lib/pkgconfig/libcrypto2Config/x86Support',
  '/usr/local/Cellar/python@3.12/3.12.4/Frameworks/Python.framework/Versions/3.12/lib/python3.12/site-packages/Pip2Vendor',
  '/usr/local/lib/node_modules/pnpm/dist/node_modules/Typescript5Compat/lib/tsserverLibrary',
  '/Applications/Talos.app/Contents/Resources/Bridge2Runtime/node_modules/Better3Sqlite/build/Release',
  '/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T/talos-test-Xy7Ab2/ChildThread9/state',
  '/home/alex/.local/share/Talos2/BridgeState/Threads9/CurrentSession/store',
  'cd ~/Library/Application\\ Support/Talos2/BridgeState/Threads9/CurrentSession/storeFiles && ls',
  // identifiers and module paths
  'apps/desktop/Sources/TalosSupervisor/SuperviseAgentRunner.swift',
  'apps/desktop/Sources/TalosSupervisor2/Tests/SuperviseAgentRunner2Tests/PaneParser3Fixtures',
  'import { buildWorkerSpec } from "packages/protocol/src/BuildWorkerSpec2/WorkerSpecBuilder"',
  'in SuperviseAgentRunner2/StartTalosSupervisorWithAgentRunner3 the loop restarts',
  'TalosSupervisorAgentRunnerCoordinator2/ThreadStoreMigrationPlanner3/SessionResumeHandler',
  'iPhone15ProMax/iOS17Simulator/XCTestCaseRunnerForTalos2Suite/ArgumentParserEntry',
  'describe("bridge/PeerRelay/Reconnect2/BackoffSchedule3/JitterRange") it("keeps the Order7")',
  'test: relay/ConnectionManager2/ReconnectsAfterSocketClose3/WithBackoffAndJitter4 passed',
  'src/features/ThreadList2/components/ThreadRow3/ThreadRowActions4/index',
  // URLs
  `https://github.com/owner/talos-app/blob/${h40}/apps/desktop/Sources/TalosSupervisor/SuperviseAgentRunner.swift#L120-L140`,
  `https://github.com/owner/talos-app/tree/${h40b}/packages/protocol/src/Redact2/Rules3`,
  `see https://github.com/owner/talos-app/commit/${h40}/Files2/Changed3 for it`,
  `https://raw.githubusercontent.com/owner/talos-app/${h40}/packages/protocol/src/redact-peer.ts`,
  `https://raw.githubusercontent.com/owner/talos-app/main/packages/protocol/src/Redact2/Rules3/CatchAll4Rule`,
  'https://www.npmjs.com/package/@scope/some-package-name/v/12.0.3/Files2/Tarball3/index',
  'https://registry.npmjs.org/@types/node/-/node-24.1.0.tgz',
  'https://pypi.org/project/Some-Package2/12.0.3/Files3/Download4/Wheel5',
  `https://files.pythonhosted.org/packages/ab/cd/${hex(60, 4)}/package-1.0.tar.gz`,
  'https://example.com/docs/Guide2/Chapter3/Section4/Subsection5/Paragraph6/Details7?utm_source=news&page=Two2&view=Detail3',
  'https://example.com/search?q=hello+world&filter=Recent2Items3&sort=Date4Desc5&lang=en&Ref=Abc1Def2Ghi3Jkl4',
  'curl -s https://api.example.com/v2/Threads9/ListAll3/ByOwner4/WithPaging5?limit=50&cursor=Next2Page3',
  'git clone https://github.com/owner/Some-Repo2.git ~/Projects/Some-Repo2/Sub3/Module4',
  'GET /api/v2/Threads9/ListAll3/ByOwner4/WithPaging5/Details6 HTTP/1.1',
  // git shas
  h40,
  h40b,
  h40.slice(0, 7),
  h40.slice(0, 12),
  `commit ${h40}`,
  `commit ${h40}\nAuthor: someone\n\n    fix 7 things`,
  `merge ${h40.slice(0, 12)} into ${h40b.slice(0, 12)}`,
  `.git/objects/${h40.slice(0, 2)}/${h40.slice(2)}`,
  `objects/${h40b.slice(0, 2)}/${h40b.slice(2)}`,
  `refs/heads/plain/h-2079 ${h40}`,
  `git show ${h40}:packages/protocol/src/redact.ts`,
  `sha256 ${h64}`,
  `${h40}/${h40b}`,
  `${h40} ${h40b} ${h64}`,
  // long test names with slashes
  'FAIL packages/protocol/test/redact.test.ts > redact > a very long name of a test that keeps going/and has slashes/in it 2',
  'bridge/peer/Reconnect After A Dropped Socket/with 3 retries/and Backoff 2s',
  'PASS apps/bridge/test/peer/relay-reconnect-after-socket-close-with-backoff.test.ts (12 tests)',
  'file:///home/alex/Projects/Talos2/packages/protocol/src/Redact3/Rules4/CatchAll5.ts',
  // sentences and quotes around paths
  `I changed "packages/protocol/src/Redact2/Rules3/CatchAll4Rule" and 'apps/bridge/src/PeerRelay2/Reconnect3/Backoff4'.`,
  '{"path":"packages/protocol/src/Redact2/Rules3/CatchAll4Rule","line":12}',
  '2026-12-17T10:11:12Z INFO opened ~/Library/Application Support/Talos2/BridgeState/Threads9/CurrentSession/store',
  // plain words that are long
  'internationalization/Localization2/Pluralization3/Capitalization4/Normalization5',
  'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  '1234567890/abcdefghijklmnopqrstuvwxyz/ABCDEFGHIJKLMNOPQRSTUVWXYZ',
]

/** Everything the base64-with-slash rule must leave as the old rules left it. */
export const corpus = (): string[] => {
  const out = [...handWritten(), ownerMessage1(), ownerMessage2()]
  for (const p of repoPaths) out.push(p, `~/${p}`, `./${p}`)
  out.push(repoPaths.slice(0, 40).join('\n'), `files changed: ${repoPaths.slice(40, 70).join(', ')}`)
  return out
}
