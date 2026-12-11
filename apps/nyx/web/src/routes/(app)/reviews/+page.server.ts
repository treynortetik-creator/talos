import { loadReviews, reviewsActions } from '#lib/server/reviews-load.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = (event) => loadReviews(event);
export const actions: Actions = reviewsActions;
