// The drawing at the top of a card, one per card kind.
import { CARD_KIND_TABLE, CARD_KINDS, type CardIconKey, type CardKind, type CardT } from '@talos-app/protocol'
import type { ComponentType, SVGProps } from 'react'
import {
  IconAlert,
  IconCardPay,
  IconChat,
  IconClock,
  IconDiamond,
  IconKeyboard,
  IconLock,
  IconMail,
  IconMegaphone,
  IconPush,
  IconRocket,
  IconScale,
  IconSettings,
  IconUndo,
} from '../../ui/icons.tsx'
import { aboutThread } from './logic.ts'

type CardIcon = ComponentType<SVGProps<SVGSVGElement>>

/** One drawing per icon key the kind table names: a key missing here fails the type check. */
const ICON_BY_KEY = {
  mail: IconMail,
  chat: IconChat,
  rocket: IconRocket,
  'arrow-up': IconPush,
  megaphone: IconMegaphone,
  'card-pay': IconCardPay,
  scale: IconScale,
  diamond: IconDiamond,
  clock: IconClock,
  alert: IconAlert,
  settings: IconSettings,
  keyboard: IconKeyboard,
  undo: IconUndo,
  lock: IconLock,
} satisfies Record<CardIconKey, CardIcon>

/** One icon per card kind, read from the kind table (CARD_KIND_TABLE), so a kind cannot lack one. */
const KIND_ICON = Object.fromEntries(CARD_KINDS.map((k) => [k, ICON_BY_KEY[CARD_KIND_TABLE[k].icon]])) as Record<
  CardKind,
  CardIcon
>

export function KindIcon({ card }: { card: Pick<CardT, 'kind' | 'payload'> }) {
  const { kind } = card
  // A kind this build does not know falls back rather than crashing. Strict parsing drops a newer peer's card; the
  // way one gets here is a cached snapshot (for example after rolling back to an older build). Own keys only, so a
  // kind named like an Object.prototype member ("constructor") is unknown too.
  const I: ComponentType<SVGProps<SVGSVGElement>> = aboutThread(card)
    ? IconChat
    : Object.hasOwn(KIND_ICON, kind)
      ? KIND_ICON[kind]
      : IconDiamond
  return <I width={18} height={18} className="shrink-0 text-text" />
}
