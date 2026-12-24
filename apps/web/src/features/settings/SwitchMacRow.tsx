import { useState } from 'react'
import { macPlugin, useMacInfo } from '../../lib/macInfo.ts'
import { Button } from '../../ui/index.ts'

/** The app's answer to a second tap while its sheet is still open: the first tap worked, so there is nothing to say. */
function alreadyOpen(e: unknown): boolean {
  const o = e as { code?: unknown; message?: unknown } | null | undefined
  return o?.code === 'already_open' || o?.message === 'Already open.'
}

/**
 * iPhone app only. With one Mac the only new thing is "Add a Mac"; with more, "Your Macs" opens the app's own list. The page hands the
 * app nothing and learns only the open Mac's name and whether there are several. Both need `macInfo`, which only an app build with the
 * list has: the old scanner behind `openAddRelay` would take the place of the Mac that is paired, so an older app shows nothing.
 */
export function SwitchMacRow({ scope = globalThis }: { scope?: unknown }) {
  const [failed, setFailed] = useState(false)
  const info = useMacInfo(scope)
  const plugin = macPlugin(scope)
  const open = info?.several ? plugin?.openMacs : plugin?.openAddRelay
  if (!info || typeof open !== 'function') return null
  const tap = async () => {
    setFailed(false)
    try {
      await open()
    } catch (e) {
      setFailed(!alreadyOpen(e))
    }
  }
  return (
    <div>
      <Button variant="outline" onClick={() => void tap()}>
        {info.several ? 'Your Macs' : 'Add a Mac'}
      </Button>
      {failed && (
        <p role="alert" className="m-0 mt-2 text-sm text-danger">
          Couldn't open that. Try again.
        </p>
      )}
    </div>
  )
}
