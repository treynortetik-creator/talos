// Planning 5,000 notes (reading, secret checks, links) takes seconds of plain computing. It runs here, in a worker thread, so the server keeps
// answering everyone else meanwhile. The answer is the plan itself (Maps, bigints and all travel by structured clone); an error is a code.
import { parentPort, workerData } from 'node:worker_threads';
import { buildPlan, type ExistingNote, type PlanOptions } from './plan.ts';

const { root, existing, opts } = workerData as { root: string; existing: ExistingNote[]; opts: PlanOptions };
try {
  parentPort!.postMessage({ ok: true, result: buildPlan(root, existing, opts) });
} catch (e) {
  parentPort!.postMessage({ ok: false, code: (e as { code?: string }).code ?? 'plan_failed' });
}
