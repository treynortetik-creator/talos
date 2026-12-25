import { describe, expect, it } from 'vitest';
import { stepFor } from '#lib/setup.ts'
import type { SetupStatus } from '#lib/server/types.ts';
import { parseSetupStatus } from '#lib/server/validate.ts';
import { SETUP } from '../mock/fixtures.ts';

const status = (name: string, over: Partial<SetupStatus> = {}): SetupStatus => ({ ...parseSetupStatus(JSON.parse(JSON.stringify(SETUP[name]))), ...over });

describe('the step /setup goes to', () => {
  it('is Connect until Claude is connected, Questions while answering, Check at six answers, and Mine once it is done', () => {
    expect(stepFor(status('notconnected'))).toBe('/setup/connect');
    for (const n of ['connected', 'nosources', 'asking3', 'asking1', 'paused3']) expect(stepFor(status(n)), n).toBe('/setup/questions');
    for (const n of ['ready', 'missing']) expect(stepFor(status(n)), n).toBe('/setup/check');
    expect(stepFor(status('done'))).toBe('/');
  });
});

