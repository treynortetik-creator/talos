# One iPhone app for any Talos relay

Status: built (the setup link with `fp`, the scanner in the app, one app for any relay, several Macs on one phone, the check of the Mac). Not built:
a push gateway, so a self-hosted relay has no key for the store app's notifications, and a hosted relay for sale.

## 3. Architecture

### 3.1 Multi-relay client

- The app keeps a native **relay list** in the Keychain. Each entry is a `RelayProfile` (section 4). Exactly one relay is active in the web view at a time; a switcher sits in a native sheet.
- The active origin comes **only** from a native QR scan or a tap in the native list, never from page content, a deep link or JS.
- `BridgeGuard` takes the active profile's origin. Each relay gets its own `WKWebsiteDataStore` (iOS 17 `forIdentifier:`), so cookies, IndexedDB and device keys never mix between relays.
- A self-hosted relay serves its own web bundle, possibly modified, and that bundle reaches the native plugins. Plugins stay narrow (no file system, no contacts).

### 3.2 Pairing by QR

1. On the Mac: `talos-app enroll` (or the Mac app) shows the QR.
2. In the app: Add relay, Scan. The scanner reads `https://<relay>/enroll#<code>&fp=<bridge key fingerprint>`. Browsers keep working because the code stays in the fragment.
3. The app checks the relay descriptor, then `fp` against a fresh bridge signature ([the frame](BYOR-phase4-frame.md)). Only after that it saves the profile, makes a fresh data store and sends the code.
4. It trades the code for an unpinned session, runs `device/verify`, and the Mac asks y/N with four words.

On the iPhone the owner presses one button after the scan: Connect, under the host. It saves and switches at once, and the
enroll page starts pairing for that code without Continue (only then; a link opened any other way still asks). The four words
and the yes at the Mac are unchanged (#1707).

- Universal links are not used: `applinks` needs the relay's domain compiled into the app.

## 4. Data

- App (Keychain): `RelayProfile` (`TalosRelayCore/RelayProfile.swift`). `id` is the relay's own `relay_id`, which a relay can claim; keys are named by `keyId`, which the phone minted.
- Relay: `GET /.well-known/talos-relay` → `{protocol, relay_version, relay_id, kind, min_app}`.

## 10. Decisions, 2026-11-17

- **Bridge key fingerprint (`fp`):** base64url, no padding, of the full SHA-256 of the raw 32-byte bridge public key (43
  characters). It is the same key the relay pins as `BRIDGE_PUBKEY`.
- **Enroll link:** `https://<relay>/enroll#<code>&fp=<fp>`, parsed by `parseEnrollFragment` in `packages/protocol`. The
  bridge adds `fp` only when `/.well-known/talos-relay` answers 200. After `fp` it may add `&name=<the Mac's name>`: one line, at
  most 40 characters, percent-encoded, for the phone's list of Macs. Both parsers skip it; a name that cannot be read is dropped and
  never fails a link. It stays in the fragment and is kept out of every log, error and report.
- **Relay descriptor:** `{protocol, relay_version, relay_id, kind, min_app}`.
  - `relay_id` is `r_` plus 20 base32 characters, minted once into `relay_meta`.
  - `kind` comes from `RELAY_KIND` (`hosted` or `self`, default `self`).
  - `min_app` comes from `MIN_APP_VERSION` (default `0.0.0`).
- **App requirements:**
  - (a) The app verifies a bridge-signed frame against the pinned `fp` at pairing and on every reconnect. It never trusts
    the relay's descriptor for identity.
  - (b) After a key rotation, the app re-pins only on a rotation signed by the old key. Anything else is treated as a new
    relay, and the app asks.
  - (c) `min_app` is advisory only.
  - (d) The active origin comes only from a native scan, with one `WKWebsiteDataStore` per relay.
  - (e) The iPhone app refuses a setup link without `fp=`. A BYOR relay always serves the descriptor, so a missing `fp`
    means an old relay or a relay downgrading the link. The bridge drops `fp` silently only on a real 404 from
    `/.well-known/talos-relay`; on any other failure it prints a visible warning.
  - (f) The native parser follows `packages/protocol/src/enroll-link.ts` exactly: exactly one `#`, the code is the first
    segment, no percent-decoding of keys or `fp`, and `fp` is exactly 43 base64url characters. A duplicate `fp` or any
    near-miss key (`FP`, `" fp"`, `fp%3D`, `%66p`) fails the whole link. Unknown keys are ignored.
  - (g) The Mac app's sign-in keeps the plain link. The bridge gives `fp` as a separate `--json` field.
  - (h) The iPhone app parses the whole scanned link with `parseEnrollLink` (`packages/protocol/src/enroll-link.ts`),
    which also checks the origin as written: exactly `https://` (http is refused even for loopback; dev builds keep their
    own path outside this parser), no userinfo, a plain ASCII host lowercased (no `%`, no `xn--` label, no trailing dot,
    no empty label, labels `[a-z0-9-]` of 1-63 characters with no leading or trailing `-`, at most 253 characters, no
    IPv6 literal; a host whose last label is a number, decimal or `0x`, only as a plain dotted quad 0-255 without leading
    zeros, since a browser reads `0x7f.1` or `2130706433` as `127.0.0.1`), an optional port 1-65535 with no leading zero
    (an empty port is refused), the path exactly `/enroll`, no query, exactly one `#`, and only characters 0x21-0x7E
    in the whole link, so no space (only space, tab, CR and LF are trimmed from its ends). Anything else is `bad_link`. The origin is
    `https://<host>[:<port>]`, with 443 dropped, and equals what a WHATWG URL parser gives (the tests check it).
    Lookalike hosts are stopped by refusing `xn--` and raw non-ASCII and by showing the host at pairing, not by the `fp`
    pin: a spoofed link carries its own `fp`. The cases are shared in `packages/protocol/fixtures/enroll-link/vectors.json`
    (`cases` for the fragment, `links` for whole links), which the TS tests and the Swift twin both run. (2026-11-17)
- **The check of the Mac:** [BYOR-phase4-frame.md](BYOR-phase4-frame.md). Every re-pin after a key rotation, signed ones included, needs a blocking native confirm. This tightens (b).
