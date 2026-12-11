// Blanks refused notes off the main thread (see blankOffThread in plan.ts). Reads each original, writes the blanked copy (mode 0600) when there is one,
// and removes the original in every case. Answers with line numbers and kinds only. Each note is on its own: one that fails (or whose path holds a secret)
// is reported as not blanked, with no copy left, and the others go on. After each note the worker posts what it did, so a worker that dies can be told apart
// from the notes it had finished.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { PATH_KIND, STILL_SECRET, UNREADABLE_KIND, blankSecrets } from './blank.ts';
import type { BlankReport } from './plan.ts';
import { detectSecrets } from './secrets.ts';

const { root, blankedRoot, keys, budgetMs, deadlineAt, maxChecks } = workerData as { root: string; blankedRoot: string; keys: string[]; budgetMs?: number; deadlineAt?: number; maxChecks?: number };
const decoder = new TextDecoder('utf-8', { fatal: true });
const out: BlankReport[] = [];
for (const key of keys) {
  const from = join(root, key);
  const to = join(blankedRoot, key);
  let report: BlankReport = { key, found: [], blanked: false };
  try {
    if (detectSecrets(key).length) report = { key, found: [{ line: null, kind: PATH_KIND }], blanked: false }; // the title and source id would carry it: never released
    else {
      let text: string | null = null;
      try { text = decoder.decode(readFileSync(from)); } catch { /* unreadable: nothing to blank */ }
      if (text === null) report = { key, found: [{ line: null, kind: UNREADABLE_KIND }], blanked: false };
      else {
        const r = blankSecrets(text, { budgetMs, deadlineAt, maxChecks });
        report = { key, found: r.found, blanked: r.text !== null };
        if (r.text !== null) {
          mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
          writeFileSync(to, r.text, { mode: 0o600 });
        }
      }
    }
  } catch {
    report = { key, found: [{ line: null, kind: STILL_SECRET }], blanked: false };
    try { rmSync(to, { force: true }); } catch { /* no copy */ }
  }
  rmSync(from, { force: true });
  out.push(report);
  parentPort!.postMessage({ partial: report });
}
parentPort!.postMessage({ ok: true, result: out });
