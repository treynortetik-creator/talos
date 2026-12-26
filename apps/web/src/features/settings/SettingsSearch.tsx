// The search field on top of the Settings list. While it has words in it, the settings that match stand where the list was.
import { withoutMentions } from '@talos-app/protocol'
import { type ReactNode, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { useTalos } from '../../lib/client.ts'
import { Input } from '../../ui/index.ts'
import { searchBoxKeys } from '../../ui/keys.ts'
import { Link } from '../../ui/link.tsx'
import { prefillComposer } from '../composer/composerStore.ts'
import { showThread } from '../threads/showThread.ts'
import { useAgentName } from '../threads/useThreads.ts'
import { searchSettings, settingKey, settingPlace, settingsLink } from './settingsIndex.ts'
import { PHONE_QUERY, useMediaQuery } from './useMedia.ts'
import { useSettingsHere } from './useSettingsHere.ts'

export function SettingsSearch({ children }: { children: ReactNode }) {
  const nav = useNavigate()
  const agent = useAgentName()
  const phone = useMediaQuery(PHONE_QUERY)
  const { settings } = useSettingsHere()
  const thread = useTalos((s) => s.config?.default_thread ?? 'general')
  const [query, setQuery] = useState('')
  const words = query.trim()
  const found = useMemo(() => searchSettings(settings, query), [settings, query])
  const first = found[0]
  const ask = () => {
    prefillComposer(thread, `Can you help me with this in Talos: ${withoutMentions(words)}`, 'append')
    showThread(nav, thread)
  }
  return (
    <>
      <Input
        type="search"
        aria-label="Search settings"
        placeholder="Search settings"
        autoComplete="off"
        spellCheck={false}
        enterKeyHint="go"
        className="mb-3 shrink-0"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={searchBoxKeys({
          value: query,
          onClear: () => setQuery(''),
          onEnter: () => first && nav(settingsLink(first)),
        })}
      />
      <p role="status" className="sr-only">
        {words && found.length > 0 ? `${found.length} found` : ''}
      </p>
      {!words ? (
        children
      ) : first ? (
        <ul
          aria-label="Matching settings"
          className="m-0 flex shrink-0 list-none flex-col divide-y divide-line overflow-hidden rounded-card bg-surface p-1"
        >
          {found.map((e) => (
            <li key={settingKey(e)}>
              <Link
                to={settingsLink(e)}
                className="flex min-h-14 flex-col justify-center rounded-button px-4 py-2 text-base hover:bg-surface-2 md:min-h-11 md:px-3 md:text-sm"
              >
                {e.label}
                <span className="text-xs text-text-2">{settingPlace(e, phone)}</span>
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p role="status" className="m-0 px-3 text-sm text-text-2">
          No setting matches “{words}”, but you can{' '}
          <button type="button" onClick={ask} className="-my-3 py-3 text-accent-text underline">
            ask {agent}
          </button>
          .
        </p>
      )}
    </>
  )
}
