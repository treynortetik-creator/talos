import { usePrivateDetailsHidden } from '../lib/privateDetails.ts'

// The system draws a select's open menu outside the page, beyond its blur.
export function ThreadOption({ value, children, disabled }: { value: string; children: string; disabled?: boolean }) {
  const hidden = usePrivateDetailsHidden()
  return (
    <option
      value={value}
      disabled={disabled}
      label={hidden ? 'Thread' : undefined}
      aria-label={hidden ? children : undefined}
    >
      {children}
    </option>
  )
}
