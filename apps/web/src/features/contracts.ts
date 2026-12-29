// Props contracts between feature areas. Components are rendered through `registry.ts`. They read state with `useTalos`
// and act through `useTalosClient`; they never receive a client as a prop.
import type { AppViewT, CardT, InboxItemT, MessageT } from '@talos-app/protocol'
import type { ComponentType } from 'react'

export type CardViewProps = {
  card: CardT
  /** Display name of the card's thread (`Email · General`). */
  threadName: string
  /** Shown inside its own thread: the top line leaves the thread's name out. */
  ownThread?: boolean
  /** Pulse the card for 1.2 s (deep link from a push). */
  highlighted?: boolean
  /**
   * Opened from a push's Approve button (armed in memory by the native shell). Never approves by itself: a live card only gets focus on its
   * primary button and waits for the owner's tap in the app. Expired, altered or already decided cards ignore it. (Only the shell's
   * one-time token, carried in the arm store, can approve a plain high-risk card at once: pushApprove.ts.)
   */
  armPrimary?: boolean
  /** Inline in a timeline (true) or in the right-hand detail panel (false). */
  inline?: boolean
  /** The owner's answer is being sent from here (true, before anything on screen changes), or it did not go (false). */
  onAnswering?: (answering: boolean) => void
}

export type EventRowProps = {
  item: InboxItemT
  /** Row tapped: opens the item sheet. */
  onOpen?: (item: InboxItemT) => void
}

export type SettingsSectionProps = {
  /** Config edits are read-only: the Mac is offline, or this device is reconnecting to the relay. */
  readOnly: boolean
  /** Why it is read-only: 'mac' (the Mac is offline; the default) or 'reconnecting' (the screen says so once, at the top). */
  readOnlyWhy?: 'mac' | 'reconnecting'
}

export type SettingsSectionDef = {
  id: string
  title: string
  /** Position in the settings list (spec 8.5 numbering: Account 1, Notifications 2, Agent 3, Voice 4, Integrations 5, Health 6.5 (with Connection), Appearance 7). */
  order: number
  /** Absent for a section that is a full screen on its own route (`href`): Integrations and Health. */
  Component?: ComponentType<SettingsSectionProps>
  /** The route the list row opens, when the section is its own screen. */
  href?: string
}

/** A screen that takes no props. */
export type NoProps = Record<string, never>
export type IntegrationWizardProps = {
  /** Preselected integration id, if the route carries one. */
  integrationId?: string
  onDone: () => void
}

export type ContextViewProps = { threadId: string; messageId: string }
export type HitRowProps = { title: string; snippet: string; onOpen?: () => void }

/** MCP Apps (AP3): one app view in the timeline, and the quiet row for what a view said to the agent. */
export type AppViewCardProps = { view: AppViewT }
export type AppEchoRowProps = { message: MessageT }
