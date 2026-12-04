// Linux has no Talos app, so the scheduler there is set up and updated with commands. Nothing here is shown for a Mac or a PC
// (test/lib/no-terminal-for-mac.test.ts lists this file as Linux-only by name).
export const TALOS_INSTALL_CMD = './install.sh'
export const CHRONOS_UPDATE_CMD = 'git pull && ./install.sh'
export const LINUX_ADOPT_STEP = 'Then run `talos-app schedules adopt`.'
