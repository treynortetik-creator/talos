let tried = false;

/**
 * While the person's time zone has never been set, the browser says its own, once per load, to our own route. Nothing else is sent.
 * A failure is silent and is not tried again in this tab. On success the page asks again, so every time reads in the right zone.
 */
export async function sendZoneOnce(zoneSet: boolean, then: () => unknown, fetchFn: typeof fetch = fetch): Promise<void> {
  if (zoneSet || tried) return;
  tried = true;
  try {
    const time_zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!time_zone) return;
    const res = await fetchFn('/zone', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ time_zone }), credentials: 'same-origin' });
    if (res.ok) await then();
  } catch {
    // silent
  }
}
