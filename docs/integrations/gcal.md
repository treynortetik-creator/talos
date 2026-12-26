# Google Calendar

New connections no longer use a pasted script. To bring calendar events in, add a **Zapier**, **Make** or **n8n**
integration in **Settings, Integrations** and let that service sign in to Google:

1. Create the integration in the app. It shows a URL and an `Authorization` header.
2. In the service, start with its Google Calendar trigger (new, changed, cancelled or starting soon, one flow for each
   you want), then add its step that sends a web request (the app says which).
3. Send JSON with `title` (the event name and what happened), `summary` (time and place), `url` (a link to the event)
   and `priority`. Set `priority` to `high` or `normal`; without it the item lands under **Other** without an alert.
4. Add a second header, `Idempotency-Key`, and join these in it: the kind of notice (a word you type, such as `changed` or
   `starting`), then the event ID, the start time and the updated time from the trigger. Without it, a notice with the same
   text as one in the last 7 days is dropped, such as a meeting that moves back to its first room. The start time keeps each
   day of a repeating meeting apart. A fixed value drops every notice after the first for 7 days.

What the service reads passes through it on the way to your relay. For a work account, ask your IT team first.

## If you connected Google Calendar with a script

It keeps working, and there is nothing to change. If it ever stops, set up one of the services above, then run `uninstall` in
the script and disconnect the old connection. Do not keep both, or each event shows twice.
