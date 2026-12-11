// The node adapter refuses a request body over BODY_SIZE_LIMIT (512 KB unless set), and the import upload is up to 200 MB through POST /import/upload (the edge allows
// that on exactly that path and 1 MB everywhere else). So the web app must be run with a limit that lets it through, in the image and in the test run.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('the web app lets a 200 MB import upload through', () => {
  it('the image sets BODY_SIZE_LIMIT to 210M (200 MB and the form around the files)', () => {
    expect(readFileSync('../railway/web.Dockerfile', 'utf8')).toMatch(/^ENV BODY_SIZE_LIMIT=210M$/m);
  });
  it('the end-to-end run sets it for every web app it starts', () => {
    const t = readFileSync('playwright.config.ts', 'utf8');
    const starts = t.match(/command: 'node server\.js'/g)?.length ?? 0;
    expect(starts).toBeGreaterThan(0);
    expect(t.match(/BODY_SIZE_LIMIT: BODY/g)?.length).toBe(starts);
  });
  it('the README and DEPLOY.md say so', () => {
    expect(readFileSync('README.md', 'utf8')).toMatch(/BODY_SIZE_LIMIT=210M/);
    expect(readFileSync('../DEPLOY.md', 'utf8')).toMatch(/BODY_SIZE_LIMIT=210M/);
  });
  it('server.js lets an upload take as long as the core does (30 minutes, so 35), and keeps a header timeout', () => {
    const t = readFileSync('server.js', 'utf8');
    expect(t).toMatch(/server\.requestTimeout = 35 \* 60_000;/);
    expect(t).toMatch(/server\.headersTimeout = /);
  });
});
