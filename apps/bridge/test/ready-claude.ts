/** A ready installation for tests of the doctor's other checks. */
export const readyClaude = async () => ({
  claude: { found: true, version: '2.1.304', minVersion: '2.1.304', tooOld: false, install: null },
  account: {
    signedIn: true,
    planLabel: 'Claude Pro Subscription',
    tokenSource: 'claude.ai',
    apiProvider: 'firstParty' as const,
    apiKeySource: null,
    problem: null,
    problemCode: null,
  },
  mainRuntime: 'sdk' as const,
  tmux: { found: false, optional: true },
})
