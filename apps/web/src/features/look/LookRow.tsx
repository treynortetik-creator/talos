// Settings > Appearance > Look: Amphora or Plain, on this device. Nothing to choose where there is no jar (a phone, a tablet).
import { Button } from '../../ui/index.ts'
import { hasJar, type Look, setLook, useLook } from './lookPref.ts'
import { LOOK_WORDS } from './words.ts'

const CHOICES: Array<{ id: Look; label: string }> = [
  { id: 'amphora', label: LOOK_WORDS.amphora },
  { id: 'plain', label: LOOK_WORDS.plain },
]

export function LookRow() {
  const look = useLook()
  if (!hasJar()) return null
  return (
    <>
      <h3 className="m-0 mt-2 text-base font-medium">{LOOK_WORDS.heading}</h3>
      <div id="mascot-look" role="radiogroup" aria-label={LOOK_WORDS.heading} className="flex gap-2">
        {CHOICES.map((c) => (
          <Button
            key={c.id}
            role="radio"
            aria-checked={look === c.id}
            variant={look === c.id ? 'primary' : 'outline'}
            onClick={() => setLook(c.id)}
          >
            {c.label}
          </Button>
        ))}
      </div>
      <p className="m-0 text-sm text-text-2">{LOOK_WORDS.hint}</p>
    </>
  )
}
