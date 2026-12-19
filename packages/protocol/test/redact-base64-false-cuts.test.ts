// #2079: the bare-base64-with-slash rule must cut (almost) nothing that main's rules left alone in a path or a URL. The rule only adds
// cuts, so "main's output" is redact() with `withoutBase64Slash`; every input here must come out the same with and without the rule.
// Near-zero false cuts, measured: 56 of 1.6 million path forms (extensionless relative paths built from 2-letter words), pinned
// below as a known residual. The golden file (redact-base64-slash.test.ts) is a second check on the same ground.
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { redact } from '../src/redact.ts'
import { redactForPeer } from '../src/redact-peer.ts'
import { corpus, ownerMessage1 } from './fixtures/redact-base64-corpus.ts'

const off = { withoutBase64Slash: true }
const same = (x: string): boolean => redact(x) === redact(x, off)
const differing = (xs: Iterable<string>): string[] => {
  const bad: string[] = []
  for (const x of xs) if (!same(x)) bad.push(x.slice(0, 160))
  return bad
}

// Real-world addresses and routes. Ids are made-up look-alikes of the usual shapes.
const id = (n: number, seed = 3): string =>
  Array.from({ length: n }, (_, i) => 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'[(i * 7 + seed * 11 + (i >> 2)) % 36]).join(
    '',
  )
