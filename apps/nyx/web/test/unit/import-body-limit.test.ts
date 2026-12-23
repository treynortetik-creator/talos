// The node adapter refuses a request body over BODY_SIZE_LIMIT (512 KB unless set), and the import upload is up to 200 MB through POST /import/upload (the edge allows
// that on exactly that path and 1 MB everywhere else). So the web app must be run with a limit that lets it through, in the image and in the test run.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('the web app lets a 200 MB import upload through', () => {
  it('the image sets BODY_SIZE_LIMIT to 210M (200 MB and the form around the files)', () => {
    expect(readFileSync('../railway/web.Dockerfile', 'utf8')).toMatch(/^ENV BODY_SIZE_LIMIT=210M$/m);
  });
  it('server.js lets an upload take as long as the core does (30 minutes, so 35), and keeps a header timeout', () => {
    const t = readFileSync('server.js', 'utf8');
    expect(t).toMatch(/server\.requestTimeout = 35 \* 60_000;/);
    expect(t).toMatch(/server\.headersTimeout = /);
  });
});
