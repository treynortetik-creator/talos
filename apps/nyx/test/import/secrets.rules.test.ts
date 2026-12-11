import { describe, expect, it } from 'vitest';
import { accountLike, detectSecrets, detectSecretsDetailed, highEntropyShape } from '../../src/import/secrets.ts';

// Plain, common shapes. Nothing here is a real secret and nothing looks like one to a scanner: samples are assembled at run
// time from pieces and a seeded generator.
let seed = 4242;
// mulberry32: a plain LCG has short low-bit cycles that make 64-symbol alphabets repeat, which would fake misses
const next = (): number => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const rnd = (n: number, alphabet: string): string => {
  let out = '';
  for (let i = 0; i < n; i++) out += alphabet[Math.floor(next() * alphabet.length)];
  return out;
};
const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const HEX = '0123456789abcdef';
const j = (...p: string[]) => p.join('');
const refused = (t: string) => detectSecrets(t).length > 0;

const MUST_REFUSE: [string, string][] = [
  // ---- B1: tables with a keyword header, keyword headings, next-line values
  ['table, header cell is a keyword', '| Service | Password |\n|---|---|\n| Webmail | hunter22 |\n'],
  ['table without outer pipes', 'Wifi password | Room\n---|---\nhunter22 | lobby\n'],
  ['table, recovery codes column', '| Recovery codes |\n| --- |\n| a1b2-c3d4 |\n'],
  ['heading and a list of codes', '## Recovery codes\n\n- 1a2b-3c4d\n- 5e6f-7a8b\n'],
  ['seed phrase on the next line', 'Seed phrase:\napple river stone cloud mango tiger piano violet sunset ocean forest window\n'],
  ['2FA backup codes, numbered', '2FA backup codes\n\n1. 48213377\n2. 99120411\n'],
  ['yaml folded value', 'password: >-\n  hunter22\n'],
  ['yaml literal value', 'password: |\n  hunter22\n'],
  ['value two lines down', 'Password:\n\nhunter22\n'],
  ['json value on the next line', '{"password":\n "hunter22"}\n'],
  ['keyword line ending in a colon, list below', '- Password:\n  - hunter22\n'],
  ['ends in the keyword with no colon', 'Wifi password\nhunter22\n'],
  // ---- B2: separators
  ['is', 'The password is hunter22'],
  ['dash', 'password - hunter22'],
  ['en dash', 'password \u2013 hunter22'],
  ['tab', 'password\thunter22'],
  ['two spaces', 'password  hunter22'],
  ['bold keyword then value', '**Password** hunter22'],
  ['qualifier in brackets', 'Password (Webmail): hunter22'],
  ['qualifier with for', 'Password for Webmail: hunter22'],
  ['digit suffix', 'password1: hunter22'],
  ['xml element', '<password>hunter22</password>'],
  ['--password flag', 'tool --password hunter22 --verbose'],
  ['--password= flag', 'tool --password=hunter22'],
  // ---- B2: keywords
  ['pass', 'pass: hunter22'],
  ['pw', 'pw: hunter22'],
  ['DB_PASS', 'DB_PASS=hunter22'],
  ['passcode', 'passcode: 482113'],
  ['passkey', 'passkey: hunter22'],
  ['creds', 'creds: ana/hunter22'],
  ['credentials', 'credentials: hunter22'],
  ['login u / p', 'login: ana / hunter22'],
  ['license key', 'license key: ABCD-1234-EFGH'],
  ['wifi key', 'wifi key: hunter22'],
  ['encryption key', 'encryption key: hunter22x'],
  ['signing key', 'signing key: hunter22x'],
  ['consumer key', 'consumer key: hunter22x'],
  ['account key', 'account key: hunter22x'],
  ['STRIPE_KEY', 'STRIPE_KEY=hunter22x'],
  ['auth_key', 'auth_key: hunter22x'],
  ['AWS secret access key', j('AWS_SECRET', '_ACCESS_KEY=', rnd(40, ALNUM))],
  ['mnemonic', 'mnemonic: apple river stone cloud'],
  ['seed phrase inline', 'seed phrase: apple river stone cloud mango'],
  ['TOTP', 'TOTP: JBSWY3DPEHPK3PXP'],
  ['backup codes', 'backup codes: 1234 5678'],
  ['door code', 'door code: 4821'],
  ['alarm code', 'alarm code: 4821'],
  ['Authorization Basic', 'Authorization: Basic dXNlcjpwYXNzd29yZA=='],
  ['Authorization Bearer', j('Authorization: Bearer ', rnd(24, ALNUM))],
  ['curl -u', 'curl -u ana:hunter22 https://example.test/api'],
  // ---- B2: values
  ['value starting with a dollar', 'password: $ummer2024!'],
  ['value with commas, semicolons, quotes', 'password: ab,cd;ef"gh1'],
  ['unclosed bracket is a value', 'password: <hunter22'],
  ['unclosed square bracket is a value', 'password: [hunter22'],
  ['PIN with a space', 'PIN: 48 21'],
  ['PIN is', 'PIN is 4821'],
  ['PIN then a full stop', 'The PIN: 4821.'],
  ['struck-through keyword (caught anyway)', '~~Password~~: hunter22'],
  ['dataview field (caught anyway)', '[password:: hunter22]'],
  // ---- B2: tokens
  ['whsec', j('wh', 'sec_', rnd(32, ALNUM))],
  ['shopify token', j('sh', 'pat_', rnd(32, HEX))],
  ['digitalocean token', j('do', 'p_v1_', rnd(64, HEX))],
  ['twilio key', j('S', 'K', rnd(32, HEX))],
  ['mailgun key', j('ke', 'y-', rnd(32, HEX))],
  ['discord webhook', j('https://discord', '.com/api/webhooks/', '123456789012345678/', rnd(40, ALNUM))],
  ['slack webhook', j('https://hooks', '.slack.com/services/', 'T01234ABCDE/', 'B01234ABCDE/', rnd(24, ALNUM))],
  ['sk- split over two lines', j('sk', '-', rnd(14, ALNUM), '\n', rnd(14, ALNUM))],
  ['sk- ending a line, rest on the next', j('key: sk', '-\n', rnd(30, ALNUM))],
  ['connection string, / in the password', j('postgres', '://studio:', rnd(5, ALNUM), '/', rnd(5, ALNUM), '@db.example.test/clay')],
  ['smtp with an @ in the user', j('smtp', '://a@example.com:', rnd(8, ALNUM), '@mail.example.test')],
  // ---- B3: line splitting and long lines
  ['lone CR line break', 'harmless\rpassword: hunter22'],
  ['line separator', 'harmless\u2028password: hunter22'],
  ['paragraph separator', 'harmless\u2029password: hunter22'],
  ['secret far inside a very long line', `${'lorem ipsum '.repeat(30000)}password: hunter22 ${'dolor sit '.repeat(20000)}`],
  ['secret at the very end of a very long line', `${'x '.repeat(400000)}password: hunter22`],
  ['secret on a window boundary', `${'a '.repeat(1499)}password: hunter22`],
  // ---- F2: CVV, headings with values below, table cells, look-ahead, camelCase, JSON arrays, passphrase in a sentence
  ['cvv colon', 'cvv: 123'],
  ['cvv is', 'The CVV is 123'],
  ['cvc four digits', 'CVC: 4821'],
  ['heading list, colon', '## Passwords\n- Webmail: hunter22\n'],
  ['heading list, dash', '## Passwords\n- Bank - hunter22\n'],
  ['heading list, slash', '## Passwords\n- Wifi / hunter22\n'],
  ['heading list, plain word', '## Passwords\n- Webmail: clayandfire\n'],
  ['table, passphrase with spaces', '| Service | Password |\n|---|---|\n| Webmail | correct horse battery staple |\n'],
  ['table, Password / PIN header', '| Service | Password / PIN |\n|---|---|\n| Webmail | clayandfire |\n'],
  ['table, Password (new) header', '| Service | Password (new) |\n|---|---|\n| Webmail | clayandfire |\n'],
  ['table, escaped pipe in the cell', '| Service | Password |\n|---|---|\n| Webmail | pa\\|ss |\n'],
  ['heading then a plain word', '## Password\nclayandfire\n'],
  ['heading, fence, plain word', '## Password\n\n```\nclayandfire\n```\n'],
  ['heading, a line of prose, then the value', '## Password\nUse this for Webmail:\nclayandfire\n'],
  ['heading with "for Webmail"', '## Password for Webmail\nhunter22\n'],
  ['seed phrase heading, numbered words', '# Seed phrase\n1. apple\n2. river\n3. stone\n4. cloud\n'],
  ['camelCase clientSecret', 'clientSecret: abc123def456'],
  ['camelCase apiKey', 'apiKey = abc123def456'],
  ['json camelCase', '{"clientSecret": "abc123def456"}'],
  ['json array of passwords', '{"passwords": ["hunter22"]}'],
  ['passphrase then a sentence', 'Password: clayandfire for the studio guest wifi'],
  // ---- B2, B3, hook hosts
  ['pass heading, a word with a digit', '## Pass\n\nhunter22\n'],
  ['boarding pass heading, a word with a digit', '## Boarding pass\n\n14B\n'],
  ['pass column, a word with a digit', '| Service | Pass |\n|---|---|\n| Webmail | hunter22 |\n'],
  ['line ending in pass', 'the gate pass\nhunter22\n'],
  ['telegram bot token', j('1234567890:', 'AA', rnd(33, ALNUM + '-_'))],
  ['telegram bot token with bot prefix', j('bot123456789:', 'AA', rnd(33, ALNUM + '-_'))],
  ['telegram token inside a URL', j('https://api.telegram.org/bot123456789:', 'AA', rnd(33, ALNUM), '/getMe')],
  ['zapier hook', j('https://hooks', '.zapier.com/hooks/catch/', '1234567/', 'abc123xyz')],
  ['make hook', j('https://hook', '.eu1.make.com/', rnd(28, 'abcdefghijklmnopqrstuvwxyz0123456789'))],
  ['teams hook', j('https://studio-team', '.webhook.office.com/webhookb2/', '0a1b2c3d-1111-2222-3333-444455556666@0a1b2c3d-1111-2222-3333-444455556666', '/IncomingWebhook/', rnd(32, HEX), '/0a1b2c3d-1111-2222-3333-444455556666')],
  ['relative link target is judged as normal text', `[note](../attachments/${rnd(48, ALNUM)}.pdf)`],
  // ---- R2, R3, nits
  ['pw digits', 'pw: 123456'],
  ['pw word', 'pw: monkey'],
  ['pwd word', 'pwd: dragon'],
  ['pass digits ending the line', 'pass: 123456'],
  ['pass word ending the line', 'pass: monkey'],
  ['dollar lowercase value', 'password: $ummer2024'],
  ['passphrase of short words', 'passphrase: correct horse battery staple'],
  ['recovery phrase of short words', 'recovery phrase: apple river stone cloud'],
  ['twelve words with stop words', 'seed phrase: abandon the ability in about above absent absorb abstract absurd accident account'],
  ['sub-heading under a keyword heading', '## Passwords\n\n### Webmail\n\nhunter22\n'],
  // ---- card numbers that come with a keyword are credentials
  ['card number with a CVV', 'Card 4111 1111 1111 1111 cvv 123'],
  ['card number with a PIN keyword', 'card 4111111111111111, PIN: 4821'],
];

