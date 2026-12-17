import { expect, test } from 'bun:test'
import { instructionFolders } from '../../src/worker/instruction-files.ts'
import { folderChain } from '../../src/worker/session-files.ts'

test('folderChain includes folders between own and root when a folder name starts with ..', () => {
  expect(folderChain('/r/app/sub', ['/r'])).toEqual(['/r/app/sub', '/r/app', '/r'])
  expect(folderChain('/r/..work/sub', ['/r'])).toEqual(['/r/..work/sub', '/r/..work', '/r'])
})
test('instructionFolders walks up to the repo top when a folder name starts with ..', () => {
  expect(instructionFolders('/r/app/sub', '/r')).toEqual(['/r', '/r/app', '/r/app/sub'])
  expect(instructionFolders('/r/..work/sub', '/r')).toEqual(['/r', '/r/..work', '/r/..work/sub'])
  expect(instructionFolders('/elsewhere/x', '/r')).toEqual(['/elsewhere/x'])
})
