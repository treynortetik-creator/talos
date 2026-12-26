// Settings > Appearance > "Restore this device's defaults": takes the preferences stored on this device (text size, code type,
// sidebar fold, shortcuts and the rest) back to their defaults. Disabled when none has changed. It asks first and lists what will
// change. The owner's config (colour theme, agent settings) is not touched.
import { Fragment, useEffect, useReducer, useRef, useState } from 'react'
import { changedDevicePrefs, restoreDevicePrefs, subscribeDevicePrefs } from '../../lib/devicePrefs.ts'
import { Button, Dialog, DialogContent, DialogDescription, DialogTitle } from '../../ui/index.ts'

export function RestoreDeviceDefaults() {
  const [open, setOpen] = useState(false)
  const [, refresh] = useReducer((n: number) => n + 1, 0)
  const button = useRef<HTMLButtonElement>(null)
  const changed = changedDevicePrefs()
  // Any control in this tab that writes a preference, another tab (`storage`) and the shortcut editor (`keymap:changed`) all
  // say so: no timer. The microtask keeps a write made during another component's render from setting state mid-render.
  useEffect(() => {
    const again = () => queueMicrotask(refresh)
    const stop = subscribeDevicePrefs(again)
    window.addEventListener('storage', refresh)
    window.addEventListener('keymap:changed', refresh)
    return () => {
      stop()
      window.removeEventListener('storage', refresh)
      window.removeEventListener('keymap:changed', refresh)
    }
  }, [])
  const [listed, setListed] = useState(changed)
  const ask = () => {
    if (changedDevicePrefs().length === 0) return refresh()
    setListed(changedDevicePrefs()) // read again now: other controls change these without telling this one
    setOpen(true)
  }
  return (
    <div className="flex flex-col gap-1">
      <div>
        <Button
          ref={button}
          id="restore-defaults"
          variant="outline"
          className="aria-disabled:opacity-50"
          aria-disabled={changed.length === 0 ? true : undefined} // not `disabled`: it stays focusable and keeps its place
          onFocus={refresh}
          onPointerEnter={refresh}
          onClick={ask}
        >
          Restore this device's defaults
        </Button>
      </div>
      {changed.length > 0 && (
        <p className="m-0 text-sm text-text-2">
          {`${changed.length} ${changed.length === 1 ? 'setting differs' : 'settings differ'} from the default on this device.`}
        </p>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          onCloseAutoFocus={(e) => {
            e.preventDefault() // the button may be disabled by now: focus goes to a safe place
            const b = button.current
            if (b) b.focus()
            else document.getElementById('appearance')?.focus?.()
          }}
        >
          <DialogTitle>Restore this device's defaults?</DialogTitle>
          <DialogDescription>
            These go back to how they were at the start. Settings kept on your Mac, like the colour theme, stay as they
            are.
          </DialogDescription>
          {listed.length === 0 ? (
            <p className="m-0 mt-3 text-sm">Nothing has changed.</p>
          ) : (
            <p className="m-0 mt-3 text-sm">
              This will change:{' '}
              {listed.map((p, i) => (
                <Fragment key={p.key}>
                  {i > 0 && ', '}
                  <span>{p.label}</span>
                </Fragment>
              ))}
            </p>
          )}
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                restoreDevicePrefs()
                setOpen(false)
              }}
            >
              Restore defaults
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
