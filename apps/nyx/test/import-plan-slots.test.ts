import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildPlanOffThread, planSlots } from '../src/import/plan.ts';
import { cleanScratch, scratch } from './import-helpers.ts';

afterAll(cleanScratch);
describe('planning in worker threads', () => {
  it('never more than two at once however many ask, every one is answered, and the slots are all free afterwards', async () => {
    const root = scratch();
    for (let i = 0; i < 400; i++) { mkdirSync(join(root, `d${i % 10}`), { recursive: true }); writeFileSync(join(root, `d${i % 10}`, `n${i}.md`), `# Note ${i}\nbody ${i} [[Note ${i + 1}]]\n`.repeat(20)); }
    let max = 0; let sawWaiting = false;
    const t = setInterval(() => { const s = planSlots(); max = Math.max(max, s.running); if (s.waiting > 0) sawWaiting = true; }, 2);
    const plans = await Promise.all(Array.from({ length: 9 }, () => buildPlanOffThread(root, [], {})));
    clearInterval(t);
    expect(plans.every((p) => p.items.length === 400)).toBe(true);
    expect(max).toBeLessThanOrEqual(2); expect(max).toBe(2); expect(sawWaiting).toBe(true);
    expect(planSlots()).toEqual({ running: 0, waiting: 0 });
  }, 60_000);
});
