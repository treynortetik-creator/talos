// A decision on a suggested change, an answer to a question, and sending it again: what the browser posts, what is checked before anything is sent, and the
// bodies of POST /api/proposals/:id/decide, /answer and /resubmit (docs/API.md 11.5 to 11.7). A decision always names the revision the person read.
import { unix } from './suggest.ts';

export type Decision = 'approve' | 'ask' | 'reject';
export const isDecision = (v: unknown): v is Decision => v === 'approve' || v === 'ask' || v === 'reject';
export const NOTE_MAX = 2_000;

const text = (fd: FormData, name: string): string => {
  const v = fd.get(name);
  return typeof v === 'string' ? v : '';
};
/** The person's words in the one box of a decision (the question, or the reason). */
export const readNote = (fd: FormData): string => unix(text(fd, 'note'));
export const readAnswer = (fd: FormData): { answer: string; words: string } => ({ answer: unix(text(fd, 'answer')), words: unix(text(fd, 'words')) });

/** What is wrong with the words of a decision: a question and a reason are needed, an approval's note is not. */
export function checkNote(decision: Decision, note: string): 'required' | 'too_long' | 'bad_format' | null {
  if (note.includes('\u0000')) return 'bad_format';
  if (note.length > NOTE_MAX) return 'too_long';
  if (decision !== 'approve' && !note.trim()) return 'required';
  return null;
}

/** The body of a decision. An approval with no note sends none. */
export function decideBody(decision: Decision, note: string, revision: number): Record<string, unknown> {
  const n = note.trim();
  return { decision, revision, ...(n ? { note: n } : {}) };
}

/** What a person who is asked a question can say back: their answer, and the words of the page when they changed them. */
export function checkAnswer(answer: string, words: string): 'required' | 'too_long' | 'bad_format' | null {
  if (answer.includes('\u0000') || words.includes('\u0000')) return 'bad_format';
  if (answer.length > NOTE_MAX || words.length > 200_000) return 'too_long';
  return answer.trim() ? null : 'required';
}
export const answerBody = (answer: string, words: string, proposed: string): Record<string, unknown> => ({
  answer: answer.trim(),
  ...(words !== proposed && words.trim() ? { changes: { body: words } } : {}),
});
/** "Send it again": the same words, or these ones, written against the page as it is now. */
export const resubmitBody = (words: string, proposed: string): Record<string, unknown> => (words !== proposed && words.trim() ? { changes: { body: words } } : {});
