// What "Ask again" and "Try again" on a card send in the owner's own name. Fixed sentences with no id in them, because the owner reads
// them in the chat. Which card is meant travels in the message's own id, which nobody reads: a new id whose random part is the card's.
// Every relay and every Mac takes such an id, and a second tap later is still a message of its own. The Mac reads it back
// (apps/bridge/src/ask-again.ts).
import { newId } from './ids.ts'

/** Where the random part of an id starts: a prefix of two characters, then ten for the time. */
const RANDOM_AT = 12
export const askAgainMessageId = (cardId: string): string =>
  cardId.length === 28 ? newId('m').slice(0, RANDOM_AT) + cardId.slice(RANDOM_AT) : newId('m')
export const askedAbout = (messageId: string, cardId: string): boolean =>
  messageId.length === 28 && messageId.slice(RANDOM_AT) === cardId.slice(RANDOM_AT)

export const ASK_AGAIN_CARD_TEXT = 'Please ask me that again. It expired before I saw it.'
export const ASK_AGAIN_TEXT = `${ASK_AGAIN_CARD_TEXT} I have not allowed it yet.`
export const TRY_AGAIN_TEXT = 'That failed. Check whether any of it ran, then ask me again before you try it once more.'