const MUST_ALLOW: [string, string][] = [
  ['Max tokens', 'Max tokens: 8192'],
  ['token count', 'Token count: 4096'],
  ['tokens used', 'tokens used: 1500'],
  ['const token = getToken()', 'const token = getToken()'],
  ['password: string', 'password: string'],
  ['password: string;', '  password: string;'],
  ['stored in 1Password', 'Password: stored in 1Password'],
  ['prose after a colon', 'Password: please ask the office manager for it'],
  ['password required', 'Your password is required.'],
  ['password policy', 'Password policy: change monthly.'],
  ['password manager', 'Use a password manager like a notebook - never reuse one.'],
  ['check', 'if (!password) { return }'],
  ['getpass', 'password = input("Password: ")'],
  ['getenv', 'API_KEY = process.env.API_KEY'],
  ['environ', 'password = os.environ["STUDIO_PASSWORD"]'],
  ['html input', '<input type="password" name="pw">'],
  ['placeholder in angle brackets', 'password: <your password>'],
  ['placeholder in braces', 'password: ${STUDIO_PASSWORD}'],
  ['placeholder in double braces', 'password: {{ password }}'],
  ['env reference', 'password: $STUDIO_PASSWORD'],
  ['stars', 'password: ********'],
  ['seed number', 'random seed: 42'],
  ['seed prose', 'The seed: a small cutting from the old plant'],
  ['key without a keyword', 'Primary key: id'],
  ['token_type', 'token_type: bearer'],
  ['api key required', 'API key: required'],
  ['pin sentence', 'Pin the sheet to the board - then trim.'],
  ['PIN pad', 'The PIN pad is by the door.'],
  ['heading, then prose', '## Recovery codes\n\nThese are used when you lose your phone, so keep them somewhere safe.\n'],
  ['heading, then a table of prose', '## Passwords\n\nWe do not store them in the wiki.\n'],
  ['table with a keyword header and prose cells', '| Token | Meaning |\n|---|---|\n| red | clay |\n| bronze | a prize |\n'],
  ['doc url', 'https://en.wikipedia.org/wiki/Glaze_(ceramic_glaze)_composition_and_chemistry_overview_page'],
  ['long word-like url', 'https://example.test/very-long-path/with-many-word-like-segments-that-keeps-going-on-and-on'],
  ['long word-like path', '/Library/Application-Support/Little-Brook-Clay-Studio/Glaze-Recipes-2024-Final-Version/Notes'],
  ['slug', 'task-force-for-the-glaze-research-notes-2024-final-draft'],
  ['code with a call', 'secret = vault.read("studio/glaze")'],
  ['login prose', 'login: required for members only'],
  ['dates', 'Fired 2031-03-01 2031-03-02 at cone 6.'],
  ['pass heading, digits only', '## Pass\n\n120\n'],
  ['pass heading, yes', '## Pass\n\nyes\n'],
  ['pass heading, two words', '## Boarding pass\n\nEpic 2024\n'],
  ['pass column, prose cell', '| Passenger | Pass |\n|---|---|\n| Ana | gold card |\n'],
  ['keyword inside a word as a heading', '## Chopin\n\n4821\n'],
  ['same-level heading ends the section', '## Passwords\n\n## Other\n\nhunter22\n'],
  ['seed phrase sentence', 'seed phrase: kept in the safe'],
  // ---- wrong refusals the reviewer listed
  ['password: minimum twelve characters', 'Password: minimum twelve characters'],
  ['type annotation with a colon', 'def login(password: str):'],
  ['We pass: 2024 budget', 'We pass: 2024 budget'],
  ['creds: borrowed from Tom', 'creds: borrowed from Tom'],
  ['backup codes: printed and stored', 'backup codes: printed and stored'],
  ['sha256 digest', j('sha256: ', rnd(64, HEX))],
  ['sha-256 checksum line', j('SHA-256 checksum ', rnd(64, HEX), ' (file.zip)')],
  ['ssh public key', j('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI', rnd(43, ALNUM), ' ana@studio')],
  ['ssh rsa public key', j('ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAB', rnd(300, ALNUM), ' ana@studio')],
  ['inline image', j('![clay](data:image/png;base64,iVBORw0KGgo', rnd(400, ALNUM), ')')],
  ['masked JSON array', '{"passwords": ["x"]}'],
  ['secret: patience', 'Secret: patience'],
  ['heading, then a sentence, then a heading', '## Passwords\n\nWe keep them in the vault.\n\n## Next steps\n\nIntroduction\n'],
  ['ordinary prose', 'We ask for a password and a PIN at the door, and the studio lead keeps the key.'],
];

