import { createHmac } from 'node:crypto';

/**
 * The key a draft kept on a device is filed under: an HMAC of the person's id with a secret only the server has, cut to 24 hex characters.
 * The browser can tell two people apart by it and nothing more: the id cannot be worked out of it, or the key made for someone else.
 */
export const deviceKey = (secret: string, personId: string): string => createHmac('sha256', secret).update(`nyx-draft\0${personId}`).digest('hex').slice(0, 24);
