// `talos-app folder-drop`: the Mac app runs it as its own child for a folder the owner dropped on its window, as only the app has
// the right to read it (folder-drop.ts). The app writes the request on stdin, with the path and inode from its own memory of the drop. No
// session runs it (talos.ts appOnly).
import { walkLinks } from '../real-file.ts'
import { type AppAsk, folderDropForApp, folderDropStaging } from './folder-drop.ts'
import { FilesService } from './service.ts'
import { filesDeps } from './wiring.ts'

export async function cmdFolderDrop(talosHome: string, input: () => Promise<string>): Promise<number> {
  const ask = JSON.parse(await input()) as AppAsk
  // the same refused places as the Files pane's; nothing here has a thread or uploads media
  const deps = filesDeps({ talosHome, config: () => null, media: {} as never })
  // and the Claude folder the bridge named, beside the one found here: a changed request can only add a refusal
  const refused = ask.claude_dir?.startsWith('/') ? [...deps.refused, ask.claude_dir] : deps.refused
  const files = new FilesService({ ...deps, refused, realOf: walkLinks })
  await folderDropForApp(ask, {
    source: (path, fileId) => files.droppedFolder(path, fileId),
    staging: folderDropStaging(talosHome),
  })
  return 0
}
