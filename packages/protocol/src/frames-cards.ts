// The three card frames. Split out of frames.ts, which re-exports them.
import { z } from 'zod'
import { DIALOG_MAX_OPTIONS, DIALOG_MAX_QUESTIONS } from './dialog-files.ts'
import { frame, ownerFrame, strictFrame } from './frame-base.ts'
import { CardId, Sha256Ref, Ulid } from './ids.ts'
import { Card, MAX_MESSAGE_ATTACHMENTS, OwnerAttachmentRef } from './models.ts'
import { PEER_LINK_CODE_MAX, parsePeerLinkCode } from './peer-link.ts'
import { PermissionExplain } from './permission-explain.ts'

export const CardCreateFrame = frame('card.create', { card: Card })

export const CardResolveFrame = ownerFrame('card.resolve', {
  card_id: CardId,
  action: z.enum(['primary', 'kill', 'revise']),
  payload_hash: Sha256Ref, // recomputed by the app from what it rendered (8.4)
  edited: z
    .strictObject({
      fields: z.array(z.strictObject({ key: z.string().max(40), value: z.string().max(20_000) })),
      body: z.string().max(20_000).optional(),
    })
    .optional(),
  edited_hash: Sha256Ref.optional(),
  note: z.string().max(2000).optional(), // revise text
  /**
   * Which button of a `dialog` card the owner pressed: its index in the card's `options`, in screen order. Signed with the
   * rest of the frame. Only a dialog card with options takes one; every other card, and a login dialog (one "Open on the
   * Mac" button, no options), is answered without it. Absent from every frame an older app sends.
   */
  choice: z
    .number()
    .int()
    .min(0)
    .max(DIALOG_MAX_OPTIONS - 1)
    .optional(),
  /**
   * The owner's own words for a dialog card's free-text option (the agent's question, `Other…`): one line, signed with the rest of the frame, so the
   * Mac types exactly what the owner wrote and nothing a program edited in. Only with a `choice` that is that card's `free_text` index.
   */
  text: z.string().min(1).max(120).optional(),
  /**
   * Photos and files that go with the owner's own answer (ASK_FILES_FEATURE), signed with the rest of the frame: with `text`, or alone. Only with a
   * `choice` that is the card's `free_text` index, on a card `askTakesFiles` allows; the bridge refuses them anywhere else.
   */
  attachments: z.array(OwnerAttachmentRef).min(1).max(MAX_MESSAGE_ATTACHMENTS).optional(),
  /**
   * A dialog card with several questions: one entry per question, in order, signed with the rest of the frame. `choice` indexes that question's
   * options; `text` goes with its free-text option only. Sent instead of `choice` and `text`.
   */
  answers: z
    .array(
      z.strictObject({
        choice: z
          .number()
          .int()
          .min(0)
          .max(DIALOG_MAX_OPTIONS - 1),
        text: z.string().min(1).max(120).optional(),
      }),
    )
    .min(2)
    .max(DIALOG_MAX_QUESTIONS)
    .optional(),
  /**
   * "Always allow <kind>": with action 'primary' on a card that offers it (cardOffersAlways), the owner also allows that kind from now on
   * (owner ruling 2026-11-14). Signed with the rest of the frame, so only the owner's own tap carries it; the bridge adds the
   * kind to `always_allow` only after it verifies that signature for this card. Ignored on any other action or kind.
   */
  always: z.literal(true).optional(),
  /**
   * "Allow for this session": with action 'primary' on a permission card the hook raised that offers it (`session_allow`), the owner
   * also lets the same kind of call through for the rest of that Claude Code session. Signed with the rest of the frame, so only the
   * owner's own tap carries it. Ignored on any other action or card. Absent from every frame an older app sends.
   */
  session: z.literal(true).optional(),
  /**
   * With `session: true`: the sha256 of the canonical {tool, content} list the app showed on the button (permission.ts `sessionRulesHash`),
   * signed with the rest of the frame. The bridge and the hook compare it with the rules they hold; a mismatch, or none (an older app),
   * is a plain allow. So a relay cannot have the phone show one rule and the owner sign another.
   */
  session_hash: Sha256Ref.optional(),
  /**
   * "Always allow" on a permission card (always-allow-tools.ts): with `always: true`, `session: true` and `session_hash`, the sha256 of the
   * canonical {rules, scope} the button showed (`alwaysToolHash`). The bridge stores the rules it holds only when this matches them and
   * the scope it proved itself; otherwise the tap is the plain "for this session" allow and nothing is stored.
   */
  always_hash: Sha256Ref.optional(),
  stepup_token: z.string().max(200).optional(), // old apps only (the passkey step-up, removed 2026-11-14): stripped, never read
  stepup: z.unknown().optional(), // old apps only (the passkey step-up, removed 2026-11-14): accepted, never read
})

export const CardUpdateFrame = frame('card.update', {
  card_id: CardId,
  state: Card.shape.state,
  resolution: Card.shape.resolution,
  result: Card.shape.result,
  reason: z.string().max(80).optional(), // expired, mac_offline_too_long, hash_mismatch, ...
  /** A permission card's explanation (permission-explain.ts); the update leaves the card's state alone. Older readers ignore it. */
  explain: PermissionExplain.optional().catch(undefined),
})

/**
 * The bridge's hello and the relay's `ready` list this: the Mac can show the owner a `peer link` card's pairing code through
 * `card.code`, and this relay carries it to the one app socket that approved the card. The app lists it in its own hello when this
 * build draws the code.
 */
export const CARD_CODE_FEATURE = 'card-code/1'

/**
 * The one-time pairing code of an approved `peer link` card (feature card-code/1), sent ONCE by the Mac to the app socket that sent the
 * owner's `card.resolve` (`ref` is that frame's id; the relay finds the socket by it, the way it finds the asker of a request). It is
 * never stored, queued, replayed, pushed or given a `relay.seq`, in the relay or the Mac, and it is not part of the card's result or
 * thread: the page shows it from memory, once. Strict, no defaults; the code must be exactly a link code, with no space around it.
 */
export const CardCodeFrame = strictFrame('card.code', {
  ref: Ulid,
  card_id: CardId,
  code: z
    .string()
    .max(PEER_LINK_CODE_MAX)
    .refine((s) => s === s.trim() && parsePeerLinkCode(s).ok, 'not a link code'),
})
