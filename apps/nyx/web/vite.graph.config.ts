import { defineConfig } from 'vite';

// The 3D graph is its own small bundle, not part of the app's. The app builds to ONE code file (`bundleStrategy: 'single'` in vite.config.ts: Safari remembers a file that failed
// to load), and with that setting a dynamic import() is folded into the one file: the 3D libraries (about 1.4 MB) would then load on every screen. So they are built here,
// first, into static/graph/ (Kit copies static/ into the client output, and the node adapter serves it), and the graph screen imports the file by its address only when it
// will draw a graph. vite.config.ts bakes that address in (__NYX_GRAPH_URL__, with a hash of the file so a new build is a new address).
// NYX_TEST_HOOKS=1 (the end-to-end build only) keeps the few read-only hooks the tests use to find a page on the screen; every other build compiles them out.
export default defineConfig({
  publicDir: false,
  define: { __NYX_TEST_HOOKS__: JSON.stringify(process.env.NYX_TEST_HOOKS === '1') },
  build: {
    lib: { entry: 'src/lib/graph/entry.ts', formats: ['es'], fileName: () => 'graph.js' },
    outDir: 'static/graph',
    emptyOutDir: true,
    target: 'es2022',
    minify: true,
    sourcemap: false,
    reportCompressedSize: true,
  },
});
