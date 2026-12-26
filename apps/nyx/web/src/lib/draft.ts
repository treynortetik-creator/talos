// The draft of an edit is kept on this device only (web/README rule 5), in localStorage, keyed by the person and the page.
// It is written as the person types, read back when the editor opens again, and cleared when the edit is saved, thrown away, or the person signs out.
// Storage can be blocked or full: then nothing is kept, and nothing here throws.
import { isInstant } from './dates.ts';
import { NEW_KEYS, type NewValues } from './newpage.ts';
import { EDIT_KEYS, type EditValues } from './pageform.ts';

export const DRAFT_PREFIX = 'nyx-draft:';
export interface Draft {
  /** The version of the page the person started from (a save sends it). */
  base: number;
  /** When the editing began: "since [time]" in the discard question. */
  startedAt: string;
  values: EditValues;
}

export const draftKey = (person: string, pageId: string): string => person ? `${DRAFT_PREFIX}${person}:${pageId}` : '';

const isDraft = (v: unknown): v is Draft => {
  if (v === null || typeof v !== 'object') return false;
  const d = v as Record<string, unknown>;
  if (typeof d.base !== 'number' || !Number.isInteger(d.base) || d.base < 0 || !isInstant(d.startedAt)) return false;
  const values = d.values as Record<string, unknown> | null;
  return values !== null && typeof values === 'object' && EDIT_KEYS.every((k) => typeof values[k] === 'string');
};

/** The draft of a new shared page: one per person and place, kept as the editor's is. */
export const newDraftKey = (person: string, kind: 'team' | 'company'): string => draftKey(person, `new-${kind}`);

export function readNewDraft(storage: Storage, key: string): NewValues | null {
  try {
    if (!key) return null;
    const raw = storage.getItem(key);
    if (raw === null) return null;
    const v = JSON.parse(raw) as Record<string, unknown> | null;
    // (a draft kept before the link and the review day had boxes has neither: they are empty)
    const optional = (k: string): boolean => k === 'sourceLink' || k === 'reviewBy';
    if (v === null || typeof v !== 'object' || !NEW_KEYS.every((k) => typeof v[k] === 'string' || (optional(k) && v[k] === undefined))) return null;
    return Object.fromEntries(NEW_KEYS.map((k) => [k, typeof v[k] === 'string' ? v[k] : ''])) as unknown as NewValues;
  } catch {
    return null;
  }
}

/** False when the draft could not be kept (blocked or full). */
export function writeNewDraft(storage: Storage, key: string, v: NewValues): boolean {
  try {
    if (!key) return false;
    storage.setItem(key, JSON.stringify(v));
    return true;
  } catch {
    return false;
  }
}

/** The words of a suggested change, of a decision's question or reason, and of an answer: each is kept as the editor's is, under the person and what it is for. */
export const wordsKey = (person: string, what: string): string => draftKey(person, what);
export const suggestDraftKey = (person: string, pageId: string): string => wordsKey(person, `suggest-${pageId}`);

/** Words kept on this device: named text fields, all of them text. Null when there are none, or they are not what was written. */
export function readWords<K extends string>(storage: Storage, key: string, keys: readonly K[]): Record<K, string> | null {
  try {
    if (!key) return null;
    const raw = storage.getItem(key);
    if (raw === null) return null;
    const v = JSON.parse(raw) as Record<string, unknown> | null;
    if (v === null || typeof v !== 'object' || !keys.every((k) => typeof v[k] === 'string')) return null;
    return Object.fromEntries(keys.map((k) => [k, v[k]])) as Record<K, string>;
  } catch {
    return null;
  }
}

/** False when the words could not be kept (blocked or full). */
export function writeWords(storage: Storage, key: string, v: Record<string, string>): boolean {
  try {
    if (!key) return false;
    storage.setItem(key, JSON.stringify(v));
    return true;
  } catch {
    return false;
  }
}

export function readDraft(storage: Storage, key: string): Draft | null {
  try {
    if (!key) return null;
    const raw = storage.getItem(key);
    if (raw === null) return null;
    const v: unknown = JSON.parse(raw);
    if (!isDraft(v)) return null;
    return { base: v.base, startedAt: v.startedAt, values: Object.fromEntries(EDIT_KEYS.map((k) => [k, v.values[k]])) as unknown as EditValues };
  } catch {
    return null;
  }
}

/** False when the draft could not be kept (blocked or full). */
export function writeDraft(storage: Storage, key: string, draft: Draft): boolean {
  try {
    if (!key) return false;
    storage.setItem(key, JSON.stringify(draft));
    return true;
  } catch {
    return false;
  }
}

export function clearDraft(storage: Storage, key: string): void {
  try {
    storage.removeItem(key);
  } catch {
    // blocked: nothing was kept
  }
}

/** Every draft of every person on this device (sign-out), and nothing else that is kept there. */
export function clearAllDrafts(storage: Storage): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k?.startsWith(DRAFT_PREFIX)) keys.push(k);
    }
    for (const k of keys) storage.removeItem(k);
  } catch {
    // blocked: nothing was kept
  }
}
