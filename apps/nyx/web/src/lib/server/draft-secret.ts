import { randomBytes } from 'node:crypto';
import { NYX_DRAFT_SECRET } from '$app/env/private';

/** NYX_DRAFT_SECRET when it is set; else one made when the server starts (drafts, and the tokens of forms, then do not outlive a restart: set it in a deployment). */
export const DRAFT_SECRET = NYX_DRAFT_SECRET || randomBytes(32).toString('hex');
