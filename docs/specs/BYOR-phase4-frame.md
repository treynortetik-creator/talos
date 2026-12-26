# BYOR phase 4: the bridge-signed frame the iPhone app verifies

Status: built. Rules of the code in `apps/bridge/src/attest.ts`, `apps/relay/src/core/attest.ts`, `packages/protocol/src/bridge-attest.ts` and
`apps/mobile/ios` (`TalosRelayCore/BridgeAttest.swift`, `BridgeGuard/RelayTrust.swift`, `App/Relay/AttestCoordinator.swift`). Serves [BYOR.md](BYOR.md) section 10 (a), (b), (d).

## 3. The frame: `bridge.attest`

**Route.** `POST /api/bridge/attest`, body `{"nonce":"<43 base64url chars>"}`, `auth: 'none'`. **No csrf middleware:** it needs an `Origin` header equal
to the relay, and a native call sends none; the route changes no state, so csrf has nothing to guard.
**Cookie:** the fetcher sends only that origin's session cookie, and only for a paired profile, never at pairing. The relay checks it with no side effects: no refresh, no `Set-Cookie`, no
last-used update, no failure count. A missing or bad cookie falls back to the public bucket. **Rate limits:** per address 0.5 a second, burst 3; relay-wide
public 0.5 a second, burst 2, below the bridge's 1 per second; a paired session 0.5 a second, burst 3, in place of the public one, so outside traffic cannot push the
owner's phones to `unverified`. The phone retries one 429 inside its 10 s. A flood on the
public bucket can still stall pairing, which has no cookie yet. Codes: 200 `{pubkey, sig, chain}`; 400 `bad_request` (nonce shape); 429; 503 `mac_offline` (no live bridge) or
`attest_unsupported` (hello lacks `attest/1`); 504 `attest_timeout` (the Mac did not answer in 5 s).

