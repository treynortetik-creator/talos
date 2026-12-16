// The lock tests build their fixtures from the record Talos keeps of its own bridge (trustedBridge). By design there is none when the clone sits
// in a shared temp folder, which a hand run of ci-local without CI_WT_BASE does. `temps` is for tests.
import { type TrustedBridge, trustedBridge } from '../src/guards/os-sandbox-folder.ts'

/** The record, or why there is none (a plain sentence for the skip). */
export function lockRecord(
  temps?: string[],
): { record: TrustedBridge; reason?: undefined } | { record?: undefined; reason: string } {
  const record = trustedBridge(temps)
  if (record) return { record }
  return {
    reason:
      'the clone sits in a temp folder (or no bun was found), so Talos keeps no record of its bridge; run from a clone outside temp folders',
  }
}
