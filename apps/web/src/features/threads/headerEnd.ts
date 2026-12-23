// Where the header of the screen in view ends, for the toast strip (ui/toast.tsx), as `--header-end` on the page's root. A header
// can be drawn after the notice (a screen whose code is still loading), be replaced by the next screen's, wrap, scroll away or be
// hidden by the keyboard, so it is watched for as long as a notice shows. 0 with no header, or one out of sight.

/** The header on show: that of a panel laid over the screen (a thread's search), else the screen's own. */
const headerOf = (main: HTMLElement | null) =>
  main?.querySelector('[aria-modal="true"] header') ?? main?.querySelector('header') ?? null

/** Starts measuring; returns the stop, which clears the property. */
export function watchHeaderEnd(): () => void {
  const main = document.getElementById('main')
  const root = document.documentElement.style
  let frame = 0
  let watched: Element | null = null
  const soon = () => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(measure)
  }
  const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(soon)
  const measure = () => {
    const header = headerOf(main)
    if (header !== watched) {
      if (watched) sizes?.unobserve(watched)
      if (header) sizes?.observe(header)
      watched = header
    }
    root.setProperty('--header-end', `${Math.max(0, header?.getBoundingClientRect().bottom ?? 0)}px`)
  }
  measure() // at once: the notice's first frame is already clear of the header
  const drawn = new MutationObserver(soon)
  if (main) drawn.observe(main, { childList: true, subtree: true })
  main?.addEventListener('scroll', soon, { capture: true, passive: true }) // capture: a screen may scroll inside #main
  return () => {
    cancelAnimationFrame(frame)
    drawn.disconnect()
    sizes?.disconnect()
    main?.removeEventListener('scroll', soon, { capture: true })
    root.removeProperty('--header-end')
  }
}