// Deliberately let through (documented in the README): they cannot be told from ordinary text.
const LET_THROUGH: [string, string][] = [
  ['bare 32-hex', rnd(32, HEX)],
  ['bare 40-hex', rnd(40, HEX)],
  ['uuid', '123e4567-e89b-12d3-a456-426614174000'],
  ['unlabelled word', 'hunter22'],
  ['base64 of a short phrase', 'cGFzc3dvcmQ6aHVudGVyMg=='],
  ['other languages', 'Passwort: hunter22'],
  ['netrc', 'machine example.test login ana password hunter22'],
  ['mysql -p', 'mysql -u root -phunter22'],
  ['alarm code, letters only', 'alarm code: ABCD'],
  ['dollar and capitals is read as an env name', 'password: $UMMER2024'],
  ['token that is only letters', 'token: abcdefghij'],
  ['emoji as the separator', 'password \u{1F511} hunter22'],
  ['possessive', "pw's hunter22"],
  ['keyword split by a space', 'Pass word: hunter22'],
  ['letter spaced', 'p a s s w o r d: hunter22'],
];

describe('secrets rules: refuse (plain, common shapes)', () => {
  it('has the whole list', () => expect(MUST_REFUSE.length).toBeGreaterThanOrEqual(75));
  for (const [label, text] of MUST_REFUSE) it(`refuses: ${label}`, () => expect(refused(text)).toBe(true));
});

