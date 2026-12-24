# iPhone checklist

Run on a real iPhone (iOS 26, or the oldest version you want to support, at least iOS 18.4) against a deployed relay.
Automated tests cannot do any of this: WebKit on a computer has no Face ID, no lock screen and no microphone. Write the
date and result next to each line.

1. Open the enroll link in Safari. The page shows how to put Talos on the Home Screen, with the Share button where this
   iPhone has it; tap **Copy link**. The code is not used yet.
2. Follow the steps, open the app, tap **Paste link**. Face ID creates the passkey. The app and the Mac
   terminal show the same four words. Answer `y` at the Mac. "New device connected" appears in the app.
3. Turn on alerts with the button in Settings (never on load). The test notification arrives on the lock screen with no
   message text.
4. Lock the phone and have the agent reply. A push arrives; tapping it opens the right thread. A card push opens that card.
5. The badge number is what waits for you plus your unread messages, so it can be higher than the number on the bell.
6. (Archived 2026-11-19, voice notes removed: [archived/voice.md](archived/voice.md).) The composer has no microphone button and
   the app never asks for the microphone.
7. An agent voice reply plays inline, seeks, plays at 1.5x, through the loudspeaker and through AirPods.
8. (Archived 2026-11-19, live calls removed: [archived/voice.md](archived/voice.md).) There is no call button, in a thread or on /drive.
9. Airplane mode, send a message, switch it off: it is delivered once.
10. Switch the Mac off: the app shows the Mac-offline banner. Open a thread older than seven days: it says the history
    lives on your Mac.
11. Light and dark mode follow the system. The largest Dynamic Type size does not break the layouts.
12. A week later: pushes still arrive (the subscription did not lapse). Note the date here: \_\_\_\_
