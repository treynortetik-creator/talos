// The one launch screen: the Talos tile on brand black. The iPhone's native launch screen, the markup in index.html and this
// component all draw the same picture in the same place, so handing over from one to the next changes nothing on screen.
// index.html has to say it a second time because it is on screen before any script runs; test/launch/boot-markup.test.tsx
// keeps the two the same, and both the same as the native launch image.
import type { CSSProperties } from 'react'

// Literals, not theme tokens: a native launch image cannot follow the owner's theme, so this does not either.
// The tile is 360 of the launch image's 1024 px, and the image is fitted to the screen's shorter side: 35.15625 %.
const screen: CSSProperties = {
  position: 'fixed',
  inset: '0',
  zIndex: 80,
  background: `#141110 url('/brand/${import.meta.env.VITE_BRAND || 'talos'}/talos-icon-512.png') center / 35.15625vmin no-repeat`,
}

/**
 * `onTrouble` adds a quiet way out. It is there, and can be tapped, from the first frame, because storage that never answers
 * has no moment at which a timer could honestly call it hung. It only fades in after a moment (app.css `boot-help`), so a
 * normal start shows the logo and nothing else.
 */
export function BootScreen({ onTrouble }: { onTrouble?: () => void }) {
  return (
    <div data-boot-screen="" style={screen}>
      <p role="status" className="sr-only">
        Loading…
      </p>
      {onTrouble && (
        <button type="button" onClick={onTrouble} className="boot-help">
          Taking too long?
        </button>
      )}
    </div>
  )
}
