// The members of SdkHostPort a runner test does not care about, filled with harmless fakes (the port extends the host contract whole).
import type { SdkHostPort } from '@talos-app/protocol'

export const hostPart = (
  home = '/nohome/alex/.talos',
): Pick<SdkHostPort, 'claudePath' | 'homePaths' | 'sealOk' | 'post'> => ({
  claudePath: () => null,
  homePaths: { home, threadsDir: `${home}/threads`, workersFile: `${home}/sdk-workers.json` },
  sealOk: () => true,
  post: async () => 'sent',
})
