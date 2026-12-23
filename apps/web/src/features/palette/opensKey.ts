// Where this device keeps which threads were opened (frecency.ts). On its own, so sign-out can empty it without loading the palette.
export const OPENS_KEY = 'talos.palette.opens.v1'

/** Sign-out: which threads were opened and what was typed to find them are the owner's. */
export function clearOpens(): void {
  try {
    localStorage.removeItem(OPENS_KEY)
  } catch {}
}
