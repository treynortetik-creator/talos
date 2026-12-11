import { loadReview, reviewActions } from '#lib/server/review-load.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = (event) => loadReview(event);
export const actions: Actions = reviewActions;
