// Keeps this device's snoozes in step with the owner's config (`snoozed`): one made or ended here is sent there, and one made or
// ended on another device arrives here. A change that cannot be sent (offline, or a Mac not updated yet) holds on this device and
// is tried again on the next connection. Renders nothing.
import { useEffect } from 'react'
import { NoAnswerError, type TalosClient, TalosClientError, useTalos, useTalosClient } from '../../lib/client.ts'
import { loadUnshared, saveUnshared, subscribeSnoozed, takeShared, type Unshared } from './snooze.ts'

/** Sends what is not shared yet, one patch at a time, until nothing is left or one fails. */
async function send(client: TalosClient): Promise<void> {
  for (;;) {
    const { config, connection, devicePinned } = client.store.getState()
    if (!config || connection !== 'online' || !devicePinned) return
    const rows = Object.entries(loadUnshared()).filter(([, c]) => c.rev === undefined)
    if (rows.length === 0) return
    /** Ends (null) or changes the rows just sent; one changed again meanwhile stays as it is, to be sent next. */
    const settle = (to: (c: Unshared[string]) => Unshared[string] | null) => {
      const all = loadUnshared()
      for (const [id, c] of rows) {
        if (JSON.stringify(all[id]) !== JSON.stringify(c)) continue
        const next = to(c)
        if (next) all[id] = next
        else delete all[id]
      }
      saveUnshared(all)
    }
    // an older `wait` in the config would stay beside a snooze that has none
    const snoozed = Object.fromEntries(rows.map(([id, { s }]) => [id, s && { until: s.until, wait: s.wait ?? null }]))
    try {
      await client.patchConfig({ snoozed })
      settle(() => null)
    } catch (e) {
      // it left this device and the Mac has not answered: it applies when the Mac is back, so it is not sent twice
      if (e instanceof NoAnswerError || (e instanceof TalosClientError && e.code === 'mac_offline'))
        settle((c) => ({ ...c, rev: config.rev }))
      // refused, or not sent: a snooze is kept for the next try, one that ran out meanwhile is not
      else settle((c) => (c.s && Date.parse(c.s.until) <= Date.now() ? null : c))
      return
    }
  }
}

export function SnoozeSync() {
  const client = useTalosClient()
  const config = useTalos((s) => s.config)
  const ready = useTalos((s) => s.connection === 'online' && s.devicePinned && s.config !== null)
  useEffect(() => {
    if (config) takeShared(config)
  }, [config])
  useEffect(() => {
    if (!ready) return
    let sending = false
    let again = false
    const run = () => {
      if (sending) {
        again = true
        return
      }
      sending = true
      again = false
      void send(client).finally(() => {
        sending = false
        if (again) run()
      })
    }
    run()
    return subscribeSnoozed(run)
  }, [client, ready])
  return null
}
