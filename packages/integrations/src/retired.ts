// Integrations Talos no longer offers. A connection somebody already has keeps working: its module, filters and settings stay.
// The text shows on that connection's page, and it is the only step of the setup spec, so nothing is left to set up.
import type { SetupSpecT } from '@talos-app/protocol'

/** `what` is what a replacement should send, as it reads after "that sends". */
export function retired(name: string, what: string): { retired: string; connect: SetupSpecT['connect'] } {
  const line = `Talos no longer sets up ${name} this way. A connection you already have keeps working, and there is nothing to change. If it ever stops, add a Zapier, Make or n8n integration that sends ${what}, then disconnect this one.`
  return { retired: line, connect: [{ type: 'text', md: line }] }
}
