import { describe, expect, it } from 'vitest';
import { detectSecrets, secretFileName, type SecretReason } from '../../src/import/secrets.ts';

// Nothing in this file is a real secret, and nothing here looks like one to a scanner: every sample is assembled at run
// time from pieces and from a seeded generator.
let seed = 12345;
const rnd = (n: number, alphabet: string): string => {
  let out = '';
  for (let i = 0; i < n; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; out += alphabet[(seed >> 8) % alphabet.length]; }
  return out;
};
const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const UPNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const B64 = ALNUM + '+/';
const j = (...p: string[]) => p.join('');
const dash5 = '-'.repeat(5);

const reasons = (t: string): SecretReason[] => detectSecrets(t);

const positives: [string, string, SecretReason][] = [
  ['rsa private key', j(dash5, 'BEGIN RSA PRIVATE', ' KEY', dash5, '\n', rnd(20, B64), '\n'), 'private_key'],
  ['openssh private key', j(dash5, 'BEGIN OPENSSH PRIVATE', ' KEY', dash5), 'private_key'],
  ['plain private key', j(dash5, 'BEGIN PRIVATE', ' KEY', dash5), 'private_key'],
  ['pgp private key block', j(dash5, 'BEGIN PGP PRIVATE KEY', ' BLOCK', dash5), 'private_key'],
  ['ec private key', j(dash5, 'BEGIN EC PRIVATE', ' KEY', dash5), 'private_key'],
  ['sk- token', `use ${j('sk', '-', rnd(32, ALNUM))} for it`, 'token_prefix'],
  ['sk-ant token', j('sk', '-ant-api03-', rnd(40, ALNUM)), 'token_prefix'],
  ['ghp_ token', j('gh', 'p_', rnd(36, ALNUM)), 'token_prefix'],
  ['github_pat_ token', j('github', '_pat_', rnd(40, ALNUM)), 'token_prefix'],
  ['slack bot token', j('xo', 'xb-', '123456789012-', rnd(24, ALNUM)), 'token_prefix'],
  ['slack user token', j('xo', 'xp-', '1234567890-', rnd(20, ALNUM)), 'token_prefix'],
  ['aws access key id', j('AK', 'IA', rnd(16, UPNUM)), 'token_prefix'],
  ['google api key', j('AI', 'za', rnd(35, ALNUM)), 'token_prefix'],
  ['jwt', j('ey', 'J', rnd(20, ALNUM), '.', 'ey', 'J', rnd(20, ALNUM), '.', rnd(20, ALNUM)), 'token_prefix'],
  ['age secret key', j('AGE-SECRET', '-KEY-1', rnd(58, 'QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L')), 'token_prefix'],
  ['stripe live key', j('sk', '_live_', rnd(24, ALNUM)), 'token_prefix'],
  ['postgres url with password', j('postgres', '://studio:', rnd(10, ALNUM), '@db.example.test:5432/clay'), 'connection_string'],
  ['mongodb srv url', j('mongodb+srv', '://u:', rnd(8, ALNUM), '@cluster.example.test/x'), 'connection_string'],
  ['redis url, empty user', j('redis', '://:', rnd(8, ALNUM), '@cache.example.test:6379'), 'connection_string'],
  ['password line', 'password: hunter22', 'credential_line'],
  ['password equals quoted', "Password = 'abc12345'", 'credential_line'],
  ['bold password', '**Password:** hunter22', 'credential_line'],
  ['table password', '| Wifi | Password | hunter22 |\n', 'credential_line'],
  ['table pair', '| Password | hunter22 |', 'credential_line'],
  ['frontmatter password', '---\ntitle: x\npassword: x9y8z7\n---\nbody', 'credential_line'],
  ['passwd', 'passwd=abcd1234', 'credential_line'],
  ['pwd', 'pwd: abcd1', 'credential_line'],
  ['api key with space', 'api key: abc123def', 'credential_line'],
  ['API_KEY', 'API_KEY=abc123def456', 'credential_line'],
  ['token line', 'token: abcdef12', 'credential_line'],
  ['PIN', 'PIN: 4821', 'credential_line'],
  ['seed phrase', 'seed phrase: apple river stone cloud', 'credential_line'],
  ['recovery code', 'recovery code: 1234-5678', 'credential_line'],
  ['secret', 'secret: abcd1234', 'credential_line'],
  ['json password', '{"password": "hunter22"}', 'credential_line'],
  ['mypassword prefix', 'dbpassword=hunter22', 'credential_line'],
  ['high entropy base64', `key ${rnd(44, B64)}`, 'high_entropy'],
  ['high entropy 40', rnd(40, ALNUM), 'high_entropy'],
  ['64 hex', rnd(64, '0123456789abcdef'), 'high_entropy'],
  ['visa number with a CVV keyword', 'card 4111 1111 1111 1111 cvv 123', 'card_number'],
  ['zero width inside keyword', 'pass​word: hunter22', 'credential_line'],
  ['fullwidth keyword', 'ｐａｓｓｗｏｒｄ: hunter22', 'credential_line'],
  ['cyrillic homoglyphs', 'pаsswоrd: hunter22', 'credential_line'],
  ['combining marks', 'pa̶ssword: hunter22', 'credential_line'],
  ['zero width in a token', j('gh', '​', 'p_', rnd(36, ALNUM)), 'token_prefix'],
  ['zero width in key header', j(dash5, 'BEGIN RSA PRIVATE', '⁠ KEY', dash5), 'private_key'],
  ['math bold keyword', '𝐩𝐚𝐬𝐬𝐰𝐨𝐫𝐝: hunter22', 'credential_line'],
];

