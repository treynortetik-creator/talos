// Where the sign-in functions of features/mcp-signin find the client: ClientProvider binds it while it is mounted. Nothing else binds it,
// so there is one client and one way to send the two sign-in frames.
import type { TalosClient } from './client.ts'

let bound: TalosClient | null = null

/** Binds the client; the returned function unbinds it only if it is still the bound one. */
export function bindMcpSignInClient(client: TalosClient): () => void {
  bound = client
  return () => {
    if (bound === client) bound = null
  }
}

export const boundMcpSignInClient = (): TalosClient | null => bound
