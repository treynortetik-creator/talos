import { forwardRef } from 'react'
import { Link as RouterLink, NavLink as RouterNavLink } from 'react-router'

/**
 * The app's router links. WebKit (the Mac window) does not Tab to a plain
 * link unless the user has turned on "Press Tab to highlight each item", so
 * every link here carries tabIndex 0. It stays a real link: middle-click,
 * open in a new tab and the link's role are unchanged. A caller may pass its
 * own tabIndex (for a roving list that parks most links at -1).
 */
export const Link = forwardRef<HTMLAnchorElement, React.ComponentProps<typeof RouterLink>>(function Link(
  { tabIndex = 0, ...rest },
  ref,
) {
  return <RouterLink ref={ref} tabIndex={tabIndex} {...rest} />
})

export const NavLink = forwardRef<HTMLAnchorElement, React.ComponentProps<typeof RouterNavLink>>(function NavLink(
  { tabIndex = 0, ...rest },
  ref,
) {
  return <RouterNavLink ref={ref} tabIndex={tabIndex} {...rest} />
})
