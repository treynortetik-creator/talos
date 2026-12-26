// What a yes opens for one command of ChatGPT's, in one plain sentence for the card's face: names a person knows (Desktop, Documents, a
// folder's name) and no paths. The exact paths go beside it, for Details (protocol permission-opens.ts).
import { statSync } from 'node:fs'
import { basename, dirname, extname, join, sep } from 'node:path'
import { cleanOpens, type PermissionOpensT } from '@talos-app/protocol'

type Where = { home: string; folder: string }
/** A folder people know, and how something lies in it. */
type Known = { at: string; in: string }

/** The nearest one first. */
function known(path: string, { home, folder }: Where): Known {
  const mine = (dir: string, name = dir): Known => ({
    at: join(home, dir),
    in: `${name === 'Desktop' ? 'on' : 'in'} your ${name}`,
  })
  const disk = /^\/Volumes\/([^/]+)/.exec(path)
  const all: Known[] = [
    { at: folder, in: 'in this thread’s folder' },
    ...['Desktop', 'Documents', 'Downloads', 'Pictures', 'Movies', 'Music'].map((d) => mine(d)),
    mine('Library/Mobile Documents/com~apple~CloudDocs', 'iCloud Drive'),
    { at: home, in: 'in your home folder' },
    ...(disk ? [{ at: disk[0], in: `on the disk ${named(disk[1] ?? '')}` }] : []),
  ]
  const none = { at: sep, in: 'outside your home folder' }
  return all.find((k) => path === k.at || path.startsWith(k.at + sep)) ?? none
}

/** A name that is no single plain word stands in quotes, so none of it reads as part of the sentence. */
const named = (name: string): string => (/^[\p{L}\p{N}\p{M}._-]+$/u.test(name) ? name : `“${name}”`)

function placeWords(path: string, where: Where): string {
  const near = known(path, where)
  if (path === near.at) return `what is ${near.in}`
  const name = named(basename(path))
  const up = dirname(path)
  const at = up === near.at || up === sep ? near.in : `in the folder ${named(basename(up))} ${near.in}`
  let folder: boolean | null = null
  try {
    folder = statSync(path).isDirectory()
  } catch {} // not there yet: a name with an ending is a file's
  if (folder) return `what is in the folder ${name} ${at}`
  return `${folder === false || extname(path) ? 'the file ' : ''}${name} ${at}`
}

const listed = (words: string[]): string =>
  words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`

/** The sentence and the paths; undefined: they cannot be shown whole, so there is no card. */
export function opensWords(places: PermissionOpensT['places'], where: Where): PermissionOpensT | undefined {
  // macOS writes a narrow space in the names of its screenshots
  const words = (how: 'read' | 'write') =>
    listed(places.filter((p) => p.how === how).map((p) => placeWords(p.path.replace(/[\u00a0\u202f]/g, ' '), where)))
  const said = [words('write') && `change ${words('write')}`, words('read') && `read ${words('read')}`].filter(Boolean)
  return cleanOpens({ say: `This one time it can also ${said.join(', and ')}.`, places })
}
