// The device's own time zone for one test file (TZ, which Node reads again whenever it is set), put back after each test.
import { afterEach } from 'vitest'

const before = process.env.TZ

export function setDeviceZone(zone: string): void {
  process.env.TZ = zone
}

/** Call once at the top of a test file that uses `setDeviceZone`. */
export function restoreDeviceZone(): void {
  afterEach(() => {
    if (before === undefined) delete process.env.TZ
    else process.env.TZ = before
  })
}
