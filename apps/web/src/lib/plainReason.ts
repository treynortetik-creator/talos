// The Mac's refusals are a mix of sentences written for a person and raw error text. Only the first kind is shown.
const CODE = /[/\\_`{}<>=$:;|[\]]|\b[a-z]+\.[a-z]{2,}\b/
const NAMES =
  /\b(launchd|launchctl|systemctl|chronos|spawn|relay|bridge|tmux|json|sqlite|http|config|daemon|undefined|null|talos-app)\b/i
const ERRNO = /\bE[A-Z]{3,}\b|Error\b/

export const isPlainReason = (text: string): boolean =>
  /^[A-Z]/.test(text) && !CODE.test(text) && !NAMES.test(text) && !ERRNO.test(text)
