import { defineEnvVars } from '@sveltejs/kit/env';

// Server-only settings, read when the app starts. Nothing here reaches the browser.
export const variables = defineEnvVars({
  NYX_CORE_URL: {
    description: 'Where the core answers. Only this server talks to it.',
    schema: (value) => value ?? '',
  },
  NYX_PUBLIC_URL: {
    description: "This web app's own address: an origin, https (http only for localhost, 127.0.0.1 or [::1]). The app takes its address from this and nothing else, and does not start without it.",
    schema: (value) => value,
  },
  NYX_DRAFT_SECRET: {
    description: 'A secret only this server has. Drafts kept on a device are filed under an HMAC of the person with it. Set it, so drafts survive a restart; when it is not set the server makes one when it starts.',
    schema: (value) => value ?? '',
  },
  NYX_REVIEWS: {
    description: 'Set to "off" to turn the Reviews screens off (the list, one review, the side list and tab, the count, the panel on Mine). Unset means on. Suggesting a change still works; owners then decide through Claude.',
    schema: (value) => value ?? '',
  },
  NYX_HISTORY: {
    description: 'Set to "on" to turn the History screens on (See older versions, /page/:id/history, Bring this version back). Unset, or anything but "on", is off: the page keeps its small History panel. Needs the core\'s version routes.',
    schema: (value) => value ?? '',
  },
  NYX_GRAPH: {
    description: 'Set to "off" to turn the Explore screens off (the page tree and the pages-and-links view, the side-list entry and the top-bar icon): both addresses are then a 404. Unset, or anything but "off", is on.',
    schema: (value) => value ?? '',
  },
  HOST: {
    description: 'The address the server listens on (read by the node adapter too).',
    schema: (value) => value,
  },
});
