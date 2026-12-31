// The words of a card, as a notification shows them. One canonical form: the relay seals it, the phone signs a hash of it, and the
// relay, the Mac and the web app each rebuild it from their own copy of the card. Nobody else builds or changes these words.
import { isPageShareCard, PAGE_SHARE_PASSWORD_FIELD } from './org-pages.ts'
import { type PermissionAllowView, visibleText } from './permission.ts'

/**
 * `redactLinkCodes` for the words of a card. It hides everything that one hides, except a tail that cannot be a link code: one word
 * of at most 16 characters and its punctuation. A code is `<host>/<conn id>/<43-character token>` (peer-link.ts), so such a word is
 * neither a code nor a useful part of a token. The marker itself, whole or cut at the end of the text, is left alone too, so a
 * second pass over the finished words (richContentFor) changes nothing.
 */
export const cardLinkCodes = (text: string): string =>
  text.replace(
    /talos-link:(?!(?:[\w-]{0,16}[.,;:!?]*(?:[\s"'`<>)\]}]|$)|\[redacted\]|\[[redact]{0,8}\.\.\.$))[^\s"'`<>)\]}]{1,400}/gi,
    'talos-link:[redacted]',
  )

/**
 * Every word of the card, one part per line, hidden characters made visible and link codes taken out. `hides` is true when a word was
 * taken out: a yes would then cover words the owner never saw, so no notification may approve the card, whatever its kind or key.
 */
export function cardWords(card: Omit<PermissionAllowView, 'state'>): { text: string; hides: boolean } {
  const all = [
    card.title,
    ...(card.summary ? [card.summary] : []),
    ...card.destination.map((d) => `${d.label}: ${d.value}`),
    ...(card.body ? [card.body] : []),
    // the password of a shared page is for the card alone: a notification lies on a lock screen
    ...card.fields
      .filter((f) => f.key !== PAGE_SHARE_PASSWORD_FIELD || !isPageShareCard(card))
      .map((f) => `${f.label}: ${f.value}`),
    ...(card.warning ? [card.warning] : []),
    `Button: ${card.primary_label}`,
  ]
    .flatMap((part) => part.split('\n').map(visibleText))
    .join('\n')
  const text = cardLinkCodes(all)
  return { text, hides: text !== all }
}
