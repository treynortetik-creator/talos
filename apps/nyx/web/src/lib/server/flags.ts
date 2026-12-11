import { NYX_GRAPH, NYX_HISTORY, NYX_REVIEWS } from '$app/env/private';
import { parseGraphFlag, parseHistoryFlag, parseReviewsFlag } from './config.ts';

/** Whether the Reviews screens are on (NYX_REVIEWS, read when the app starts). */
export const REVIEWS_ON = parseReviewsFlag(NYX_REVIEWS);
/** Whether the History screens are on (NYX_HISTORY, read when the app starts). Off unless it is exactly "on". */
export const HISTORY_ON = parseHistoryFlag(NYX_HISTORY);
/** Whether the Explore screens are on (NYX_GRAPH, read when the app starts). On unless it is "off". */
export const GRAPH_ON = parseGraphFlag(NYX_GRAPH);
