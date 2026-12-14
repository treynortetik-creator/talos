# Google Calendar

An Apps Script in your Google account watches the next 14 days of your default calendar (a calendar-update trigger plus a
5-minute timer) and sends:

| Item             | When                                           | Priority |
| ---------------- | ---------------------------------------------- | -------- |
| `gcal.invite`    | a new event you are invited to                 | high     |
| `gcal.changed`   | title, time, location or your response changed | normal   |
| `gcal.starting`  | starts within 15 minutes (once)                | high     |
| `gcal.cancelled` | an event or occurrence was cancelled           | low      |

Paste the script into a new Apps Script project. Next to **Services**, click **+**, choose **Google Calendar API**
and click **Add**. Choose `install`, then **Run** and **Allow**. The first run records state silently.
Signing uses Standard Webhooks over the exact bytes sent.

The script checks up to 80 events per scan. It saves the Calendar API ID for each recurring occurrence so it can
check whether a missing meeting was cancelled or moved beyond the scan. A cancellation carries no title because
the script stores none. The script trims saved state to stay under Google's 9 KB property limit.
