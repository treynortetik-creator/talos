import { defineConfig, devices } from '@playwright/test';

// Three small servers, like a deployment: the mock core, the web app, and a test-only front (test/mock/front.ts) that plays the edge:
// the contract's /auth paths go to the core, everything else to the web app. Tests talk to the front's address only, which is the web app's public address.
// Tests run one at a time: the mock core holds one state, which each test sets through /__state.
// (The ports are not the ones of the real-core suite's usual neighbours: both suites can run on one machine at once.)
export const CORE = 44940;
export const WEB = 44941;
export const FRONT = 44942;
/** A second web app, the same build with NYX_REVIEWS=off: the front sends the tests of that switch to it (POST /__front/web?to=off, and back with to=on). */
export const WEB_OFF = 44943;
/** A third web app, the same build with NYX_HISTORY=on (History is off unless it is on): the front sends the tests of History to it (POST /__front/web?to=history, and back with to=on). */
export const WEB_HISTORY = 44944;
/** A fourth web app, the same build with NYX_GRAPH=off (Explore is on unless it is off): the front sends the tests of that switch to it (POST /__front/web?to=graphoff, and back with to=on). */
export const WEB_GRAPH_OFF = 44945;
// (npm run test:e2e builds the app FOR this address: package.json says http://localhost:44942, the same.)
export const PUBLIC = `http://localhost:${FRONT}`;
/** The web apps run as the image runs them: the import upload (up to 200 MB) streams through, so the adapter's 512 KB body limit is raised (railway/web.Dockerfile). */
const BODY = '210M';

export default defineConfig({
  testDir: 'test/e2e',
  outputDir: 'test-results/artifacts',
  retries: 0,
  workers: 1,
  fullyParallel: false,
  use: { baseURL: PUBLIC, trace: 'retain-on-failure' },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'pixel', use: { ...devices['Pixel 8'] } },
    { name: 'iphone', use: { ...devices['iPhone 15'] } },
  ],
  webServer: [
    { command: 'node test/mock/core.ts', url: `http://127.0.0.1:${CORE}/healthz`, env: { PORT: String(CORE), MOCK_PUBLIC_ORIGIN: PUBLIC } },
    { command: 'node test/mock/front.ts', url: `http://127.0.0.1:${FRONT}/__front`, env: { FRONT_PORT: String(FRONT), WEB_PORT: String(WEB), WEB_OFF_PORT: String(WEB_OFF), WEB_HISTORY_PORT: String(WEB_HISTORY), WEB_GRAPH_OFF_PORT: String(WEB_GRAPH_OFF), CORE_PORT: String(CORE) } },
    {
      command: 'node server.js',
      url: `http://127.0.0.1:${WEB}/sign-in`,
      env: { BODY_SIZE_LIMIT: BODY, PORT: String(WEB), HOST: '127.0.0.1', NYX_PUBLIC_URL: PUBLIC, NYX_CORE_URL: `http://127.0.0.1:${CORE}` },
    },
    {
      command: 'node server.js',
      url: `http://127.0.0.1:${WEB_OFF}/sign-in`,
      env: { BODY_SIZE_LIMIT: BODY, PORT: String(WEB_OFF), HOST: '127.0.0.1', NYX_PUBLIC_URL: PUBLIC, NYX_CORE_URL: `http://127.0.0.1:${CORE}`, NYX_REVIEWS: 'off' },
    },
    {
      command: 'node server.js',
      url: `http://127.0.0.1:${WEB_HISTORY}/sign-in`,
      env: { BODY_SIZE_LIMIT: BODY, PORT: String(WEB_HISTORY), HOST: '127.0.0.1', NYX_PUBLIC_URL: PUBLIC, NYX_CORE_URL: `http://127.0.0.1:${CORE}`, NYX_HISTORY: 'on' },
    },
    {
      command: 'node server.js',
      url: `http://127.0.0.1:${WEB_GRAPH_OFF}/sign-in`,
      env: { BODY_SIZE_LIMIT: BODY, PORT: String(WEB_GRAPH_OFF), HOST: '127.0.0.1', NYX_PUBLIC_URL: PUBLIC, NYX_CORE_URL: `http://127.0.0.1:${CORE}`, NYX_GRAPH: 'off' },
    },
  ],
});