describe('secrets rules: allow (clearly prose or code)', () => {
  for (const [label, text] of MUST_ALLOW) it(`allows: ${label}`, () => expect(detectSecrets(text)).toEqual([]));
});

describe('secrets rules: documented let-throughs', () => {
  for (const [label, text] of LET_THROUGH) it(`lets through: ${label}`, () => expect(refused(text)).toBe(false));
});

describe('account and ID numbers are counted, not refused', () => {
  const card = '4111 1111 1111 1111';
  it('card numbers alone', () => { expect(refused(`Card ${card}`)).toBe(false); expect(accountLike(`Card ${card}`)).toBe(true); expect(accountLike('card 378282246310005')).toBe(true); });
  it('IBAN (checksum must pass) and US SSN', () => {
    expect(accountLike('IBAN GB82 WEST 1234 5698 7654 32')).toBe(true);
    expect(accountLike('IBAN GB82 WEST 1234 5698 7654 33')).toBe(false);
    expect(accountLike('SSN 123-45-6789')).toBe(true);
    expect(accountLike('ref 000-12-3456 and 666-12-3456 and 912-12-3456')).toBe(false);
    expect(refused('IBAN GB82 WEST 1234 5698 7654 32 and SSN 123-45-6789')).toBe(false);
  });
  it('account number lines', () => { expect(accountLike('Account number: 12345678')).toBe(true); expect(refused('Account number: 12345678')).toBe(false); });
  it('a card needs an issuer prefix and Luhn: other 16-digit numbers are nothing', () => {
    expect(accountLike('4111111111111112')).toBe(false); // fails Luhn
    expect(accountLike('1000000000000009')).toBe(false); // no issuer
    expect(accountLike('order 1234567890123456')).toBe(false);
    expect(accountLike('epoch 1700000000000')).toBe(false);
  });
  it('plain notes are not account-like', () => expect(accountLike('Fired at cone 6 on 2031-03-01.')).toBe(false));
});