const urls = (): string[] => [
  `https://www.youtube.com/channel/UC${id(22)}`,
  `https://www.youtube.com/watch?v=${id(11)}&list=PL${id(32, 4)}`,
  `https://www.youtube.com/embed/${id(11, 5)}?rel=0&modestbranding=1`,
  `https://i.ytimg.com/vi/${id(11, 6)}/hqdefault.jpg`,
  `https://img.youtube.com/vi/${id(11, 7)}/maxresdefault.jpg`,
  `https://open.spotify.com/track/${id(22, 8)}?si=${id(16, 9)}`,
  `https://open.spotify.com/playlist/${id(22, 10)}`,
  `https://fonts.gstatic.com/s/roboto/v30/${id(40, 11)}.woff2`,
  'https://fonts.googleapis.com/css2?family=Open+Sans:wght@400;700&display=swap',
  'https://company.atlassian.net/wiki/spaces/ENG/pages/123456789/Release+Process+For+Mobile+Apps+Q4+2026',
  'https://company.atlassian.net/wiki/display/ENG/Release+Process+For+Mobile+Apps+Q4+2026+Plan',
  'https://www.google.com/maps/place/Golden+Gate+Bridge/@37.8199286,-122.4782551,17z/data=!3m1!4b1',
  'https://www.google.com/maps/place/Statue+of+Liberty+National+Monument/@40.6892494,-74.0445004,17z',
  `s3://my-bucket/uploads/2026/12/${id(14)}/thumb`,
  `s3://my-bucket/uploads/user-uploads/${id(14, 2)}/Original2/thumb`,
  `GET /_next/static/${id(21, 12)}/_buildManifest.js`,
  `GET /_next/static/chunks/pages/${id(20, 13)}/index-Abc123Def456.js`,
  'GET /v1/users/me/Cart2/Items/xYz12AbC9qWe HTTP/1.1',
  `GET /v1/users/me/Cart2/Items/${id(12, 14)} HTTP/1.1`,
  `POST /api/v2/Orders3/${id(12, 15)}/Lines4/Refund5 HTTP/1.1`,
  'DELETE /api/v2/Threads9/ListAll3/ByOwner4/WithPaging5 HTTP/1.1',
  'https://es-abstract.example.org/2023/IsBigIntElementType',
  `https://github.com/owner/repo/blob/feature/Add2Redaction/packages/protocol/src/${id(10)}.ts`,
  'https://github.com/owner/talos-app/blob/release/0.1.x/packages/protocol/src/Redact2/RuleSet3',
  'https://github.com/owner/talos-app/tree/plain/h-2079/packages/protocol/test/fixtures',
  `https://github.com/owner/talos-app/commit/${'0123456789abcdef'.repeat(2).slice(0, 40)}`,
  'https://github.com/owner/talos-app/pull/2079/files#diff-Ab12Cd34',
  'https://gitlab.com/group/subgroup/project/-/blob/main/src/Main2/Entry3/Handler4.kt',
  'https://gitlab.com/group/subgroup/project/-/merge_requests/123/diffs',
  'docker pull ghcr.io/owner/talos-app/bridge-Runtime2:0.1.40',
  'docker pull registry.example.com:5000/team/Service2/ApiGateway3/Frontend4:v1.2.3',
  'FROM docker.io/library/node:24-bookworm-slim@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  'https://registry.npmjs.org/@scope/some-package/-/some-package-12.0.3.tgz',
  'https://registry.npmjs.org/@angular/compiler-cli/-/compiler-cli-17.3.0.tgz',
  'https://registry.npmjs.org/typescript/-/typescript-5.6.2.tgz',
  'go get github.com/owner/Some-Module2/pkg/Subpackage3/Handlers4@v1.2.3',
  'import "github.com/aws/aws-sdk-go-v2/service/s3/types/Bucket2Location"',
  'golang.org/x/tools/go/analysis/passes/Printf2Check/analyzer',
  'at com.example.talos.supervisor.AgentRunner2.runLoop(AgentRunner2.java:120)',
  'import com.example.talos.supervisor.RunnerFactory3.createDefault4',
  'src/main/kotlin/com/example/talos/supervisor/AgentRunner2/StartLoop3Handler.kt',
  'src/main/java/com/example/talos/supervisor/AgentRunner2/StartLoop3Handler.java',
  '/Users/alex/Library/Developer/Xcode/DerivedData/Talos-abcdefghijklmnopqrstuvwxyzab/Build/Products/Debug/Talos.app',
  '/Users/alex/Library/Developer/Xcode/DerivedData/Talos-abcdefghijklmnopqrstuvwxyzab/Index.noindex/DataStore',
  '~/Library/Developer/CoreSimulator/Devices/0A1B2C3D-4E5F-6789-ABCD-EF0123456789/data/Containers/Bundle/Application',
  '~/Library/Developer/Xcode/Archives/2026-12-17/Talos2 12-17-26, 10.11 AM.xcarchive',
  '~/Library/Application Support/Talos/state/bridge/Sessions2/ThreadStore.sqlite',
  '~/Library/LaunchAgents/io.github.chronos.tick.plist',
  'https://docs.example.com/GettingStarted/InstallOnMacOS14/Troubleshoot',
  'https://docs.example.com/docs/GettingStarted/InstallOnMacOS14/Troubleshoot/CommonProblems2',
  'https://learn.microsoft.com/en-gb/dotnet/api/system.net.http.httpclient.getasync?view=net-8.0',
  'https://developer.apple.com/documentation/foundation/urlsession/datatask(with:completionhandler:)',
  'https://developer.mozilla.org/en-GB/docs/Web/API/Fetch_API/Using_Fetch',
  'https://en.wikipedia.org/wiki/Hypertext_Transfer_Protocol#HTTP/1.1_request_messages',
  'https://stackoverflow.com/questions/12345678/how-to-redact-a-secret-from-a-log-file-with-regex',
  'https://pypi.org/project/Some-Package2/12.0.3/Files3/Download4/Wheel5',
  `https://files.pythonhosted.org/packages/ab/cd/${'0123456789abcdef'.repeat(4).slice(0, 60)}/package-1.0.tar.gz`,
  `https://raw.githubusercontent.com/owner/talos-app/main/packages/protocol/src/Redact2/Rules3/CatchAll4Rule`,
  'https://cdn.jsdelivr.net/npm/@scope/Some-Package2@1.2.3/dist/Bundle3/index.min.js',
  'https://unpkg.com/@scope/some-package@1.2.3/dist/Bundle3/Index4.esm.js',
  'https://storage.googleapis.com/my-bucket/Backups2026/12/Daily3/Database4.sql.gz',
  'https://my-bucket.s3.amazonaws.com/Backups2026/12/Daily3/Database4.sql.gz',
  'https://api.github.com/repos/owner/Talos-App2/git/trees/main?recursive=1',
  `https://example.com/a/b/c/${id(40, 16)}/download?token=abc`,
  `https://cdn.example.com/assets/${id(36, 17)}/Logo2.svg`,
  'git://github.com/owner/talos-app.git',
  'ssh://github.com/owner/Talos-App2/Sub3/Module4.git',
  'file:///home/alex/Projects/Talos2/packages/protocol/src/Redact3/Rules4/CatchAll5.ts',
  'rsync -av ~/Documents/Backups2026/12/Daily3/ alex@host:/srv/Backups2026/12/Daily3/Database4',
  '/Applications/Talos.app/Contents/Resources/Bridge2Runtime/node_modules/Better3Sqlite/build/Release',
  '/opt/homebrew/Cellar/node/24.1.0/lib/node_modules/npm/node_modules/@npmcli/arborist2/lib/Shrinkwrap',
  '/usr/local/Cellar/python@3.12/3.12.4/Frameworks/Python.framework/Versions/3.12/lib/python3.12/site-packages/Pip2Vendor',
]

