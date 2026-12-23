// A drawn status mark (never a unicode glyph): ring = idle, half = working, solid = needs you, solid + ring = on a call,
// quarter = queued, off = a struck-out ring, cut off (the Mac or this device is offline). Always next to the status word; colour comes from the surrounding text colour.
export type DotShape = 'ring' | 'half' | 'solid' | 'live' | 'quarter' | 'off'

export function StatusDot({ shape, size = 10, className }: { shape: DotShape; size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 10 10"
      aria-hidden="true"
      className={`inline-block shrink-0 ${className ?? ''}`}
      fill="currentColor"
    >
      {shape === 'ring' && (
        <g fill="none" stroke="currentColor" strokeWidth=".65">
          {[0, 60, 120, 180, 240, 300].map((angle) => (
            <path
              key={angle}
              transform={`rotate(${angle} 5 5)`}
              d="M5 .55a4.45 4.45 0 0 1 3.85 2.23l-1.77 1.02a2.4 2.4 0 0 0-1.36-1.09l.24-.78.83.37"
            />
          ))}
        </g>
      )}
      {shape === 'solid' && <circle cx="5" cy="5" r="4" />}
      {shape === 'half' && (
        <>
          <circle cx="5" cy="5" r="3.75" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M5 1.25a3.75 3.75 0 0 1 0 7.5z" />
        </>
      )}
      {shape === 'quarter' && (
        <>
          <circle cx="5" cy="5" r="3.75" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M5 5V1.25A3.75 3.75 0 0 1 8.75 5z" />
        </>
      )}
      {shape === 'off' && (
        <g fill="none" stroke="currentColor" strokeWidth="1.25">
          <circle cx="5" cy="5" r="3.75" />
          <path d="M1.25 8.75l7.5-7.5" strokeLinecap="round" />
        </g>
      )}
      {shape === 'live' && (
        <>
          <circle cx="5" cy="5" r="2.25" />
          <circle cx="5" cy="5" r="4.25" fill="none" stroke="currentColor" strokeWidth="1" />
        </>
      )}
    </svg>
  )
}
