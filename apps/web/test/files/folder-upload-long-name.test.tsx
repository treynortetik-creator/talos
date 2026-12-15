// The upload confirmation wraps a long unbroken filename, like the truncated tree row below it (#865).
import { fireEvent, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { ThreadFilesScreen } from '../../src/features/files/ThreadFiles.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

it('wraps the line that names the uploaded file', async () => {
  const name = `${'w'.repeat(125)}.txt`
  renderWith(<ThreadFilesScreen />, setup(), '/files?t=general')
  fireEvent.change(await screen.findByTestId('files-upload-input'), { target: { files: [new File(['a'], name)] } })
  const line = await screen.findByTestId('files-upload-line')
  expect(line.textContent).toContain(name)
  expect(line.className).toContain('[overflow-wrap:anywhere]')
})