const negatives: [string, string][] = [
  ['prose about passwords', 'Remember to change your password every month.'],
  ['prose plural', 'Passwords are rotated by the office manager.'],
  ['prose in person', 'Ask Ben for the password in person; never write it down.'],
  ['pin pad prose', 'The kiln room has a PIN pad on the door.'],
  ['token system prose', 'We use a token system for the shared wheel.'],
  ['secret ingredient prose', 'The secret to a good glaze is patience and a steady hand.'],
  ['keys on the hook', 'The studio keys are on the hook by the door.'],
  ['placeholder angle', 'Password: <your password here>'],
  ['mask stars', 'password: ********'],
  ['mask x', 'password: xxxx'],
  ['tbd', 'token: TBD'],
  ['redacted', 'api key: REDACTED'],
  ['env ref', 'API_KEY=${STUDIO_API_KEY}'],
  ['table header', '| Token | Meaning |\n|---|---|\n| red | clay |'],
  ['short pin', 'pin: 12'],
  ['git sha', 'commit 3f786850e387550fdab836ed7e6dc881de23001b fixed the vent'],
  ['md5', 'checksum d41d8cd98f00b204e9800998ecf8427e'],
  ['uuid', 'id 123e4567-e89b-12d3-a456-426614174000'],
  ['long slug url', 'https://example.test/pottery-studio/glaze-mixing-ratio-for-cone-six-oxidation-firing-guide'],
  ['phone and years', 'Call 555 0142 or see the 2031 plan, order 1234567890.'],
  ['card-like but fails luhn', 'order 4111111111111112'],
  ['iso date', 'Fired on 2031-03-01T10:00:00Z at cone 6.'],
  ['temperatures', 'Cone 04 at 1945F, cone 6 at 2232F, hold 20 minutes.'],
  ['task- word not sk-', 'task-force-for-the-glaze-research-notes-2024-final'],
  ['url without password', 'See https://user@example.com/path and https://example.test/a:b'],
  ['url with port', 'http://localhost:3939/mcp'],
  ['empty', ''],
  ['markdown note', '# Kiln vent\n\nCheck the [[Cone chart]] before firing.\n\n- clean the vent\n- log the start time\n'],
  ['code fence prose', '```\nnpm run seed\n```'],
  ['normal accents', 'Café notes: résumé of the naïve glaze tests.'],
];

describe('secrets: refuse these', () => {
  it('has at least 40 cases on both sides together', () => expect(positives.length + negatives.length).toBeGreaterThanOrEqual(40));
  for (const [label, text, reason] of positives) {
    it(`refuses: ${label}`, () => expect(reasons(text)).toContain(reason));
  }
});

describe('secrets: do not refuse these', () => {
  for (const [label, text] of negatives) {
    it(`allows: ${label}`, () => expect(reasons(text)).toEqual([]));
  }
});

describe('secrets: file names', () => {
  const bad = ['passwords.md', 'Passwords.md', '.env', '.env.local', 'id_rsa', 'Wifi password.md', 'credentials.md', 'Secrets.md', 'my-api-key.md', 'Seed phrase.md', 'recovery codes.md', 'server.pem', 'logins.md', 'Kiln room passwords.md', 'api tokens.md', 'seed words.md', 'my pins.md', "Ana's logins.md", 'My secrets 2024.md', 'p​assword.md', 'Paѕsword.md'];
  const good = ['Glaze mixing ratio.md', 'Kiln safety checklist.md', 'Passenger list.md', 'Home.md', 'Keynote talk.md', 'Environment notes.md', 'Tokyo trip.md', 'Secret santa.md', 'The Secret History.md'];
  for (const n of bad) it(`refuses name ${JSON.stringify(n)}`, () => expect(secretFileName(n)).toBe(true));
  for (const n of good) it(`allows name ${JSON.stringify(n)}`, () => expect(secretFileName(n)).toBe(false));
});

describe('secrets: output shape', () => {
  it('returns each reason once, in a fixed order', () => {
    const t = j('gh', 'p_', rnd(36, ALNUM), '\n', 'ghs_', rnd(36, ALNUM), '\npassword: hunter22\npassword: hunter23\n4111 1111 1111 1111');
    expect(reasons(t)).toEqual(['token_prefix', 'credential_line']); // a card number alone is counted elsewhere, not refused
  });
  it('never echoes the text: reasons are fixed words', () => {
    for (const r of reasons('password: ZQXMARKvalue1')) expect(r).not.toContain('ZQXMARK');
  });
  it('handles a big file in reasonable time', () => {
    const t0 = Date.now();
    detectSecrets('lorem ipsum dolor sit amet, '.repeat(35000));
    detectSecrets('a'.repeat(1_000_000));
    detectSecrets(('x: '.repeat(50) + '\n').repeat(5000));
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});
