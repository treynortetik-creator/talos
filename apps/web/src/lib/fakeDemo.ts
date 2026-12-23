// Made-up content and words of the fake client (fakeClient.ts): generic files only.
import { askTakesFiles, type CardT, CLI_FIELD_KEY, dialogOf, questionSentText } from '@talos-app/protocol'
import type { FakeFilesTree } from './fakeV2.ts'

/** The made-up thread folder the fake client's Files pane shows (VITE_FAKE=1 and the web tests). */
export const DEMO_FILES: FakeFilesTree = {
  root: '/Users/alex/talos-agent',
  roots: { work: '/Users/alex/Projects/atlas', daily: '/Users/alex/Projects/atlas/daily' },
  files: {
    'README.md':
      '# Atlas\n\nA small made-up project for the demo.\n\n## Run it\n\n```sh\npnpm install\npnpm dev\n```\n\n- Plans live in `docs/`\n- The app is in `apps/web`\n',
    'CHANGELOG.md': '# Changelog\n\n## 0.3.0\n\n- Stacked panes beside the chat\n- A Files pane\n',
    'package.json':
      '{\n  "name": "atlas",\n  "private": true,\n  "scripts": {\n    "dev": "vite",\n    "test": "vitest"\n  }\n}\n',
    'docs/plan.md': '# Plan\n\n1. Panes\n2. Files\n3. Pages\n',
    'docs/notes.txt': 'Plain notes.\nSecond line.\n',
    'apps/web/src/main.ts':
      "import { start } from './app'\n\nconst root = document.getElementById('root')\nif (root) start(root)\n",
    'apps/web/src/app.ts': "export function start(el: HTMLElement) {\n  el.textContent = 'Hello'\n}\n",
    'scripts/build.sh': '#!/bin/sh\nset -e\npnpm build\n',
    'assets/logo.png': { image: true },
    'reports/q3.pdf': { pdf: true },
    'reports/deck.pptx': { office: true },
    'reports/photos.zip': {
      zip: [
        { path: 'read me.txt', dir: false, size: 420, modified: '2026-11-02T08:15:00' },
        { path: 'photos/beach.jpg', dir: false, size: 2_400_000, modified: '2026-10-30T17:40:00' },
        { path: 'photos/garden/roses.jpg', dir: false, size: 1_900_000, modified: '2026-10-31T10:05:00' },
      ],
    },
    'assets/font.woff2': { binary: true },
    '.env': 'TOKEN=not-shown',
    '.git/config': '[core]',
    'node_modules/x/index.js': 'module.exports = 1',
  },
}

/** An approved `talos-app peer link` card: the fake Mac answers it with a pairing code. */
export const makesLinkCode = (card: CardT): boolean =>
  card.fields.some((f) => f.key === CLI_FIELD_KEY && /^talos-app peer link /m.test(f.value))

/** What the fake Mac says once an approved card has run. */
export function fakeDoneText(card: CardT, files: number): string {
  if (makesLinkCode(card)) return 'Pairing code created'
  const dialog = dialogOf(card)
  return dialog && askTakesFiles(dialog) ? questionSentText(files) : 'Done'
}
