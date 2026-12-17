// The one command for saving a Slack bot token. Linux and Windows only: a Mac has the field in Talos Settings and is never shown
// this (the row picks by host; test/lib/no-terminal-for-mac.test.ts keeps it out of every other file).
export const botTokenCommand = (connectionId: string): string => `talos-app slack bot-token ${connectionId}`
