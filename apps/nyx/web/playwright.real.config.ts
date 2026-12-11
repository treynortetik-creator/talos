import { defineConfig, devices } from '@playwright/test';
import { listed } from './test/real/env.ts';

// The same tests-as-rules, against a REAL core that someone else runs (and the edge in front of it). This starts ONLY the web app:
// not the core, not the edge. Settings (all required):
//   NYX_CORE_URL   where the core answers (the web app asks it, server to server)
//   NYX_BASE_URL   the public address the browser uses: the edge's, and the web app's own NYX_PUBLIC_URL (npm run test:real builds the app for it: the app is built per address)
//   NYX_WEB_PORT   the port the web app listens on (the edge sends it everything that is not an /auth path)
//   NYX_REAL_ROUTES  comma list of home,page,search,team,reviews,history,graph,import,signin,consent: which groups run. Required (unset or empty is an error); an unknown name is an error; a group not listed is reported skipped.
//                    The run also fails when no test passed (everything skipped, or nothing found), so it cannot be green and empty.
//                  (import needs the core's import routes and NYX_IMPORT_ZIP: the fixture zip of the core's scripts/import-e2e-zip.ts; history needs the core's History routes, and NYX_HISTORY=on on the web app: set it in the environment this config is started from; graph needs the core's GET /api/graph)
//   NYX_REAL_USER, NYX_REAL_PASSWORD  optional: a local account, for the sign-in and consent groups
const need = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
};
const base = need('NYX_BASE_URL');
const port = need('NYX_WEB_PORT');
const core = need('NYX_CORE_URL');
listed(); // fails here, at config time, when NYX_REAL_ROUTES is unset, empty or names a group that does not exist

export default defineConfig({
  testDir: 'test/real',
  outputDir: 'test-results/real',
  retries: 0,
  workers: 1,
  fullyParallel: false,
  reporter: [['list'], ['./test/real/require-ran.ts']],
  use: { baseURL: base, trace: 'retain-on-failure' },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'pixel', use: { ...devices['Pixel 8'] } },
    { name: 'iphone', use: { ...devices['iPhone 15'] } },
  ],
  webServer: {
    command: 'node server.js',
    url: `http://127.0.0.1:${port}/sign-in`,
    reuseExistingServer: false,
    env: { BODY_SIZE_LIMIT: '210M', PORT: port, HOST: '127.0.0.1', NYX_PUBLIC_URL: base, NYX_CORE_URL: core, ...(process.env.NYX_HISTORY ? { NYX_HISTORY: process.env.NYX_HISTORY } : {}) },
  },
});
