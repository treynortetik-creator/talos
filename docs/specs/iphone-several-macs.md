# One iPhone, several Macs

One iPhone stays paired with all of the owner's Macs and moves between them without pairing again. With one Mac, only
**Add a Mac** in Settings is new.

## What the owner sees (with two or more Macs)

- **Chat header:** the Mac's name under the thread name, in the accent colour with a down arrow. A tap opens the list. The message box
  says "Message <Mac name>".
- **Your Macs** (a small native sheet, as tall as its rows): the open Mac is ticked, a tap on another opens it, **Add a Mac** opens the
  scanner. A swipe on a row gives **Remove** (one question, then it goes) and **Rename** (a plain box; the name is kept on the phone, and only that Mac's own page can read it).
- **Settings > Account & devices:** with one Mac one row, **Add a Mac**; with several, **Your Macs**.
- **Switch Mac:** a strip with one button at the top, drawn by the app, on every page that has no way to the list of its own: sign-in,
  setup (also after the Mac said No, a timeout or an expired code), the offline page, a page older than the list. The page is moved
  down by the strip's height, so it covers nothing. A sign-in page older than the list does not move down: with very large text the
  strip can lie on the top of its picture until the page is scrolled.
- **App icon:** a long press offers **Your Macs**.
- **Share sheet:** one plain line, "To: <Mac name>", above the preview: a share goes to the Mac that is open in Talos.
- **Lock Screen box:** one box per Mac, with the Mac's name beside "Talos". A tap opens that Mac, then the thread; no box the phone knows opens the list. Removing a Mac ends its box only. The switch in Settings covers the whole phone.
- **Notifications:** the title is the Mac's name, put there by the phone. A tap opens the Mac the notification came from, then its
  thread; if the phone cannot tell which Mac, it opens the list.

## Names

- The Mac puts its own name (its ComputerName, one line, at most 40 characters) into the setup link as `&name=`, percent-encoded, in the
  fragment, so no server sees it. Older apps and the web skip the part; a name that cannot be read is dropped and never fails a link.
- The phone cleans it again and keeps it in `RelayProfile.name`. The page of that Mac can read its own name (`macInfo`), a typed one too,
  to show it in the chat header; no other Mac's page can. It is only ever shown as text, never in a log, an
  error, a bug report or a bug picture (the picture blanks it).
- A pairing without a name shows "Mac". A second of the same name gets a number when it is added. A stored name never changes because
  another Mac is removed. Only the owner renames.

## Rules

- A Mac that is offline, and a switch to another, keep the pairing and everything saved for it.
- Remove clears that Mac's pairing, page data, keys and share token, nothing of any other Mac. Removing the open Mac opens no other:
  the list is shown. The Remove question says that the phone must also be removed on that Mac to stop its notifications.
- Scanning the same relay again replaces its own entry only. A scan that claims a stored Mac's id without its address or key is refused.
- Only a tap in the native sheet, or a scan, changes the open Mac. The page can ask for the sheet and for the open Mac's name; it is
  never told the list, the addresses or the keys. An older app shows no button at all (the page asks for the name first).
- The strip shows unless the page says that it has its own way to the list. A page says so only while the owner is signed in (the chat
  header and Settings lead there). The app waits 3 seconds for it after a load, and forgets it at every new load, when the page's
  process dies and after the Mac was unverified. A page that says nothing gets the strip. While the Mac cannot be confirmed the banner
  and the full-screen screens have their own Switch Mac, and the strip is away.
- A page that lies can keep the strip away, also after a restart (it lies again). It cannot touch the app icon's **Your Macs**, so it
  never locks the owner out.
- Each Mac is checked against its own key again on every switch, before its page loads.
- A notification replaces only an older one from the same Mac (the collapse id is made from the relay's own secret and id). Each
  notification is marked with the key id of the pairing whose key opened it; a removed Mac's mark is nobody's.
- The phone stays registered for notifications while any Mac is paired.

## Not done

- The strip and the app icon's **Your Macs** are untried on a real iPhone.
- Which Mac a notification is from is known only with "Show message text" on; with it off a tap opens the list.
- With "Show message text" off and two Macs, reading General no longer clears its notification (nobody can tell which Mac it is from).
- Notifications from every paired Mac at once, on a real iPhone, are unchecked.
- `RelayProfile.deviceId` filled in after the Mac confirms the phone.
- A laptop or desktop icon per Mac: the link does not say which, so every Mac gets the desktop icon.
- An Approve on an older notification is refused after a rename (its title no longer matches); approving in the app still works.
