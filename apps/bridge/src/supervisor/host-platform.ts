/** The OS the supervisor runs on (a test swaps it): a Mac gets the Mac host and reads Main's runtime from desktop.json. */
export const superviseHost = { platform: process.platform as string }
