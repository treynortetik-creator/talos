// Lazy entry points: the shell imports the feature screens from here only.
import type { ComponentType, ReactNode } from 'react'
import {
  appPlace,
  cardPlace,
  lazyPage,
  lazyPanel,
  lazyScreen,
  loadingPanel,
  PartCover,
  SearchCover,
} from '../ui/lazyPanel.tsx'
import type {
  AppEchoRowProps,
  AppViewCardProps,
  CardViewProps,
  ContextViewProps,
  EventRowProps,
  NoProps,
  SettingsSectionDef,
  SettingsSectionProps,
} from './contracts.ts'

export const ThreadEditor = lazyPanel(
  async () => (await import('./threads/manage/ThreadEditor.tsx')).ThreadEditor,
  PartCover,
)
export const ThreadManageList = lazyPanel(
  async () => (await import('./threads/manage/ThreadManageList.tsx')).ThreadManageList,
)
export const BellList = lazyPanel(async () => (await import('./bell/BellList.tsx')).BellList)
export const ItemSheet = lazyPanel(async () => (await import('./threads/ItemSheet.tsx')).ItemSheet, PartCover)
export const ThreadSearchPanel = lazyPanel(
  async () => (await import('./search/ThreadSearchPanel.tsx')).ThreadSearchPanel,
  SearchCover,
)
export const SentFiles = lazyPanel(async () => (await import('./files/SentFiles.tsx')).SentFiles)
export const CurtainSheet = lazyPanel(async () => (await import('./curtain/CurtainSheet.tsx')).CurtainSheet, PartCover)
export const ImageAnnotationDialog = lazyPanel(
  async () => (await import('./composer/ImageAnnotationDialog.tsx')).ImageAnnotationDialog,
  PartCover,
)
/** A hint is an extra: nothing stands in for it, and one that could not load is not missed. */
export const Hints = lazyPanel(
  async () => (await import('./hints/Hint.tsx')).Hints,
  () => null,
)

const named =
  <P extends object, M extends Record<string, unknown>>(load: () => Promise<M>, name: keyof M) =>
  async () =>
    (await load())[name] as ComponentType<P>

/** Drawn inside another screen, with what stands in for it there. */
const lazyNamed = <P extends object, M extends Record<string, unknown>>(
  load: () => Promise<M>,
  name: keyof M,
  fallback?: ReactNode,
) => lazyPage(named<P, M>(load, name), fallback)

const screenNamed = <P extends object, M extends Record<string, unknown>>(load: () => Promise<M>, name: keyof M) =>
  lazyScreen(named<P, M>(load, name))

export const CardView = lazyNamed<CardViewProps, typeof import('./cards/index.tsx')>(
  () => import('./cards/index.tsx'),
  'CardView',
  cardPlace,
)
export const InboxScreen = lazyNamed<NoProps, typeof import('./inbox/index.tsx')>(
  () => import('./inbox/index.tsx'),
  'InboxScreen',
  loadingPanel,
)
export const EventRow = lazyNamed<EventRowProps, typeof import('./inbox/index.tsx')>(
  () => import('./inbox/index.tsx'),
  'EventRow',
  null,
)

export const ThreadScreen = lazyScreen(async () => (await import('./threads/ThreadScreen.tsx')).ThreadScreen)
export const ThreadView = lazyScreen(async () => (await import('./threads/ThreadScreen.tsx')).ThreadView)
export const SearchScreen = screenNamed<NoProps, typeof import('./search/index.tsx')>(
  () => import('./search/index.tsx'),
  'SearchScreen',
)
export const ContextView = screenNamed<ContextViewProps, typeof import('./search/index.tsx')>(
  () => import('./search/index.tsx'),
  'ContextView',
)
export const MemoryScreen = screenNamed<NoProps, typeof import('./memory/index.tsx')>(
  () => import('./memory/index.tsx'),
  'MemoryScreen',
)
export const NyxScreen = screenNamed<NoProps, typeof import('./memory/NyxScreen.tsx')>(
  () => import('./memory/NyxScreen.tsx'),
  'NyxScreen',
)
export const HandsfreeScreen = screenNamed<NoProps, typeof import('./handsfree/index.tsx')>(
  () => import('./handsfree/index.tsx'),
  'HandsfreeScreen',
)
export const DriveScreen = screenNamed<NoProps, typeof import('./drive/index.tsx')>(
  () => import('./drive/index.tsx'),
  'DriveScreen',
)
export const ShareScreen = screenNamed<NoProps, typeof import('./share/ShareScreen.tsx')>(
  () => import('./share/ShareScreen.tsx'),
  'ShareScreen',
)

/** Settings sections owned outside WP6 (Agent, Voice, Integrations). WP6 merges them with its own by `order`. */
export const settingsSections: SettingsSectionDef[] = [
  {
    id: 'agent',
    title: 'Agent',
    order: 3,
    Component: lazyNamed<SettingsSectionProps, typeof import('./agent-config/index.tsx')>(
      () => import('./agent-config/index.tsx'),
      'AgentSettingsSection',
    ),
  },
  {
    // CC-C3: Claude Code session (model, effort, usage, commands). Order 3.5 = right after Agent.
    id: 'session',
    title: 'Your agent',
    order: 3.5,
    Component: lazyNamed<SettingsSectionProps, typeof import('./session/index.tsx')>(
      () => import('./session/index.tsx'),
      'SessionSettingsSection',
    ),
  },
  {
    // Option C (docs/OPTION-C.md): the master switch for a thread's own session, and the thread-session rows
    id: 'thread-sessions',
    title: 'Thread agents',
    order: 3.6,
    Component: lazyNamed<SettingsSectionProps, typeof import('./thread-sessions/index.tsx')>(
      () => import('./thread-sessions/index.tsx'),
      'ThreadSessionsSection',
    ),
  },
  {
    id: 'voice',
    title: 'Voice',
    order: 4,
    Component: lazyNamed<SettingsSectionProps, typeof import('./spoken-replies/index.tsx')>(
      () => import('./spoken-replies/index.tsx'),
      'VoiceSettingsSection',
    ),
  },
  {
    // A full screen on its own route (/settings/integrations): the list row links there, so no inline Component.
    id: 'integrations',
    title: 'Integrations',
    order: 5,
    href: '/settings/integrations',
  },
  {
    // WP-V4: share tokens. A relay feature: it works with the Mac offline.
    id: 'share',
    title: 'Share from other apps',
    order: 5.5,
    Component: lazyNamed<SettingsSectionProps, typeof import('./share/ShareSettings.tsx')>(
      () => import('./share/ShareSettings.tsx'),
      'ShareSettingsSection',
    ),
  },
  {
    // V2 WP-V1: Settings -> Health, with the Mac / server connection lines that used to be Settings -> Connection. A relay
    // feature that works with the Mac offline; its own route (/settings/health).
    id: 'health',
    title: 'Health',
    order: 6.5,
    href: '/settings/health',
  },
]

// MCP Apps (AP3)
export const AppViewCard = lazyNamed<AppViewCardProps, typeof import('./apps/index.tsx')>(
  () => import('./apps/index.tsx'),
  'AppViewCard',
  appPlace,
)
export const AppEchoRow = lazyNamed<AppEchoRowProps, typeof import('./apps/index.tsx')>(
  () => import('./apps/index.tsx'),
  'AppEchoRow',
  null,
)
