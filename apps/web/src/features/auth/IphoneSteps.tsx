// The two iPhone screens of `/enroll` in the web app: Safari shows how to put Talos on the Home Screen, and the app opened from
// there asks for the link. Few words, one picture per step. The icon is always called Talos (public/manifest.webmanifest).
import type { CSSProperties, ReactNode } from 'react'
import { Button } from '../../ui/index.ts'

const ICON = '/brand/talos/talos-icon-192.png'

// The pictures show an iPhone's own screen, so they keep its colors in light and dark and with every theme.
const PHONE: CSSProperties = { background: '#dfe3ea', color: '#1c1c1e', colorScheme: 'light' }
const WHITE: CSSProperties = { background: '#ffffff', boxShadow: '0 1px 5px rgb(0 0 0 / 0.13)' }
const GRAY: CSSProperties = { color: '#6b6b72' }
const BLANK_APP: CSSProperties = { background: '#c3cad6' }
const TAP_HERE = 'outline-3 outline-offset-2 outline-accent'

/** iPhone Safari 26 and later keeps Share behind "•••". Older ones, an iPad and other browsers show Share itself. */
export function shareIsInMenu(ua: string): boolean {
  return /iPhone/.test(ua) && Number(/Version\/(\d+)/.exec(ua)?.[1] ?? 0) >= 26
}

function ShareGlyph() {
  return (
    <svg width="19" height="22" viewBox="0 0 19 22" {...LINE} aria-hidden="true">
      <path d="M9.5 14V1.5M5.5 5l4-3.8 4 3.8M6 8.5H2.5v12h14v-12H13" />
    </svg>
  )
}
const LINE = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.8,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const

function ShareInMenu() {
  return (
    <>
      <div
        className={`absolute top-3 right-4 flex h-10 w-[150px] items-center gap-2.5 rounded-2xl px-3.5 ${TAP_HERE}`}
        style={WHITE}
      >
        <ShareGlyph />
        Share
      </div>
      <div className="absolute bottom-2.5 left-4 grid size-10 place-items-center rounded-full" style={WHITE}>
        ‹
      </div>
      <div
        className="absolute right-[72px] bottom-2.5 left-[68px] grid h-10 place-items-center rounded-full"
        style={{ ...WHITE, ...GRAY }}
      >
        your server
      </div>
      <div
        className={`absolute right-4 bottom-2.5 grid size-10 place-items-center rounded-full font-bold ${TAP_HERE}`}
        style={WHITE}
      >
        •••
      </div>
    </>
  )
}

function ShareInBar() {
  return (
    <>
      <div
        className="absolute inset-x-4 top-3.5 grid h-10 place-items-center rounded-full"
        style={{ ...WHITE, ...GRAY }}
      >
        your server
      </div>
      <div
        className="absolute inset-x-0 bottom-0 flex h-[52px] items-center justify-around text-xl"
        style={{ background: '#f7f7f8', ...GRAY }}
      >
        <span>‹</span>
        <span>›</span>
        <span className={`rounded-lg px-2 py-1 ${TAP_HERE}`} style={{ color: '#0a7aff' }}>
          <ShareGlyph />
        </span>
        <svg width="22" height="18" viewBox="0 0 22 18" {...LINE} aria-hidden="true">
          <path d="M11 4C9 2 5 1.5 1.5 2v13c3.5-.5 7.5 0 9.5 2 2-2 6-2.5 9.5-2V2C17 1.5 13 2 11 4zM11 4v13" />
        </svg>
        <svg width="20" height="20" viewBox="0 0 20 20" {...LINE} aria-hidden="true">
          <path d="M6 5.5V3.5a2 2 0 0 1 2-2h8.5a2 2 0 0 1 2 2V12a2 2 0 0 1-2 2h-2M3.5 6H12a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2H3.5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z" />
        </svg>
      </div>
    </>
  )
}