**Bridge:** never queue, retry or replay an `attest.request`; sign only with the current key, never the `.prev` or `.next` fallbacks the socket may dial
with; at most 1 signature a second with a burst of 5 (the relay's paired burst of 3 plus its public burst of 2).

**Signed bytes.** UTF-8, LF only, no spaces, no trailing LF:
`"talos-bridge-attest/v1\n" + nonce + "\n" + origin + "\n" + fp`. `nonce` and `fp` are the 43-character base64url TEXT, never decoded bytes.
`origin` is `new URL(relayUrl).origin` of the bridge's OWN configured URL. The phone makes one plain string compare with `RelayProfile.origin`
(`https://<host>[:<port>]`, no slash). A changed Mac URL therefore means re-pair. `fp` is the signing key's own fingerprint.

**Nonce:** 32 bytes from `SecRandomCopyBytes`, one per attempt, in memory only, not echoed (the phone rebuilds the bytes).

## 4. What the phone does

**Check order (the one order; section 6 uses it).** (1) Body at most 8 KB and well-formed; (2) `fp(K)` = canonical base64url text of `SHA256(pubkey)`;
(3) `fp(K) == pinned`, or else the chain walk of section 6; (4) the Ed25519 signature over `bytes(nonce, origin, fp(K))`. Only when 3 and 4 both pass does
the verdict come out (`.pass`, or `.repin` after a walk) and anything get saved. Total time 10 s;
running out is `unverified`. Accepting a re-pin saves the new fp and then runs a FRESH attest: the answer the key change came with is never stamped as a pass. More than 8 chain entries, a key not exactly 32 bytes, a repeated fp, or non-canonical text is `fail`.
At pairing only `.pass` against the QR's `fp` is accepted; a `.repin` there is a `fail`.

**When.** At pairing, before the code leaves the phone; at launch before the first load, or beside it (section 7); on foreground; on a network change; and
every 10 minutes while in front. The page's `recheck()` only adds a check: one attest in flight at a time, and none within 30 s of the last start.
A page cannot make the Mac sign in a loop, skip a check or set a result.

## 5. Policy: pass, unverified, fail

`mac_offline`, a timeout, a 5xx and `attest_unsupported` are unsigned relay words, so a relay can hold a phone `unverified` for ever. Policy (the
24 h limit and the banner are owner decisions of 2026-11-17):

- **At pairing, unverified blocks.** The code is never sent and nothing is saved on anything but a pass.
- **On reconnect, unverified shows a native banner** saying what is off and why. While it shows, NO plugin call, camera or mic
  grant, share request or prompt() message is allowed, and no allowlist (the banner's own buttons are native). The one shared `RelayTrust` object is
  injected into every site that guards native access; each reads its state at call time.
- **After 24 hours without a verified attest, a hard block**: nothing loads. Count from
  `lastVerifiedAt`, which every pass renews (not from pairing); a time in the future counts as expired.
- **Fail** (wrong key, bad signature, bad shape, bad chain): the web view is cleared under a native full-screen red screen. All plugin calls are refused.

## 6. Rotation

**Certificate bytes:** UTF-8, LF only, no trailing LF: `"talos-rotate-cert/v1\n" + relay_id + "\n" + old_fp + "\n" + new_fp`, all text, signed by the OLD
key. Entry: `{relay_id, old_pubkey, new_pubkey, sig}`.

- **Made by** `talos-app rotate`, into `bridge.rotations.json` (0600), before the relay call. If the relay's descriptor is `unavailable`, `rotate` refuses and nothing changes; it skips the cert only on a real 404 (an older relay has no BYOR phone).
- **Served:** `chain` = certs walked backwards from the current key, so certs of failed tries drop out; at most 8.
- **Phone walk:** if `fp(K) == pinned`, done. Else skip entries until `old_fp == pinned`
  (so a phone pinned to a middle key works), then each entry must have `SHA256(old_pubkey) == current`, a valid old-key signature, and
  `relay_id == RelayProfile.id`; `current = SHA256(new_pubkey)`; the walk must end at `fp(K)`. Pass gives `.repin(fp(K))`.
- **Every re-pin, signed rotations included, needs a blocking native confirm** (owner decision of 2026-11-17).
- **Key theft:** after a leak, any phone that has not yet moved to the new key can be moved by the thief, who signs a cert from the old key to
  their own key, if they also answer for the pinned origin. Only the confirm and the owner's attention help.
- **Rollback is a re-pair.** A key older than the pinned one (`BRIDGE_PUBKEY_FORCE=1`, or a restored `bridge.key.prev`) has no chain from the pinned
  key, so it is `fail`. Lose the rotations file, or rotate more than 8 times between a phone's checks, and that phone re-pairs too.

## 7. Early load at launch

The page may load beside the first attest when the last one passed under 24 hours ago, the
saved check did not fail and no scanned code waits (`RelayTrust.allowEarlyLoad`). The state stays `unverified(checking)`: read-only, nothing native. What
a page asks by itself while it starts is held (`BridgeGuard.startCalls`) and delivered on a pass only. No answer after 1.5 s shows the banner. A `fail`
clears the page under the red screen.

## 8. Test vectors

`packages/protocol/fixtures/bridge-attest/vectors.json`, run by the TypeScript tests and the Swift twin; made by
`packages/protocol/scripts/gen-bridge-attest-vectors.ts`.

## 9. Open risks

1. **Same-host proxy (accepted, owner decision 2026-11-17).** A server swapped in at the pinned origin can pass the attest on to the real relay and
   return its answer; the signed origin still matches. The attest proves only "the owner's Mac is reachable through this origin", not who the server
   is. Closing it needs the relay's own key in the QR and a second signature.
2. **Liveness, not content.** Bridge frames to the app stay unsigned; a relay that passes can still lie about content.
3. **Lookalike hosts at pairing:** a spoofed QR carries its own `fp`, so the attest passes for the attacker; the guard is the host shown to the owner and the Mac's y/N (BYOR 10(h)).
4. **Motion.** A device motion and orientation grant may survive leaving `.pass`; there is no capture-state call for it. Needs a check on a real device.
