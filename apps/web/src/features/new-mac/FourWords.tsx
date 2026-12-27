/** The four words that must be the same on the new Mac and on the device that answers. */
export function FourWords({ words }: { words: readonly string[] }) {
  return (
    <ol
      aria-label="The four words"
      className="m-0 grid w-full list-none grid-cols-2 gap-2 p-0 text-center font-display text-lg font-semibold"
    >
      {words.map((w) => (
        <li key={w} className="rounded-card bg-surface-2 px-2 py-3">
          {w}
        </li>
      ))}
    </ol>
  )
}