describe('a value that straddles a window edge is still found (the windows overlap)', () => {
  for (const edge of [4000, 7000, 10000]) {
    for (const off of [-30, -12, -9, -1, 0]) {
      it(`password: hunter22 starting ${-off} characters before the edge at ${edge}`, () => {
        const start = edge + off;
        expect(refused(`${'a '.repeat(start / 2)}password: hunter22${' b'.repeat(2000)}`)).toBe(true);
      });
    }
  }
});

describe('long and crafted input scales linearly (2 MB takes under 3x as long as 1 MB, best of 3)', () => {
  const crafted: [string, (n: number) => string][] = [
    ['spaces', (n) => ` password${' '.repeat(n)}x`],
    ['keyword repeated', (n) => 'password: '.repeat(n / 10)],
    ['colons', (n) => ':'.repeat(n)],
    ['pipes and dashes', (n) => '| a |\n|---|\n'.repeat(n / 12)],
    ['brackets', (n) => '[['.repeat(n / 2)],
    ['backticks', (n) => '`'.repeat(n)],
    ['pass repeated', (n) => 'pass'.repeat(n / 4)],
    ['one long base64 run', (n) => rnd(n, ALNUM)],
    ['one long slash run', (n) => 'abc/'.repeat(n / 4)],
    ['at signs', (n) => 'a://:'.repeat(n / 5)],
    ['upper snake', (n) => 'A_'.repeat(n / 2)],
    ['many short lines', (n) => 'x\n'.repeat(n / 2)],
    ['keyword at line end repeated', (n) => 'Seed phrase\n'.repeat(n / 12)],
    ['one wide table with many keyword columns', (n) => `| ${Array.from({ length: 190 }, () => 'Password').join(' | ')} |\n|${'---|'.repeat(190)}\n${`| ${Array.from({ length: 190 }, () => 'cell').join(' | ')} |\n`.repeat(Math.floor(n / 1400))}`],
    ['many tables with keyword headers', (n) => '| Password |\n|---|\n| x |\n'.repeat(n / 26)],
    ['table rows without end', (n) => `| Password |\n|---|\n${'| a | b | c |\n'.repeat(n / 14)}`],
    ['webhook-looking text', (n) => 'webhook.office.com/'.repeat(n / 19)],
  ];
  const best = (t: string): number => { let b = Infinity; for (let i = 0; i < 3; i++) { const t0 = performance.now(); detectSecrets(t); b = Math.min(b, performance.now() - t0); } return b; };
  for (const [label, gen] of crafted) {
    it(`${label}`, () => {
      const one = best(gen(1_000_000));
      const two = best(gen(2_000_000));
      console.info(`SCALING ${label}: 1 MB ${one.toFixed(0)} ms, 2 MB ${two.toFixed(0)} ms`);
      expect(two).toBeLessThan(3 * one + 25); // a quadratic rule would take about 4x; the 25 ms keeps timer noise out of the cheap cases
      expect(one).toBeLessThan(3000); // and nothing is allowed to be slow outright
    });
  }
});