describe('no false cut on paths and addresses', () => {
  it('the hand list of real-world addresses, bare and in sentences, quotes and markup', () => {
    const list = urls()
    expect(list.length).toBeGreaterThanOrEqual(60)
    const forms: ((u: string) => string)[] = [
      (u) => u,
      (u) => `see ${u} for it`,
      (u) => `see ${u}.`,
      (u) => `"${u}"`,
      (u) => `'${u}'`,
      (u) => `(${u})`,
      (u) => `<${u}>`,
      (u) => `[link](${u})`,
      (u) => `{"url":"${u}"}`,
      (u) => `url=${u}`,
      (u) => `a: ${u}, b`,
      (u) => `${u}\nnext line`,
      (u) => `curl -s ${u}`,
    ]
    expect(differing(list.flatMap((u) => forms.map((f) => f(u))))).toEqual([])
  })
  it('markup, generics, autolinks and placeholders in angle brackets', () => {
    const k = id(36, 21)
    const markup = [
      `<a href="https://example.com/docs/${id(12, 22)}/GettingStarted/Install2">docs</a>`,
      `<img src="https://cdn.example.com/assets/${k}/Logo2.svg" alt="x">`,
      `<img src=https://cdn.example.com/assets/${k}/Logo2.svg>`,
      '<div class="Card2 Item3 Wrapper4/Inner5 AbC12dEf34 Grid9">',
      '<script src="/static/js/Main2/Bundle3/vendor.js"></script>',
      'Map<String, List<Foo2Bar>> cache = new HashMap<>();',
      'val m: Map<String, List<Foo2Bar3Baz4>> = emptyMap()',
      'let x: Array<Record<string, X9>> = []',
      'func load() -> Result<Array<Thread9Item>, Error>',
      'std::vector<std::pair<Foo2, Bar3>> v;',
      '<https://github.com/org/Repo2/blob/main/src/Foo.ts>',
      '<https://github.com/org/Repo2/tree/main/packages/protocol/src/Redact2/Rules3>',
      '<your-api-key-goes-here/AbCd>',
      '<TOKEN>',
      '<org>/<repo>',
      '<org>/<repo>/blob/main/src/Foo2/Bar3',
      'clone <org>/<repo>/Sub2/Module3 into ~/Projects',
      '<path/to/Some2/File3/in/your/repo/Here4>',
    ]
    expect(differing(markup)).toEqual([])
  })
  it('known residual: extensionless relative paths built from 2-letter words are cut (accepted, measured 56 of 1,592,916 forms)', () => {
    const cut = [
      'git checkout feature/AddOAuth2LoginForMacOS14Users/Part2',
      "import { x } from 'src/v6/OutputBuilders/JsMinArrBuilder'",
      'see helpers/convertX509PublicKeyToCOSE now',
      'docs/v2/GettingStarted/InstallOnMacOS14/Troubleshoot',
    ]
    for (const x of cut) {
      expect(redact(x), x).toContain('[redacted]')
      expect(redact(x, off), x).toBe(x)
    }
  })
  it('the review examples keep their host', () => {
    expect(redact(`https://www.youtube.com/channel/UC${id(22)}`)).toBe(`https://www.youtube.com/channel/UC${id(22)}`)
    expect(redact('GET /v1/users/me/Cart2/Items/xYz12AbC9qWe HTTP/1.1')).toBe(
      'GET /v1/users/me/Cart2/Items/xYz12AbC9qWe HTTP/1.1',
    )
  })
  it('the frozen corpus (repo paths, shas, identifiers)', () => {
    // message 1 holds a real bare base64 line: it is the one input the rule is meant to change (see redact-base64-slash.test.ts)
    expect(differing(corpus().filter((x) => x !== ownerMessage1()))).toEqual([])
  })
  it('redactForPeer is the same with and without the rule on the hand list', () => {
    const without = (t: string, o: { log?: boolean }) => redact(t, { ...o, ...off })
    for (const u of urls()) expect(redactForPeer(u).text, u).toBe(redactForPeer(u, {}, without).text)
  })

  const root = join(fileURLToPath(new URL('../../..', import.meta.url)), 'node_modules')
  const walk = (dir: string, out: string[], rel: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (out.length >= 150_000) return
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(join(dir, e.name), out, r)
      else out.push(r)
    }
  }
  let have = true
  try {
    readdirSync(root)
  } catch {
    have = false
  }
  // skip: node_modules is not installed in this checkout, so there are no real package paths to walk
  it.skipIf(!have)(
    'every file path under node_modules (up to 150,000), as written, with ./ and /abs/ in front and in a sentence',
    () => {
      const paths: string[] = []
      walk(root, paths, 'node_modules')
      expect(paths.length).toBeGreaterThan(1000)
      const bad: string[] = []
      for (const p of paths) {
        for (const x of [p, `./${p}`, `/srv/app/${p}`, `open ${p} now`, `at ${p}.`])
          if (!same(x)) bad.push(x.slice(0, 160))
      }
      expect(bad.slice(0, 20)).toEqual([])
      expect(bad.length).toBe(0)
    },
  )
})
