import { redact, scrubOwnerText } from '@talos-app/protocol'

const HOME = /(?:\/Users|\/home)\/[^/\s]+/g

/** Words with secrets and the home folder taken out: `talos-app report`'s redaction, then the owner-text scrub. */
export function cleanWords(input: string, max: number): string {
  return scrubOwnerText(redact(input.replace(HOME, '~')), max).trim()
}
