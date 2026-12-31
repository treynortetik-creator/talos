// @vitest-environment node
// What the service worker keeps for an offline start (vite.shell.ts): every built file, minus the heavy lazy chunks.

import { describe, expect, it } from 'vitest'
import { type BuiltFile, heavyFiles } from '../../vite.shell.ts'

const chunk = (facadeModuleId: string, imports?: string[]): BuiltFile => ({ type: 'chunk', facadeModuleId, imports })

describe('the files kept for an offline start', () => {
  it('leaves out only the heavy chunks, never a file that a kept script cannot load without', () => {
    const heavy = heavyFiles({
      'assets/index.js': chunk('/app/src/main.tsx', ['assets/shared.js']),
      'assets/shared.js': chunk('/app/node_modules/temml/index.js'), // heavy by itself, but the start needs it
      'assets/EnrollPage.js': chunk('/app/src/features/auth/EnrollPage.tsx'),
      'assets/engine.js': chunk('/app/src/ui/engine.ts'), // named like the heavy one
      'assets/pdf.js': chunk('/app/src/features/threads/pdfDocument.ts'),
      'assets/engine-2.js': chunk('/app/src/features/look/engine.ts'),
    })
    expect([...heavy]).toEqual(['assets/pdf.js', 'assets/engine-2.js'])
  })
})
