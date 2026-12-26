// Whether the "This Mac" group exists here: the Mac app's window and an app that answers its messages. `installShell` only
// finds a shell in the top frame, so an iframe, a browser, the iPhone app and an older Mac app all say no.
import { SHELL_FEATURE_MAC_SETTINGS } from '@talos-app/protocol'
import { getShell, type Shell } from '../../../lib/native/shell.ts'

export const macSettingsHere = (shell: Shell | null = getShell()): boolean =>
  shell?.kind === 'desktop' && shell.features?.includes(SHELL_FEATURE_MAC_SETTINGS) === true
