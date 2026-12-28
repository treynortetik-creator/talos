// Where the Talos server inside the Mac app keeps its things (`<home>/own-server`, closed to every session: guards/key-files.ts), and the
// pin: this Mac's window and bridge accept the one certificate made here at the first start and no other, so another program that takes
// the port while the server is down gets nothing. The window's half is OwnServerPin.swift.
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { JwkP256T } from '@talos-app/protocol'
import { defaultHome, parseEnvFile, paths } from './config.ts'
import { readJsonFile } from './fsutil.ts'

export const OWN_SERVER_DIR = 'own-server'

export const ownServerPaths = (home: string) => {
  const dir = join(home, OWN_SERVER_DIR)
  return {
    dir,
    /** The server's data key and push keys. Without it the database can't be read. */
    env: join(dir, 'server.env'),
    /** The certificate and its private key, in one file so that they can never be of two makings. */
    tls: join(dir, 'tls.pem'),
    /** Chosen once: the address is part of the window's sign-in. */
    port: join(dir, 'port'),
    phone: join(dir, 'phone-allowed'),
    phoneState: join(dir, 'phone-state'),
    /** The code for the person's own server on the internet, made before that server exists; gone once a join is through. */
    code: join(dir, 'phone-code'),
    /** The devices of this server (this Mac's window), put aside while the Mac works with another one. */
    devices: join(dir, 'devices.json'),
    data: join(dir, 'data'),
    /** The server's own mark that its data was lost (own-data.ts in the relay). It doesn't start while this is there. */
    lost: join(dir, 'data-lost'),
    /** The server's own mark that the person signed this Mac's window out (own-data.ts in the relay): it takes their press again. */
    signedOut: join(dir, 'data-signed-out'),
    /** There once the Mac joined another server, with the time: from then on the folder is a copy, kept for KEPT_DAYS. */
    left: join(dir, 'left'),
    /** This Mac's window, while the server has moved to another port and the window is not back yet: there it proves it is the same one. */
    moved: join(dir, 'moved-window.json'),
    /** There once the server had to begin with new data, until the person was told in the chat (enrollment.ts). */
    renewed: join(dir, 'renewed'),
  }
}

export const KEPT_DAYS = 30

const read = (p: string): string => {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return ''
  }
}

/** The emergency switch: `TALOS_APP_OWN_SERVER=0` in bridge.env or the environment. Then a Mac without a server has the chat window. */
export const ownServerSwitchedOff = (home: string, raw: Record<string, string | undefined>): boolean =>
  [parseEnvFile(read(paths(home).envFile)), raw].some((e) => e.TALOS_APP_OWN_SERVER === '0')

export type MovedWindow = { id: string; pubkey_jwk: JwkP256T }
export function movedWindow(home: string): MovedWindow | undefined {
  const m = readJsonFile<MovedWindow>(ownServerPaths(home).moved)
  return m?.id && m.pubkey_jwk ? m : undefined
}

/** Only the certificate of tls.pem, never the key beside it. */
export const certificateIn = (pem: string): string | undefined =>
  /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(pem)?.[0]

/** The address of this home's own server, or undefined when it has none. */
export function ownServerUrl(home: string): string | undefined {
  const port = Number(read(ownServerPaths(home).port).trim())
  return Number.isInteger(port) && port > 0 && port < 65536 ? `https://127.0.0.1:${port}` : undefined
}

/** The server this home works with is its own, which nothing but this Mac reaches. */
export const onOwnServer = (env: { home: string; relayUrl: string | undefined }): boolean =>
  env.relayUrl !== undefined && env.relayUrl === ownServerUrl(env.home)

// Only the app's phone page, while the running server reports the same port and the name the person approved.
// The command still works exclusively with the pinned address. The page substitutes the phone address in the QR.
export function ownPhoneReady(home: string): boolean {
  const p = ownServerPaths(home)
  const state = readJsonFile<{ state: string; name: string; port: number }>(p.phoneState)
  return (
    state?.state === 'on' &&
    !!state.name &&
    state.name === read(p.phone).trim() &&
    ownServerUrl(home) === `https://127.0.0.1:${state.port}`
  )
}

/** An address only a server inside the Mac app has, this port or an earlier one. */
export const isOwnAddress = (url: string): boolean => /^https:\/\/127\.0\.0\.1:\d+$/.test(url)

/** When this home left its own server for another one, in ms; undefined when it did not. */
export function ownServerLeft(home: string): number | undefined {
  const at = Date.parse(read(ownServerPaths(home).left).trim())
  return Number.isFinite(at) ? at : undefined
}

/** For an address of this home's own server: the only certificate to accept there. Undefined for every other address. */
export function ownServerPin(
  address: string,
  home = resolve(process.env.TALOS_APP_HOME || defaultHome()),
): string | undefined {
  const own = ownServerUrl(home)
  if (!own || new URL(address).host !== new URL(own).host) return undefined
  return certificateIn(read(ownServerPaths(home).tls))
}
