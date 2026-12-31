// The words of the sign-in card and of what happens when the start does not go through. The app's own, whatever the message says.
export const MCP_SIGN_IN_UI = {
  openPage: (server: string) => `Sign in to ${server}`,
  fromMain: (agent: string, server: string) =>
    `Sign in to ${server} from ${agent}. Then reconnect this thread using the command in Details.`,
  openFromMain: (agent: string) => `Sign in from ${agent}`,
  atHost: (host: string) => `at ${host}`,
  openAgain: 'Open the sign-in page',
  alreadyIn: (server: string) => `${server} is already signed in.`,
  hint: 'If the page ends on an error, copy the address and paste it here',
  pasteLabel: 'Address from your browser',
  done: 'Done',
  working: 'Checking…',
  connected: (server: string) => `Signed in to ${server}.`,
  notConnected: (server: string, _status: string) => `${server} is not connected yet. Try signing in again.`,
  offline: 'Your computer is not reachable. Open Talos there and try again.',
  old: 'Your computer needs the latest Talos update before it can sign in to a server.',
  failed: 'The sign-in did not go through. Try again.',
} as const
