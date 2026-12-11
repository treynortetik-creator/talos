// The words of the guided import (Settings > Import notes): choosing, uploading, checking, bringing in, done and undo. Used through W.import in words.ts.
// Plain and short, from the person's side. "Notes" and "pages" are said as Nyx says them elsewhere. A secret is never "secret text": it "looks like a password or key".
// Every line here is new and on no board: the owner checks them.
const count = (n: number): string => n.toLocaleString('en-US');
const plural = (n: number, one: string, many: string): string => `${count(n)} ${n === 1 ? one : many}`;

/** The upload and check errors, by the core's code (and two of our own: `nothing` and `network`). */
export type ImportErrorCode =
  | 'nothing' | 'network' | 'stopped' | 'picked_too_large' | 'too_large' | 'refused_size' | 'too_many_files' | 'zip_bomb' | 'bad_zip' | 'unreadable_upload' | 'upload_stalled' | 'upload_too_slow'
  | 'too_many_imports' | 'too_much_staged' | 'busy' | 'check_timeout' | 'not_yours' | 'unsupported' | 'other';

const ERRORS: Record<ImportErrorCode, string> = {
  nothing: 'Choose a zip or a folder first.',
  network: 'The connection dropped. Nothing was saved. Try again.',
  stopped: 'Stopped. Nothing was saved.',
  // measured on the device before anything is sent: the one place a number is known to be true
  picked_too_large: 'That is more than 200 MB. Choose fewer notes, or a smaller zip.',
  // the core's own too_large: the upload, or a zip too big once unpacked; no number, since it can be either
  too_large: 'That is too large for Nyx. Choose fewer notes, or a smaller zip.',
  // a 413 that is not the core's (an edge or proxy in front of it): its limit is not known here, so no size is named
  refused_size: 'The server refused a file this size. Try again, or contact your admin.',
  too_many_files: 'That is more than 5,000 files. Choose a smaller folder, or a zip of fewer notes.',
  zip_bomb: 'That zip unpacks to far more than its size says, so Nyx did not open it.',
  bad_zip: "That doesn't look like a zip file, or it is damaged.",
  unreadable_upload: "Nyx couldn't read what was sent. Try again, or send a zip instead of a folder.",
  upload_stalled: 'The upload stopped partway. Check your connection and try again.',
  upload_too_slow: 'That took too long to send. Try again, or send a smaller zip.',
  too_many_imports: 'You have 5 imports open: finish or cancel one first.',
  too_much_staged: "Another upload of yours is still going. Try again when it's done.",
  busy: 'Nyx is busy with other uploads. Try again in a minute.',
  check_timeout: 'Nyx took too long to check your notes. Try again.',
  not_yours: "You can't import into that place. Pick another place.",
  unsupported: "That isn't something Nyx can read. Choose a zip or a folder.",
  other: "That didn't work. Nothing was saved. Try again.",
};

/** The core's own kinds of secret, in the words a person reads. Never the value, never the text of a line. */
const KIND_WORDS: Record<string, string> = {
  'password line': 'looks like a password',
  'API key': 'looks like an API key',
  'private key block': 'looks like a private key',
  'password in a web address': 'looks like a password in a web address',
  'long random string': 'looks like a long random key',
  'card number with its code': 'looks like a card number with its code',
  'file name that says it holds secrets': 'the file name says it holds a password or key',
};
/** The same words for lines in a row. */
const KIND_PLURAL: Record<string, string> = {
  'password line': 'look like passwords',
  'API key': 'look like API keys',
  'private key block': 'look like private keys',
  'password in a web address': 'look like passwords in web addresses',
  'long random string': 'look like long random keys',
  'card number with its code': 'look like card numbers with their codes',
};
/** The two kinds that cannot be released (the core says 422 to them), and the third, a file only its name looked secret for, which can be. */
export const KIND_IN_NAME = 'secret in the file name';
/** The core's kind for a file it could not make a blanked copy of (not UTF-8, the worker failed, out of time): it cannot be released. */
export const KIND_UNREAD = "couldn't be read to blank";
export const KIND_NAME = 'file name that says it holds secrets';
export const KIND_STILL = 'still looks secret after blanking';

