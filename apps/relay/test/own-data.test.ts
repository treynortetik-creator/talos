// The server inside the Mac app ends when its database is lost, and may not make a new one before the Mac put the rest aside.
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { openDatabase } from '../src/core/db.ts'
import { ownDataLost, watchOwnData } from '../src/own-data.ts'
import { makeHarness } from './auth/helpers.ts'

const folder = () => {
  const root = mkdtempSync(join(tmpdir(), 'own-data-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  return join(root, 'data')
}

it('a database that is gone ends the server, and it waits to be put aside', () => {
  const data = folder()
  openDatabase(data).close()
  const end = vi.fn()
  watchOwnData(data, end).stop()
  expect([end.mock.calls.length, ownDataLost(data)]).toEqual([0, false])
  rmSync(data, { recursive: true })
  mkdirSync(data)
  watchOwnData(data, end).stop()
  expect([end.mock.calls.length, ownDataLost(data)]).toEqual([1, true])
})

it('"Sign out" is noted beside the data, also for a server that forgot the window, and never when it was refused', async () => {
  const data = folder()
  const h = await makeHarness({ env: { TLS_CERT_FILE: 'x', TLS_KEY_FILE: 'x', DATA_DIR: data } })
  const noted = () => existsSync(`${data}-signed-out`)
  expect([(await h.post('/api/auth/logout-all', {}, h.login())).status, noted()]).toEqual([403, false])
  expect([(await h.post('/api/auth/logout', {}, 'x=y')).status, noted()]).toEqual([401, true])
})
