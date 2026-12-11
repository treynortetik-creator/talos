// Values only the mock and the tests share. Invented; not real.
/** A session cookie value the mock core accepts, so a test can start signed in without going through the form. */
export const GOOD_SESSION = 'sess-ana-e2e-0f3a9c51d7b84e62';
export const RIGHT_PASSWORD = 'right-password-123';
export const GOOD_SECRET = 'secret-0123456789abcdef-good';
/** The check-link answers 429 for this one, and 500 for the other (the link's own state is not said). */
export const BUSY_SECRET = 'secret-0123456789abcdef-busy';
export const BROKEN_SECRET = 'secret-0123456789abcdef-broken';
