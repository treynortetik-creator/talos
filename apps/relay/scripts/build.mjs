// Bundles the relay for production. Workspace packages (@talos-app/*) are TypeScript source, so they are BUNDLED;
// every other dependency stays external and is installed in the image (better-sqlite3 is native).
import { build } from 'esbuild'
import { buildVersion } from '../../../scripts/version.mjs'

await build({
  // the relay, and the operator's snapshot tool (dist/snapshot.js: list or restore a database snapshot, relay stopped)
  entryPoints: { index: 'src/index.ts', snapshot: 'scripts/snapshot-cli.ts' },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  sourcemap: true,
  define: { __TALOS_VERSION__: JSON.stringify(buildVersion()) },
  plugins: [
    {
      name: 'externalize-npm-deps',
      setup(b) {
        b.onResolve({ filter: /^[^./]/ }, (args) =>
          args.path.startsWith('@talos-app/') ? undefined : { path: args.path, external: true },
        )
      },
    },
  ],
})
