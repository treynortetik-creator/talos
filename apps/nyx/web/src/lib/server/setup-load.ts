import { error, redirect } from '@sveltejs/kit';
import { CoreError } from './core.ts';
import { checked, coreFor, failWith, requireSession, type Where } from './load.ts';
import { PATHS } from './paths.ts';
import { parseSetupStatus } from './validate.ts';
import type { SetupStatus } from './types.ts';

/**
 * The set-up answer, from the one door to the core: the set-up screens read it when they open, and the poll address (/setup/status) reads it
 * again every few seconds for the browser, which never talks to the core itself. A 403 means access is off: signed out, as for the shell.
 * A 404 means this core has no set-up answer yet: a page is sent to the one plain screen that says so, and the poll address answers 404 itself (a poll does not follow a redirect).
 */
export const NOT_READY = '/setup/not-ready';

export async function loadSetupStatus(e: Where & { locals: App.Locals }, opts: { pollAddress?: boolean } = {}): Promise<SetupStatus> {
  const core = coreFor(requireSession(e));
  try {
    const raw = await core.get(PATHS.setupStatus);
    return checked(() => parseSetupStatus(raw));
  } catch (err) {
    if (err instanceof CoreError && err.kind === 'not_found') {
      if (opts.pollAddress) error(404, { message: 'not ready' });
      redirect(303, NOT_READY);
    }
    failWith(err, { ...e, shell: true });
  }
}
