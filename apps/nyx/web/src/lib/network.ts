// What each browser's fetch throws when the network is gone, or goes in the middle of an answer (Chromium, Safari, Firefox), and nothing that only resembles it.
const MESSAGES = /^(Failed to fetch|network error|Load failed( \(.*\))?|NetworkError when attempting to fetch resource\.|The network connection was lost\.|The Internet connection appears to be offline\.)$/;

export const isNetworkFailure = (e: unknown): boolean => e instanceof TypeError && MESSAGES.test(e.message);
