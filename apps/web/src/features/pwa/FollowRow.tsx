// Settings -> Notifications -> "Show on the Lock Screen" (#1713). Only inside the iPhone app. One switch; every thread
// shows its name, unless "Show thread names" above it is Never.
import { useTalosClient } from '../../lib/client.ts'
import { Switch } from '../../ui/index.ts'
import { setFollow, useFollow } from './followActivity.ts'
import { type NativePushView, useNativePush } from './nativePush.ts'

const WORDS: Record<'unsupported' | 'needs_server', string> = {
  unsupported:
    'This needs iOS 17.2 or newer, with Live Activities allowed for Talos in the iPhone Settings app. Nothing shows until then.',
  needs_server:
    'Your Talos server needs an update, or isn’t set up for iPhone notifications yet. Nothing shows until then.',
}

/** One sentence about the names in the box: why they don't show, or who can read them. None with "Never", the owner's own choice. */
function namesNote(names: string, push: NativePushView['kind'], rich: boolean | null): string {
  if (names === 'none') return ''
  if (push === 'off' || push === 'blocked') return ' Names show only while iPhone notifications are on.'
  if (rich === false) return ' Names show only while “Show message text” is on.'
  return ' Anyone who sees your phone can read the thread names. To hide them, set “Show thread names” to Never.'
}

export function FollowRow({ names }: { names: string }) {
  const client = useTalosClient()
  const { view, busy } = useFollow()
  // The row above knows both. `rich` false: this phone shows no message text, so the box has no names. Null: not known.
  const note = useNativePush((s) => namesNote(names, s.view.kind, s.rich))
  if (view.kind === 'hidden') return null
  return (
    <section className="flex flex-col gap-1" data-testid="follow-row" aria-labelledby="follow-h">
      <div className="flex min-h-11 items-center justify-between gap-3 border-b border-line py-2">
        <span className="min-w-0">
          <label id="follow-h" htmlFor="follow-switch" className="block">
            Show on the Lock Screen
          </label>
          <span className="block text-xs text-text-2">
            A small box shows which thread is working or waiting for you. It makes no sound. Tap it to open the thread.
            {note}
          </span>
        </span>
        <Switch
          id="follow-switch"
          checked={view.kind === 'on' || view.kind === 'needs_server'}
          disabled={busy || view.kind === 'checking' || view.kind === 'unsupported'}
          aria-busy={busy}
          onCheckedChange={(on) => void setFollow({ client }, on)}
        />
      </div>
      {(view.kind === 'unsupported' || view.kind === 'needs_server') && (
        <p role="status" className="m-0 text-sm text-text-2" data-testid="follow-detail">
          {WORDS[view.kind]}
        </p>
      )}
    </section>
  )
}