function AddToHomeScreen() {
  return (
    <div className="absolute inset-x-4 -top-2 h-[140px] rounded-2xl pt-1.5" style={WHITE}>
      <div className="flex h-10 items-center px-3.5" style={GRAY}>
        Add Bookmark
      </div>
      <div className={`mx-1.5 flex h-10 items-center gap-2.5 rounded-[10px] px-2 font-semibold ${TAP_HERE}`}>
        <svg width="21" height="21" viewBox="0 0 21 21" {...LINE} aria-hidden="true">
          <rect x="1.5" y="1.5" width="18" height="18" rx="4" />
          <path d="M10.5 6v9M6 10.5h9" />
        </svg>
        Add to Home Screen
      </div>
      <div className="flex h-10 items-center px-3.5" style={GRAY}>
        Find on Page
      </div>
    </div>
  )
}

function OpenTalos() {
  const blank = <div className="size-[52px] rounded-[13px]" style={BLANK_APP} />
  return (
    <div className="flex justify-around px-3.5 pt-5">
      {blank}
      {blank}
      <div className="text-center text-xs">
        <img src={ICON} alt="" className={`mb-1 block size-[52px] rounded-[13px] ${TAP_HERE}`} />
        Talos
      </div>
      {blank}
    </div>
  )
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="flex flex-col gap-2.5 rounded-card border border-line bg-surface p-3">
      <div className="flex items-center gap-2.5 text-lg font-semibold">
        <span
          className="grid size-[26px] flex-none place-items-center rounded-full bg-text text-sm text-bg"
          aria-hidden="true"
        >
          {n}
        </span>
        {title}
      </div>
      <div className="relative h-[118px] overflow-hidden rounded-card text-sm" style={PHONE} aria-hidden="true">
        {children}
      </div>
    </li>
  )
}

type InstallProps = { hasLink: boolean; copied: boolean; onCopy: () => void; children?: ReactNode }

/** Safari: put Talos on the Home Screen. `children`: what stands under the button when copying failed or there is no link yet. */
export function IphoneInstall({ hasLink, copied, onCopy, children }: InstallProps) {
  const inMenu = shareIsInMenu(navigator.userAgent)
  return (
    <main className="min-h-dvh bg-bg px-5 py-6">
      <div className="mx-auto flex max-w-[420px] flex-col gap-3.5">
        <h1 className="m-0 text-center font-display text-xl leading-tight font-semibold">
          Put Talos on your Home Screen
        </h1>
        {hasLink && (
          <Button onClick={onCopy} className="min-h-[50px] w-full text-lg">
            {copied ? 'Copied' : 'Copy link'}
          </Button>
        )}
        {children}
        <ol className="m-0 flex list-none flex-col gap-3.5 p-0">
          <Step n={1} title={inMenu ? 'Tap ••• then Share' : 'Tap Share'}>
            {inMenu ? <ShareInMenu /> : <ShareInBar />}
          </Step>
          <Step n={2} title="Add to Home Screen">
            <AddToHomeScreen />
          </Step>
          <Step n={3} title={hasLink ? 'Open Talos and paste' : 'Open Talos'}>
            <OpenTalos />
          </Step>
        </ol>
      </div>
    </main>
  )
}

/** The app opened from the Home Screen: one button. `children`: the way out once a paste did not work. */
export function IphoneConnect({ onPaste, children }: { onPaste: () => void; children?: ReactNode }) {
  const device = /iPhone/.test(navigator.userAgent) ? 'iPhone' : 'iPad'
  return (
    <main className="grid min-h-dvh place-items-center bg-bg p-5">
      <div className="flex w-full max-w-[420px] flex-col items-center gap-5 text-center">
        <img src={ICON} alt="" className="size-28 rounded-[26px]" />
        <h1 className="m-0 font-display text-xl leading-tight font-semibold">Connect this {device}</h1>
        <Button onClick={onPaste} className="min-h-[50px] w-full text-lg">
          Paste link
        </Button>
        {children}
      </div>
    </main>
  )
}