/** What each reason says in a list of notes, one note at a time. */
const ROW_REASON: Record<string, string> = {
  hidden: 'Hidden',
  not_a_note: 'Not a note',
  too_big: 'Too big (over 1 MB, or a note over 512 KB)',
  empty: 'Empty',
  bad_path: 'The path is not safe',
  not_text: 'Not readable as text',
  unreadable: 'Could not be read',
  archived: 'Archived or deleted since the last import (left alone)',
  edited_in_nyx: 'Changed in Nyx since the last import (left alone)',
  other_source: 'Already in Nyx from another source (left alone)',
  same_path: 'Same path as another file',
  same_title: 'Same title as another note: both come in',
  secret_blanked: 'Comes in with the secrets blanked',
  secret: 'Looks like a password or key',
};

/** What each reason says when counted, with its number: "3 hidden files (like .obsidian)". */
const COUNTED: Record<string, (n: number) => string> = {
  hidden: (n) => `${plural(n, 'hidden file', 'hidden files')} (like .obsidian)`,
  not_a_note: (n) => (n === 1 ? '1 not a note' : `${n} not notes`),
  too_big: (n) => `${n} too big (over 1 MB, or a note over 512 KB)`,
  empty: (n) => plural(n, 'empty file', 'empty files'),
  bad_path: (n) => `${n} with a path that is not safe`,
  not_text: (n) => `${n} not readable as text`,
  unreadable: (n) => `${n} that could not be read`,
  archived: (n) => `${n} archived or deleted since the last import (left alone)`,
  edited_in_nyx: (n) => `${n} changed in Nyx since the last import (left alone)`,
  other_source: (n) => `${n} already in Nyx from another source (left alone)`,
  same_path: (n) => `${n} with the same path as another file`,
};