describe('high entropy: text inside URLs and joined words', () => {
  const host = 'https://cdn.example-assets.test';
  const allowedUrls: [string, string][] = [
    ['image path', `${host}/img/${rnd(48, ALNUM)}.png`],
    ['markdown link', `[photo](${host}/img/${rnd(48, ALNUM)}.png)`],
    ['angle brackets', `<${host}/d/${rnd(44, ALNUM)}>`],
    ['drive-style path', `${host}/file/d/${rnd(44, ALNUM)}/view?usp=sharing`],
    ['plain id parameter', `${host}/p?id=${rnd(44, ALNUM)}`],
  ];
  const refusedUrls: [string, string][] = [
    ['token parameter', `${host}/v1/data?token=${rnd(40, ALNUM)}`],
    ['access_token', `${host}/v1/data?x=1&access_token=${rnd(40, ALNUM)}`],
    ['sig parameter', `${host}/v1/data?sig=${rnd(44, ALNUM)}`],
    ['signature parameter', `${host}/f?X-Amz-Signature=${rnd(40, ALNUM)}`],
    ['key in the fragment', `${host}/page#key=${rnd(40, ALNUM)}`],
    ['code parameter', `${host}/cb?code=${rnd(30, ALNUM)}`],
    ['api_key', `${host}/v1?api_key=${rnd(40, ALNUM)}`],
    ['secret path segment', `${host}/secret/${rnd(40, ALNUM)}`],
    ['token path segment in a markdown link', `[x](${host}/token/${rnd(40, ALNUM)})`],
  ];
  for (const [label, t] of allowedUrls) it(`URL allowed: ${label}`, () => { expect(detectSecrets(t)).toEqual([]); expect(highEntropyShape(t)).toBeNull(); });
  for (const [label, t] of refusedUrls) it(`URL refused: ${label}`, () => { expect(detectSecrets(t)).toContain('high_entropy'); expect(detectSecretsDetailed(t).entropy).toBe('url'); });
  it('a refused run that is not in a URL is counted as the other shape', () => expect(detectSecretsDetailed(rnd(48, ALNUM)).entropy).toBe('other'));
  it('webhook URLs stay refused whatever the path', () => expect(detectSecrets(j('https://hooks', '.slack.com/services/', 'T01234ABCDE/', 'B01234ABCDE/', rnd(24, ALNUM)))).toContain('token_prefix'));

  const joined = [
    'Glaze_Mixing_Notes_Studio_2024_Final_Version_Draft_Two',
    'kiln-firing-schedule-2024-spring-v2-final-revision-notes',
    'GlazeMixingRatioNotes2024FinalVersionDraftTwoReview',
    'docs/2024/glaze/Glaze-Mixing-Notes/Cone6-Oxidation-Recipes-v3/final',
    'Studio.Notes.2024.Final.Version.Kiln.Schedule.Spring.docx',
    'Little_Brook_Clay_Studio_Open_Studio_Autumn_2024_Poster_v3',
    'celadon-trials-cone6-oxidation-batch-12-results-and-photos-2024-03-01',
    'attachments/Pinch-Pots-Class-Photos-2024-03/IMG_2041_final_edit.jpeg',
  ];
  for (const t of joined) it(`joined words allowed: ${t.slice(0, 30)}...`, () => expect(highEntropyShape(`see ${t} here`)).toBeNull());
  it('a joined-words token next to a secret-like field name is refused', () => expect(detectSecrets(`signature: ${joined[1]}`)).toContain('high_entropy'));
  it('a token with no separators, mixed case and digits is refused', () => expect(highEntropyShape(`x ${rnd(44, ALNUM)} y`)).toBe('other'));
  it('base64 with slashes and padding is refused', () => expect(highEntropyShape(j(rnd(20, ALNUM), '/', rnd(12, ALNUM), '+', rnd(14, ALNUM), '=='))).toBe('other'));
});

