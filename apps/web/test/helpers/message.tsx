import type { MessageT } from '@talos-app/protocol'
import type { ReactNode } from 'react'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'

/** One message of a chat with what it needs around it, and what stands below it. */
export const messageTree = (m: MessageT, client: TalosClient, meta = createMetaStore(), below?: ReactNode) => (
  <StorageProvider storage={createMemoryStorage()}>
    <ClientProvider client={client}>
      <MetaProvider store={meta}>
        <MessageView message={m} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />
        {below}
      </MetaProvider>
    </ClientProvider>
  </StorageProvider>
)
