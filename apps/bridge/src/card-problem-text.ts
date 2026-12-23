// The words for an approved settings or schedule card that hit a problem. "Failed" can mean the work was half done (the scheduler
// may have written before it stopped answering, a restart may have come after a Mac app switch was handed over), so neither line
// says "not applied": the reason text says what is known.

/**
 * The owner's line in the thread, which pushes. `text` is the reason the card's own result shows. A change that "Always allow"
 * let through had no card for the owner to approve, so it is not said to be approved.
 */
export const cardProblemLine = (title: string, text: string, resolution?: { by?: string } | null): string =>
  resolution?.by === 'always_allow'
    ? `"${title}" was allowed automatically and hit a problem. ${text}`
    : `"${title}" hit a problem after you approved it. ${text}`

/** The agent's system notice for the same card. */
export const cardProblemForAgent = (cardId: string, text: string): string =>
  `Card ${cardId} → PRIMARY. The bridge hit a problem applying it: ${text} Nothing for you to do unless the owner asks again.`