describe('high entropy: miss and false-refusal rates over generated tokens', () => {
  const N = 10_000;
  const ri = (n: number) => Math.floor(next() * n);
  const BASE64 = ALNUM + '+/';
  const BASE64URL = ALNUM + '-_';
  const rate = (label: string, gen: () => string, expectMax: number) => {
    let miss = 0;
    for (let i = 0; i < N; i++) if (highEntropyShape(`value ${gen()} end`) === null) miss++;
    console.info(`MISS-RATE ${label}: ${(100 * miss / N).toFixed(2)}% (${miss}/${N})`);
    expect(miss / N).toBeLessThan(expectMax);
  };
  it('base62 of 40-64 characters', () => rate('base62 40-64', () => rnd(40 + ri(25), ALNUM), 0.01));
  it('base64 of 40-64 characters', () => rate('base64 40-64', () => rnd(40 + ri(25), BASE64), 0.01));
  it('base64url of 40-64 characters', () => rate('base64url 40-64', () => rnd(40 + ri(25), BASE64URL), 0.01));
  it('base64url of 32-64 characters', () => rate('base64url 32-64', () => rnd(32 + ri(33), BASE64URL), 0.02));
  it('base62 of 32-64 characters', () => rate('base62 32-64', () => rnd(32 + ri(33), ALNUM), 0.02));
  it('hex of 48-64 characters', () => rate('hex 48-64', () => rnd(48 + ri(17), HEX), 0.01));
  it('base36 (lowercase and digits) of 40-64 characters: a documented let-through zone, words overlap with it', () => rate('base36 40-64', () => rnd(40 + ri(25), 'abcdefghijklmnopqrstuvwxyz0123456789'), 0.15));

  const WORDS = ['kiln', 'glaze', 'clay', 'studio', 'firing', 'schedule', 'notes', 'final', 'draft', 'version', 'cone', 'oxidation', 'recipes', 'class',
    'photos', 'market', 'stall', 'plan', 'order', 'supply', 'wheel', 'maintenance', 'safety', 'checklist', 'celadon', 'tenmoku', 'pinch', 'coil', 'throwing',
    'basics', 'autumn', 'spring', 'poster', 'little', 'brook', 'open', 'house', 'review', 'meeting', 'minutes', 'budget', 'price', 'list', 'tiles', 'mugs'];
  const word = (style: number) => { const w = WORDS[ri(WORDS.length)]; return style === 1 ? w[0].toUpperCase() + w.slice(1) : style === 2 ? w.toUpperCase() : w; };
  const slug = (): string => {
    const style = ri(4); // lower, Capitalised, UPPER, mixed
    const sep = ['-', '_', '/', '.'][ri(4)];
    const parts: string[] = [];
    let len = 0;
    const target = 32 + ri(90);
    while (len < target) {
      const k = ri(6);
      const part = k === 0 ? String(2020 + ri(10)) : k === 1 ? `v${1 + ri(9)}` : k === 2 ? String(ri(1000)) : word(style === 3 ? ri(3) : style);
      parts.push(part);
      len += part.length + 1;
    }
    const camel = ri(5) === 0;
    return camel ? parts.map((p) => p[0].toUpperCase() + p.slice(1)).join('') : parts.join(sep);
  };
  it('slug and path-like tokens of 32-120 characters are not refused (under 1%)', () => {
    let wrong = 0;
    for (let i = 0; i < N; i++) if (highEntropyShape(`see ${slug()} here`) !== null) wrong++;
    console.info(`FALSE-REFUSAL slug/path-like: ${(100 * wrong / N).toFixed(2)}% (${wrong}/${N})`);
    expect(wrong / N).toBeLessThan(0.01);
  });
});