export const IMPORT_WORDS = {
  name: 'Import notes',
  hint: 'Bring in a folder of notes or a zip',
  /** The heading of the offer on an empty Mine. */
  offerTitle: 'Bring in your notes',
  steps: ['1. Choose', '2. Check', '3. Done'] as const,
  stepsLabel: 'Import steps',
  stepDone: 'done',
  titles: { choose: 'Import notes', check: 'Check your notes', committing: 'Bringing in your notes', done: 'Notes brought in', failed: "That import didn't finish", cancelled: 'Import cancelled', expired: 'This check ran out' },

  choose: {
    where: 'Where they go',
    whereOne: (place: string): string => `They go to ${place}.`,
    what: 'What to bring',
    zip: 'Choose a zip',
    folder: 'Choose a folder',
    zipPicked: (name: string): string => `Zip: ${name}`,
    folderPicked: (name: string, n: number): string => `Folder: ${name}, ${plural(n, 'file', 'files')}`,
    nothingSaved: 'Nothing is saved until you check what will come in.',
    send: 'Send for checking',
  },

  waiting: {
    title: 'Imports waiting for you',
    row: (place: string, when: string): string => `An import to ${place} is waiting, from ${when}.`,
    review: 'Review',
    cancel: 'Cancel',
    reviewName: (place: string, when: string): string => `Review the import to ${place} from ${when}`,
    cancelName: (place: string, when: string): string => `Cancel the import to ${place} from ${when}`,
    cancelled: 'Import cancelled.',
    cancelFailed: "That didn't cancel. Try again.",
    seeList: 'See the imports waiting',
    listFailed: 'Your waiting imports could not be read right now.',
  },

  upload: {
    progressLabel: 'Upload progress',
    /** "Sending… 42 of 180 MB" */
    sending: (loaded: number, total: number): string => {
      const mb = (b: number): string => (total < 10 * 1024 * 1024 ? (b / 1048576).toFixed(1) : String(Math.round(b / 1048576)));
      return `Sending… ${mb(loaded)} of ${mb(total)} MB`;
    },
    checking: 'Checking your notes…',
    stop: 'Stop',
    /** Said to a screen reader at 25% steps, not for every byte. */
    announce: (pct: number): string => `Sent ${pct}%`,
    errors: ERRORS,
    errorOf: (code: ImportErrorCode): string => ERRORS[code],
  },

  check: {
    /** What comes in is new and changed; the ones already the same stay as they are. */
    ready: (total: number, parts: { new: number; changed: number; same: number }): string => {
      const bits = [parts.new > 0 ? `${count(parts.new)} new` : '', parts.changed > 0 ? `${count(parts.changed)} changed` : ''].filter(Boolean);
      const same = parts.same > 0 ? ` ${count(parts.same)} ${parts.same === 1 ? 'is' : 'are'} already in Nyx as ${parts.same === 1 ? 'it is' : 'they are'}.` : '';
      return `${plural(total, 'note', 'notes')} to bring in: ${bits.join(', ')}.${same}`;
    },
    allThere: 'Every note that can come in is already in Nyx.',
    heldHint: 'Nothing else is ready. The held-back files below can be brought back for checking.',
    willGo: (place: string): string => `They will go to ${place}.`,
    nothingToBring: 'Nothing here can come in. You can cancel, and import something else.',
    notBrought: 'Not brought in',
    notBroughtCount: (reason: string, n: number): string => (COUNTED[reason] ?? ((k: number): string => `${k} not brought in`))(n),
    sameTitle: (n: number): string => `${plural(n, 'note has', 'notes have')} the same title as another note: they all come in.`,
    sections: 'Sections',
    sectionsNote: (place: string): string => `Each folder becomes a section in ${place}.`,
    section: (name: string, n: number): string => `${name}: ${plural(n, 'note', 'notes')}`,
    links: 'Links',
    linksLine: (l: { total: number; resolved: number; unresolved: number; ambiguous: number }): string => {
      if (l.total === 0) return 'No links between these notes.';
      // the core says how many links could mean more than one note, not how many notes: so "more than one", never "two"
      const parts = [
        l.resolved > 0 ? `${count(l.resolved)} ${l.resolved === 1 ? 'works' : 'work'}` : '',
        l.unresolved > 0 ? (l.unresolved === 1 ? "1 points to a note that isn't here" : `${count(l.unresolved)} point to notes that aren't here`) : '',
        l.ambiguous > 0 ? `${count(l.ambiguous)} could mean more than one note` : '',
      ].filter(Boolean);
      const head = `${plural(l.total, 'link', 'links')} between notes`;
      return parts.length ? `${head}: ${parts.join(', ')}.` : `${head}.`;
    },
    list: 'The notes',
    tabsLabel: 'Which notes to list',
    tabs: { new: 'New', changed: 'Changed', same: 'Same', skipped: 'Not brought in', refused: 'Held back', duplicate: 'Repeats' } as Record<string, string>,
    tab: (label: string, n: number): string => `${label}, ${n}`,
    noneInTab: 'No notes in this list.',
    rowReason: (reason: string | null): string => (reason ? (ROW_REASON[reason] ?? '') : ''),
    next: 'Next notes',
    first: 'Back to the first notes',
    keptUntil: (when: string): string => `This check is kept until ${when}.`,
    bringIn: (n: number): string => `Bring in ${plural(n, 'note', 'notes')}`,
    cancel: 'Cancel import',
    moved: 'This import was already dealt with. Here is where it stands.',
    expired: 'This check ran out (after 24 hours). Import again.',
    commitFailed: "That didn't finish. Try again: notes that already came in are not made twice.",
    cancelFailed: "That didn't cancel. Try again.",
  },

  held: {
    title: 'Held back',
    intro: 'These files look like they hold a password or key, so they are held back. Nothing from them comes in unless you choose it.',
    blankNote: 'Each password or key is replaced by "[secret removed on import]".',
    selectAll: 'Select all that can come in',
    spot: (line: number | null, kind: string): string => {
      const w = KIND_WORDS[kind] ?? 'looks like a password or key';
      return line === null ? w.charAt(0).toUpperCase() + w.slice(1) : `Line ${line}: ${w}`;
    },
    /** Lines in a row with one reason: "Lines 12–201: look like passwords (190 lines)". */
    spotRange: (from: number, to: number, kind: string): string => `Lines ${from}–${to}: ${KIND_PLURAL[kind] ?? 'look like passwords or keys'} (${plural(to - from + 1, 'line', 'lines')})`,
    unknownKind: 'Looks like a password or key',
    inName: 'The file name itself looks secret. Rename it and import again.',
    stillSecret: 'Still looks secret after blanking. Fix it and import again.',
    unreadable: "Nyx couldn't read this file to take the secrets out. Fix it and import again.",
    pick: (path: string, blanks: boolean): string => `Bring back ${path} for checking${blanks ? ', with its secrets blanked' : ''}`,
    more: (n: number): string => `${count(n)} more held-back ${n === 1 ? 'file is' : 'files are'} not listed here.`,
    bring: 'Bring back for checking',
    noneChosen: 'Choose at least one file first.',
    released: (n: number): string => `Brought back for checking: ${plural(n, 'file', 'files')}.`,
    cannot: "Some of these files can't have their secrets taken out. They stay held back.",
    failed: "That didn't work. Try again.",
  },

  committing: {
    working: 'Bringing in…',
    body: 'This can take a minute.',
  },

  done: {
    restLabel: 'The rest',
    line: (created: number, updated: number): string => {
      const total = created + updated;
      if (total === 0) return 'Nothing new came in.';
      const bits = [created > 0 ? `${count(created)} new` : '', updated > 0 ? `${count(updated)} updated` : ''].filter(Boolean);
      return `Brought in ${plural(total, 'note', 'notes')}: ${bits.join(', ')}.`;
    },
    unchanged: (n: number): string => `${count(n)} already the same`,
    skipped: (n: number): string => `${count(n)} not brought in`,
    refused: (n: number): string => `${count(n)} held back`,
    leftAlone: (n: number): string => `${count(n)} left alone because they were changed or archived`,
    links: (found: number, missing: number): string => `${plural(found, 'link', 'links')} found, ${count(missing)} not found`,
    go: (place: string): string => `Go to ${place}`,
  },

  undo: {
    button: 'Undo this import',
    ask: (archived: number, restored: number): string => {
      const parts = [archived > 0 ? `puts away the ${plural(archived, 'new page', 'new pages')}` : '', restored > 0 ? `puts back ${restored === 1 ? 'the changed page as it was' : `the ${count(restored)} changed pages as they were`}` : ''].filter(Boolean);
      const first = parts.length ? `Undo ${parts.join(' and ')}. ` : '';
      return `${first}Pages edited since stay.${archived > 0 ? ' Importing the same folder again brings the put-away pages back.' : ''}`;
    },
    /** By the Undo control, while it can be pressed. */
    window: (until: string): string => `You can undo this until ${until}.`,
    confirm: 'Undo import',
    keep: 'Keep it',
    undoneOn: (day: string): string => `This import was undone on ${day}: its new pages were put away and its changed pages put back as they were.`,
    done: (archived: number, restored: number): string => {
      const removed = archived === 1 ? 'the new page is removed. Import the same notes again to bring it back.' : `the ${count(archived)} new pages are removed. Import the same notes again to bring them back.`;
      const back = restored === 1 ? 'the changed page has its earlier text again.' : `the ${count(restored)} changed pages have their earlier text again.`;
      if (archived > 0) return `Undone: ${removed}${restored > 0 ? ` ${back.charAt(0).toUpperCase()}${back.slice(1)}` : ''}`;
      return restored > 0 ? `Undone: ${back}` : 'Undone.';
    },
    notDone: "This import isn't finished, so it can't be undone yet.",
    tooLate: "It's too late to undo this import. Imports can be undone for 24 hours.",
    busy: 'Nyx is busy. Try again in a minute.',
    failed: "That didn't finish. Reload to see where this import stands, then try again.",
    // an undo that was started and stopped partway: it is finished, never started again, and the owner may do it at any time
    finishTitle: 'Finish the undo',
    finishSaid: (day: string, done: number, total: number): string => `An undo of this import started on ${day} and stopped partway: ${count(done)} of ${plural(total, 'page', 'pages')} done.`,
    finishHint: 'Finishing it puts away the rest. You can finish it at any time.',
    finishButton: 'Finish the undo',
  },

  /** The imports done in the last 24 hours, on the first screen. */
  recent: {
    title: 'Recent imports',
    row: (place: string, when: string): string => `Import to ${place}, ${when}`,
    undo: 'Undo',
    finishName: (place: string, when: string): string => `Finish the undo of the import to ${place} from ${when}`,
    undoName: (place: string, when: string): string => `Undo the import to ${place} from ${when}`,
  },

  ended: {
    failed: "This import didn't finish. No notes were brought in.",
    cancelled: 'This import was cancelled.',
    expired: 'This check ran out (after 24 hours).',
    again: 'Import again',
  },
} as const;
