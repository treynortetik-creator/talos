// A base folder for tests whose product refuses a space in a path by design (land-broker.sh: the checkout path; nyx-mirror.sh: the
// mirror URL). The usual temp folder is the answer, unless it holds whitespace (the hostile nightly's TMPDIR is a spaced symlink);
// then /tmp, which is space-free on Linux and macOS alike (macOS: a link to /private/tmp, so it is resolved like the Mac temp folder).
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'

export function spaceFreeTmp(): string {
  const t = tmpdir()
  return /\s/.test(t) ? realpathSync('/tmp') : t
}
