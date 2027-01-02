# Changelog

## 0.1.110

- **Mac app, one Settings:** Settings… always opens in the Talos window, also without a server or while you are signed out. The separate settings window is gone. With VoiceOver, Voice Control or a shared screen, Talos now asks you to confirm a switch that used to need that window.
- **Mac app:** with VoiceOver you can now reach the settings under This Mac, and “My agent now”, in the Talos window.

## 0.1.109

- **Listen** starts the moment you tap when the audio is ready, and then plays to the end without a break. While a chat is open, your Mac makes the audio of each new message as it arrives, and your phone or browser gets it ahead of time. That happens with the downloaded voice, or another one that costs nothing and is set up for it; a paid voice is used only when you tap. An older message starts within a moment, and a long one can have a short pause or two the first time. At most 30 MB an hour is fetched ahead, and what is already on your device plays even while your Mac is offline. Audio made for Listen is deleted after 12 hours; voice messages in a chat stay.
- **Shorter texts for your agent:** the texts for settings, themes, hands-free, meeting prep, social posts, ideas, the council, making a repository public, its three helpers and the morning brief are together less than half as long as before, so your agent reads less each time it uses them. Your agent no longer refuses a request only because it touches sensitive data, and it can post for you after you approve a card.
- **Your agent's browser:** its open tabs come back after it has closed itself to rest. Before, they could be lost every time once your Mac had gone off or the browser had crashed.
- **Your agent's browser:** an open “New Tab” page no longer makes your agent's first step there fail.
- **Schedules:** the page of a job that runs in a separate Claude session now says that, if it fails, you always hear it in the chat it posts to.
- **Schedules:** “Only the tools I list” doesn't work together with “With my live agent”. When you save such a job, the form now says so under the list of tools, and what to choose instead.
- **A request you answer in Claude** on another device no longer looks expired in Talos: its card closes at once, so a late tap can’t look like an answer, and then says “Answered in Claude” or “Refused in Claude”. And what your agent wrote to you together with that step now arrives at once.
- **A chat’s permissions changed in Claude:** the chat now says in one line what its agent may do from then on and how to change it back. **Permissions** in the chat’s menu keeps working and shows “Accept edits” when that is set.
- **How full a chat is:** right after compacting, a chat no longer shows a far too low number until the next answer.
- **Compact** now works in a chat right after you move it out of the terminal. Before, it said “Not started” until you sent a message.
- **/remote-control off**, typed just as Talos restarts, now says that it is off. Before, it said that the outcome was unknown.
- **“Sign in to …”** now also comes for tools with a space in their name. Tools you connect at claude.ai get no such card.
- **Hands-free** says “Waiting for permission” until you have allowed the microphone. Before, it already said “Microphone on” and “Listening”.
- **Files with a very long name:** the card shows the start and the end of the name, and **Expand** is no longer cut off.
- **Hands-free and long waits:** when your agent waits for something you asked out loud, such as a later time, your plan's limit or another agent's answer, what you always allow still needs a tap once it goes on.
- **Signing in to Claude from a card** works the first time. Before, the code you sent could get lost on a Mac, and no new card came.
- **Mac app, one Settings:** Settings… always opens in the Talos window, also without a server or while you are signed out. The separate settings window is gone. With VoiceOver, Voice Control or a shared screen, Talos now asks you to confirm a switch that used to need that window.
- **Mac app:** with VoiceOver you can now reach the settings under This Mac, and “My agent now”, in the Talos window.

## 0.1.108

- **Hands-free waits for long work:** after five quiet minutes you hear “Still working.” and it goes on waiting. Before, it ended. When the work stops without an answer, it tells you. Half an hour after you last spoke, it says so and ends, so the microphone never stays open for long.
- **Hands-free, long answers** are read a few sentences at a time. When something needs your OK, you hear it at the next break. If you cut in, “say that again” still knows the whole answer, and your agent gets only your new request.
- **Remote Control without the terminal:** type **/remote-control** in a chat to reach its agent from Claude on your other devices. It stays on after restarts and updates, and that chat no longer goes to sleep. Anyone signed in to your Claude account can use the chat from there, allow what it asks, and make it ask less. **/remote-control off** turns it off. If Talos already starts your main agent with it, it is on after the update. If you had turned it on in the terminal, type it once more after the chat has moved.
- **Hands-free and what you always allow:** emails, purchases and other actions you always allow now need a tap while your agent works on what you asked out loud, and for 15 minutes after you last spoke or that work ended. Cards there take your tap sooner.
- **“is working”** now shows under every message you send in a chat with its own agent, until the agent is done.
- **After a restart or an update**, no closed card such as “Make a file?” stays behind. Your agent asks again once it is back, if it still needs to.
- **Long file names and addresses** now break onto the next line. Before, one could make the whole chat scroll sideways.
- **“Sign in to …”** for a tool that needs it no longer comes again with every message you send your main agent when it runs without the terminal.
- **Schedules:** “Started.” after **Run now** goes away by itself after a few seconds.
- **Mac app:** Backspace no longer takes you back a page when you aren’t typing in a box.
- **A screen that stayed on “Loading…”** until you went somewhere else now opens. This could happen when a busy device fetched its code a moment late.
- **On Linux**, when you move your main agent out of the terminal, it now waits until the message box there is empty and nothing it started is still running. While only something it started is still running, your messages reach it as usual.

## 0.1.107

- **Your agent** panel: each chat shows only what its own agent is doing, and the panel is open only in the chats where you opened it.
- The **Compact** button under “This chat” is now in every chat whose agent can compact, on your computer and your phone. It is grayed out, with the reason, when it can’t run. The chat says while it compacts and, where Talos can tell, how it ended: how full the chat is now, or that there isn’t enough in it to compact yet.
- When a link that lets a device send to Talos is made or revoked with a command, by you or your agent, your main chat now says so.

## 0.1.106

- Turn on **Hands-free (try-out)** in Voice settings to talk with a chat out loud. It needs an OpenAI key and a browser, the Mac app or the newest iPhone app.

## 0.1.105

- **After an update or a restart**, a chat that was in the middle of its work goes on by itself more often. It asks you only when it can't be sure that repeating its last step is safe, such as sending an email. If its answer had already reached you, it isn't sent again. This helps from the update after this one.
- **Quicker updates:** when your Mac has room, Talos gets the next update ready ahead of time, so your agent can come back sooner after you choose **Update now**. This helps from the update after this one, too.
- **Your Claude plan lasts a little longer:** when your Mac or Talos starts again, your agent rarely goes back to what it has already dealt with, and approving a schedule or a setting no longer uses some of your plan just to say that it is done.
- **Dictating while the vase is on screen:** the chat now comes back at once, with your words in the message box. Before, some dictation apps filled the box while the vase went on covering it. And words a dictation app had just written were lost when a key followed at once.
- **Talos uses less power while nothing happens:** when nobody has touched the Mac for two minutes, the robot stands still for a moment between his small movements and plays them less often. He is as lively as before when you are back.
- **The robot** makes room for the buttons and switches in **Settings**, under **This Mac**.
- **Schedules that run a command:** in Talos on the Mac your agent runs on, you can now run, pause and resume them. **Next to run** counts them too, on every device.
- **Stop during an update:** if you tap **Stop** while Talos updates or restarts, a chat that was in the middle of its work no longer goes on with it afterwards.
- **Permissions** is in a chat's menu as soon as the chat runs. Before that, the menu says to send a message first.
- **Bypass all** in a chat: when your agent doesn't allow it, Talos says why and where to change it.
- **After a crash** on your Mac, the chat window comes back if it was open: in the same place, behind the app you are using.
- **When an update crashes at its start**, your Mac goes back to the version before after about half a minute instead of five. This helps from the update after this one.
- **Command palette (Cmd+K):** when it can't load on a bad connection, it now says so and offers **Try again**.
- **When your plan's limit is reached**, your main chat says so once instead of again and again.

**New Macs**

- **Protect Talos's own settings:** on a new Mac, your agent is kept from changing Talos's switches and schedules by itself. You can still ask it to: for a schedule, Talos asks you first. Your own files and projects are not affected. To turn it off, open Settings, This Mac, Agent; it counts after your agent's next restart. A Mac that already has Talos stays as it is until you turn it on there.
## 0.1.104

- **Replies start sooner**, even when a chat has been idle.
- **Pictures:** with a picture open, the Left and Right arrow keys go to the one before or after it in the chat, and on your phone a swipe does. In the Files list they go through the pictures there. Those and your pinned pictures now open in Talos, and Back closes them.
- **Terminal on your phone:** an arrow at the top left takes you back to your chat, also while the keyboard is up.
- **Send while a photo uploads:** press Send right away. Stay in the chat: your message goes by itself when the photo is ready, and **Cancel** stops that.
- **Permissions** in a running chat's menu, or in its settings on your phone, lets you choose how often your agent asks until the chat stops or restarts. Your main chat and chats that run in a terminal don't have it.
- **Search** shows your last five searches on this device until you clear them or sign out.
- **When Claude itself asks something** in a chat's terminal, the chat shows the question and its choices, with a button that opens the terminal. Once it is answered, the chat says so.
- **Short hints** show you Quote, drawing on a picture and Side chat the first time they could help. Each comes once, at most one a day.
- **Driving mode** reads replies only from your main chat unless you choose another on the driving screen.
- **After a crash** on your Mac, Talos reopens in the background, up to three times in ten minutes.
- **When something goes wrong**, more messages say what to do next, such as choosing a smaller file, and a button that can't help is no longer shown.
- **Safari and iPhone:** Talos opens blank less often, for example in a second tab.
- **Removing a device** also pauses the connections it set up. You can resume them in **Settings**, under **Account**. Connections from before this update keep running; you get a link to them when you remove a device.
- **Control page:** the page in your browser where you change your schedules now opens from Talos. On your Mac, open **Schedules** and choose **Control page** once. After that, bookmark the page that opens.
- **VoiceOver:** when you come back after a long time, a reply you already read on another device is not read out again.
- **iPhone widgets:** the Talos widget stays, and the widgets Today and Your list are gone; your lists stay in your chats. This part comes with the next iPhone app. The button **Put it on my Home Screen** under a list goes now.

**New Macs**

- **Moving to a new Mac:** saved attachments open again and your shortcuts come along. You see the next time of a schedule before you resume it, and Talos says early when there isn't enough room or when the copy needs a newer Talos.
- **Wi-Fi with its own login page**, as in a hotel: until you have signed in there, setup says that the internet is missing.

## 0.1.103

- **Less to load:** your phone fetches about a third less before your chat list shows, and later updates of the chat screen are much smaller.
- **Long chats** use less memory once you are back at the latest message, and an open chat where nothing happens uses less data.
- **"I'm driving":** tell your main agent, and it turns on Driving mode in Talos. To hear the replies, open the menu on your phone before you set off, tap the three dots, then Driving screen. Tell it you have arrived, and it turns it off.
- **Less waiting:** if you don't answer your agent's card for a password right away, it goes on with other work.
- **VoiceOver and keyboard:** VoiceOver reads each new reply as it arrives and no longer repeats every step your agent takes. Escape closes menus and puts you back where you were, and Tab no longer gets stuck in a list you are writing.
- **Large text:** with a bigger text size on a phone, messages, cards, Memory, Schedules, Settings and Help fit the screen better. Words no longer run out of buttons, and pages no longer slide sideways.
- **Bad connection:** when a part of Talos can't load, **Try again** works on iPhone and in Safari too. Settings, Add a thread and Thread settings offer it now, instead of saying there is a new version.
- **Many unread messages:** the sidebar shows **99+** in full, and the thread list on your phone shows it the same way.

**New Macs**

- **Smaller download:** the first setup downloads about 18 MB less.
- **Connecting a phone:** on the page **Use Talos on your phone**, you can close the page while your phone connects. Open it again, and it says whether your phone is connected. You can connect another one from there. While it connects, you see only the four words that matched.
- **No internet:** while Talos checks your Claude account, it says when the internet is missing. **Sign in again** comes only when you're online.
- **The question about your phone** waits until your agent has helped you with something and isn't asking you anything.
- **Setup closed while Talos starts:** open it again and press **Start again**. It no longer looks like something broke.

## 0.1.102

**New Macs**

- **Sooner in your chat:** without an invite, setup goes straight from the Claude sign-in to your chat, and Talos asks about your phone later. **Use Talos on your phone…** is in the Talos menu too.
- **It helps right away:** the first screen offers to write a message, plan your day or make a checklist. Getting to know your agent takes three questions instead of five.
- **Get started** says what your agent may do on its own. Tick **Ask me before changes** if you want to be asked first.
- **Signing in to Claude:** a sign-in that doesn't work says so right away, an account without a paid plan can be switched with **Use another Claude account**, and without internet setup keeps checking by itself.
- **Connecting a phone:** your Mac says your phone is connected only once it really is.

**Your agent**

- **"Is working" ends sooner** after your main agent's last answer, and that saves a little of your Claude plan.
- **Long answers** flow onto the screen instead of arriving in jumps, and use much less data.
- **Your Claude plan lasts a little longer:** your agent takes in less text around each message, and State Sweep and an overnight check with nothing to review no longer use it.
- **Always allow** no longer asks you again when your connection is slow, and on a weak connection your agent goes on working while its reply is on its way.
- **It remembers better:** your latest corrections are there again after a restart, notes are found by nickname or exact name, and corrections come first. When the notes hold nothing, your agent also looks in your chat messages, and it can search them between two dates.
- **Another chat's permissions:** ask your main chat to change how often another chat asks you. **Ask me** works at once; for **Auto** or **Bypass all** you tap Allow first. It lasts until that chat stops or restarts.
- **Folder rules:** a thread keeps its folder's rules after a restart.
- **When your Mac's disk is full**, your agent's answers still reach you, and Talos tells you once.

**Schedules**

- **Missed jobs:** Schedules tells you when a job was missed or a usage limit stopped it, and Heartbeat says when it saved an update without sending it.
- **Paused stays paused**, a repaired job from yesterday no longer uses up today's run, and a changed time starts the next time it comes.
- **Time zones:** "9 AM Pacific" stays at that moment when you travel with your Mac, and "tomorrow" means the day you meant when you wrote it.
- **After a crash**, a job no longer shows Running forever.

**Your phone and your Mac**

- **If your phone closes Talos** while you send, your words and files are still there, or the message went out.
- **Less data:** several pictures load as small previews, older files come back when you tap them, and your agent's browser stops sending pictures while you're away from it.
- **Search on your phone:** replies stay unread while Search covers the chat, and you can swipe right to close it. Turning your phone keeps your thread list and search words.
- **Less memory:** Talos's browser opens only when it is needed, and quiet chats go to sleep sooner on Macs with 8 or 16 GB.
- **Drag a file out of a chat:** in the Mac app, drag a file by its name from a message into Finder.
- **Archived threads** no longer count toward the 40. Your Mac needs this version too.
- **Linking another agent:** your agent can make a code even if a message came in from outside. You get a warning instead of a refusal.
- **Next iPhone app:** a tap on a notification or a Lock Screen row opens the right chat or asks which Mac you mean, one bad photo no longer loses the others, and a share that was cut off arrives only once when you share it again.
- **Help and the setup guides** are shorter and say what really happens, for example what stays after you remove Talos, and when **Bypass** still asks you.
- **Smaller repairs:** pasted quotes and dashes stay as they are in Quick Message, **Allow once** still counts when you tap it late, a declined private card stays declined, and a busy Mac no longer changes how your agent runs.

## 0.1.101

- **Back on your phone:** new messages now usually show up a second or two after your phone has signal, instead of 10 to 20. Your saved chats appear sooner, too.
- **Chats open faster**, and scrolling back through older messages is smoother.
- **Search** shows and opens messages saved on this device right away, while your Mac checks the full conversation.
- **Just type:** on a computer, you can start typing or paste text or a picture in an open chat without clicking the message box first.
- **Replies with several smaller files**, like a few screenshots, arrive sooner.
- **After an update**, you can see when your agent is ready to chat while your Mac finishes the last checks.
- **Less idle work:** Talos uses less of your Mac while it waits.
- **Chat commands** tell you where to go in Talos or when you need Claude Code itself, and `/status` shows what your agent is doing and how full the chat is. Chats that run in a terminal window stay as they were.
- **iPhone widgets** no longer stay empty when your Mac was asleep as you opened Talos. This part comes with the next iPhone app.
- **Approve on iPhone notifications:** Settings now says what to set on your iPhone so that it shows.
- **Your own server at Railway:** setup says exactly where to find the plan, the address and the code. If the server stops answering, Talos tells you to check your plan and payment. If you remove Talos from your Mac, it reminds you that the server keeps costing money.
- **Your server** stays steady when many large files arrive at once.
- **After a server backup is put back**, your phone and browser fetch what they missed by themselves. Your server needs this version too.
- **No internet on your Mac:** the window now says that your message waits on this Mac and goes out later.
- **A message left without an answer:** if your agent starts something for it that never ends, like a test website that stays on, your agent is asked again after 30 minutes, and then you are told.
- **Keep my Mac awake** also sets Talos to open when you log in. Talos gives clearer next steps for a lost Tailscale connection, a missed reminder, and a long wait for your usage limit.
- **Finished cards** open again to their text, details and files, and a blocked card tells you what to do next.
- **Clearer words** in about 30 places, for example what a forwarded bug report includes, when an update can interrupt work, and what "Always allow" covers.
- **Test notifications** say whether the test went out to the browser you are using.
- A model you choose by typing its name stays chosen after a restart. A link code for another agent that expires unused now sends you a message. Snoozing no longer pushes older settings out of your backups.

## 0.1.100

- **Updates finish sooner:** Talos now unpacks a new version before it offers it to you, and after you update, your agent answers again a few seconds earlier.
- **Less idle work:** Talos uses less of your Mac while it waits.
- **Your main chat** is now asked to stop after it has replied, so it should write fewer extra answers.

## 0.1.99

- **Side chat:** a throwaway chat for a quick question. Choose **Side chat** in a thread's menu, type and send: no name, no form. It has its own fresh context, so your main chat stays free of it. A day after its last message it's deleted from Talos on all your devices. **Keep** turns it into a normal chat. Side chats you already have stay.
- **Your agent can share by link:** ask it to share a page or a file, with a password if you like. A card shows what is shared, the password and when it ends. Tap **Share** and your agent gets the link to pass on. It can also turn its links off. **Always allow publishing** skips the card.
- **Share a file by link:** a PDF opens in the browser, and any other file, like Word or Excel, gets a small page with a Download button. You'll find **Share link** under files in a chat too, up to 10 MB. **Settings** lists all your links under **Shared by link**, which used to be called Shared pages.
- **How full a chat is:** the meter and the `/context` card now show the same number. Before, one of them could count against a window Claude doesn't use.
- **A tool that doesn't answer** no longer costs a chat about 30 seconds at every start, your main chat included. Talos leaves it out for an hour, tells you once, and tries it again.
- **Lists on an iPhone or iPad:** Return in a list no longer fills the message box with dashes.
- **Your own server at Railway** with one button: **Use Talos on your phone**, Railway, **Deploy on Railway**. You sign in and pick the plan, the code is filled in, and you paste the server's address into Talos.
- **After you restart your Mac**, a chat that was waiting for your OK or your answer says so too.
- **A question card** left open by a power cut now says right away that it has expired, instead of taking an answer that gets lost.
- An open Talos window or phone gets much less data while nothing changes, and writes far less to your disk.
- The server uses a newer version of the library that carries its connections.

## 0.1.96

- **What fills a chat:** type `/context`, or tap "See what's in it" under the meter, and a card shows what takes up the room: the conversation, tools, memory files and more.
- **A Mac that falls behind:** when your Mac has had an older version for a week, one line above the main chat on your phone and in the browser says so. "Not now" puts it away for a week.
- **About** on your phone says when Talos isn't open on your Mac.
- **The update window** says what's wrong when an update can't be installed: a full disk, a folder it can't write to, or a Talos that has to be moved first. A Talos too old to update itself offers the download.
- **Update Mac** on your phone comes back when your Mac tries a version again.
- **After a restart**, a chat that was waiting for your OK or your answer says so. The first try at this, in 0.1.95, gave the wrong reason when a card was open.

## 0.1.95

- **Terminal:** a new tab takes the keyboard right away. When an agent clicks a tab, your keyboard stays where you're typing.
- **After an update**, a chat that was waiting for your OK says exactly that.
- Your Mac sends much less while nothing changes: about 95 MB less a day in our measurement.
- **New Mac:** if you move from a Mac with an Apple chip to one with Intel, you can install Talos right over the copy that doesn't start there.

## 0.1.94

- **Pictures** you've seen before keep their place while a chat loads, so the text you're reading doesn't jump.
- After you restart your Mac, a chat that was simply idle no longer says "Stopped mid-turn".

## 0.1.93

- About 5,600 lines of leftover code are gone from the Mac app, the background program, the server and the agent's own tools. Nothing you see or use changes.
- Our own release checks no longer test the same iPhone parts twice.

## 0.1.92

- **Photos and files:** an agent looks at what you send to its own chat without asking first. It can't change those files, and other chats' files still need your OK.
- **Long chats** open about twice as fast.
- **Answer buttons** no longer go missing in a chat with an older card.
- **Update now** also works right after you switched automatic updates off, and **Install** on the Mac works after you tapped Update on the phone.
- **Memory:** a shared folder that was renamed or deleted no longer empties the whole page.
- `/model` and other commands wake a chat that went to sleep.
- **Reminders and deadlines:** "done by April 15" counts as open again and is announced.
- The Mac app does less while nobody uses it, and a phone downloads much less when it comes back.
- An update of a Mac set up by the app downloads about 63 MB less.
- Your own server keeps finding new versions, however many there are.
- The Mac's popup announces the real reply, and the header stays right after a rewind.
- **iPhone:** text files can be shared from Files.
- About ten smaller fixes in Permissions, Apple Notes, reports and schedules.

## 0.1.91

- **Terminal:** "Switch to typing" opens the terminal you were watching, not the main agent's.
- **Approval cards** show every word of a command. A calendar card says the time in its own time zone, with the original beside it.
- Going back a step while you connect an app no longer deletes a connection that works.
- An open **Memory** page follows your Mac: a note you make private or delete is gone within about 15 seconds.
- The Mac window takes much less memory, most of all after a while.
- Web links open from the Mac app, also those without the s in https.
- **Search** finds the right agent's name for each hit and remembers only what you really searched for.
- Under Docs you also find Word, Excel, PowerPoint and CSV files.
- One new Stripe subscription is told once, and a feed's corrected title doesn't come again.
- About a dozen smaller fixes in schedules, menus and bug reports.
- About 2,600 more leftover lines of code are gone. Nothing works differently.

## 0.1.90

- A message with a photo or file that you send again now reaches your agent with the file.
- A reminder you switched off or paused stays silent.
- **Setup** goes on by itself when the internet comes back, and no longer waits for a sign-in whose window you closed. **Start Talos** in the pairing window works.
- After you switched automatic updates off, **Update now** still installs the update that was waiting.
- Chrome logins can be brought along with six or more Chrome profiles.
- The scheduler's page asks before it drops a change you haven't saved.
- Two items with the same words in a list keep their own check marks.
- Right after an update, the header shows how full a chat really is.
- Talos's browser opens again by itself, also after a very quick update.
- About 4,500 leftover lines of code are gone. Nothing works differently.

## 0.1.89

- Sending stays quick in a chat where your agent posts a lot by itself.
- Several attachments arrive side by side, and a large file in one chat no longer holds up another.
- A phone downloads much less when it reconnects, scrolls back or follows an answer as it's written.
- When one photo of a message didn't get through, only that photo is sent again.
- Checking or playing a long video takes far less memory on your server.
- **Updates:** a message you just sent always holds the restart back, and a finished download isn't fetched twice. A server that updates by itself learns of a new version within the hour.
- **Tools** and your agent's commands are there as soon as a phone connects.
- If you take the password off a shared page, someone who still has the password form open gets to the page.
- **Keep nothing after delivery** also removes copies that an interrupted clean-up left on the server.

## 0.1.88

This version is about speed.

- Updates of the page download only what changed: about 0.4 MB instead of 3.4 MB. The first start loads about a third of what it did.
- A new Mac sets up Talos with a much smaller download.
- Long chats no longer redraw at every small update from your Mac.
- **Memory** opens without holding up your agents, also with thousands of notes.
- A phone keeps your last changes when it closes Talos, however much you have written.
- If you switched on the safety check before an agent's commands, it now takes a moment you don't notice. If the check itself can't start, the command is refused.
- A question about seeing your screen is never lost halfway.
- Talos's browser also opens again by itself when an update interrupts it while it's still opening.

## 0.1.87

- **A password for a shared page.** Under "Share link", switch on "Ask for a password", type one or let Talos make three easy words. You can change it or take it off later.
- **Point at something** takes a linked picture whole, and headlines keep their words.
- Talos's browser opens again by itself after an update, and says so while it restarts.

## 0.1.86

- **Point at something** no longer disturbs the page while it takes the picture, so parts of YouTube, GitHub and other lively pages arrive every time.
- A drawn button brings its word along, whatever stands behind it.

## 0.1.85

- **Hide private details** covers the terminal beside your chat too, until you press **Show the terminal**.
- **Point at something** works on pages that keep moving, such as YouTube, and brings the words of drawn buttons along.
- Talos's browser turns down requests for notifications, microphone, camera, location and nearby devices by itself, so that macOS doesn't ask you. It restarts once after this update.

## 0.1.84

- **Older versions** of a file or note you edited: look at one and bring it back. The text you have now is kept as a version too.
- If your agent changed the file while you were editing, **Keep mine** saves right away, and **Take the new version** drops your changes after asking once.
- The color samples for dark themes show the dark colors.

## 0.1.83

- Lists go on by themselves while you write: Return starts the next bullet, number or checkbox, and Return on an empty one ends the list. On a Mac, Tab indents.
- Lists, headings and checkboxes you sent look like what they are. Your agent and **Copy** get exactly what you typed.

## 0.1.82

- **Point at something** in Talos's browser: click or tap a part of a page, and a cut-out of it goes into your message, so you can ask about it. What you typed into the page's fields stays out.
- **Copy file** on your Mac puts the file itself on the clipboard: paste it into Slack, Mail or Finder. In a browser it works for pictures.

## 0.1.81
- Tap a file to see it before you send it. Tap the magnifying glass in a PDF to find words.
- A clock marks photos waiting for a connection. Before you switch servers, Talos warns you that unsent photos stay behind and shared pages stay public.
- After **Rewind chat**, your agent no longer answers the old message again. If macOS stops Talos the first time it opens, Talos reopens sooner.

## 0.1.80

- **Hide private details** (**Settings**, **Appearance**, or Cmd K): for when you share your screen. Names, previews, account details and notifications are covered on this device; the open conversation stays readable.
- A paste of more than 8,000 characters becomes a text file by itself; what you typed stays, and one press puts the words back if they fit.
- Send up to 30 files in one message, before it was 10. A server takes up to 300 files an hour now; the limit of 200 MB a day stays.

## 0.1.79

- If macOS stops Talos at its very first start, it opens again by itself.
- When Talos follows your device's light and dark setting, pick one color theme for light and another for dark (**Settings**, **Appearance**). The theme you have now stays for both until you pick.
- Pick cells in a table and copy them into a spreadsheet: drag with the mouse, or tap two opposite corners.
- After an update, your agent and its open threads learn new rules with your next message; before, only new threads did.
- An update that lacks room on the disk says how much it needs. A no is a no: after **Deny**, your agent doesn't ask for the same thing again.
- **Tidy up notes overnight** now also works on a Mac that was updated, not only on one newly set up.

## 0.1.78

- Correct a text file or a note right in the app: open it, press **Edit**, change it, save. If your agent changed it meanwhile, you choose which version stays. Your Mac keeps the last 20 versions for up to 90 days.
- **Keep my Mac awake** in **Settings** has a new choice, **Only while your agent works**: awake while your agent or one of its scripts works, and for one more hour. Nothing changes unless you pick it.

## 0.1.77

- When your Mac moves to another server, the words you haven't sent come along: they stand in the message box of the same thread, and nothing is sent by itself. Photos and files stay behind; Talos says so before you switch.
- The server no longer stands still for seconds when a device comes back after days away.

## 0.1.76

- When your Talos server is gone for good, Talos says so instead of "You're offline". On your Mac, **Use another server…** takes you to the right place; your messages, threads and schedules stay. Your phone tells you to do it on your Mac.
- The hint waits a few minutes, and your Mac first checks that your internet works.

## 0.1.75

- Choose **Share link** on a page or an attached web page so anyone with the link can see that version without signing in.
- A link ends after 30 days unless you pick 1 day, 7 days or **Never**. You can turn it off any time; deleting the chat ends it too.
- In **Settings** under **Share from other apps**, open **Shared pages** to copy a link or turn it off.

## 0.1.74

- Send photos and files without a connection: they wait on your device with your message and go by themselves when you are back online. You can remove them before that.
- Select words in a note, a text file or a PDF and choose **Ask about this**: the passage goes into your message, with the name of the document.
- A very long paste (over 32,000 characters) becomes a text file by itself. **Put back as text** undoes it.
- New and off at first: **Suggest my next message**, in **Settings** under **Appearance**. After an answer, a gray suggestion stands in the message box; tap it or press Tab to edit it, nothing is sent by itself. Each one reads the whole chat again and uses your plan.
- When a message fails to send, its words come back above anything you typed since.
- Your server tries to copy its data before each update and keeps the two latest copies. When there is too little space, or it would take too long, it starts without one and the log says so.

## 0.1.73

- If your server at Railway doesn’t start, Talos tries once more on the same server and tells you right away if it fails again.
- A new Mac with Apple silicon downloads about 150 MB less until Talos is ready. For an Intel Mac there is a download of its own, **Talos-Intel**.
- A notification opens the very card, and **Reply** in a browser opens the box to type in.
- When you answered a card, its alert and its line in the bell go away on your other devices too. Until your Mac has your answer they say “Waiting for your Mac to confirm.”
- In **Settings**, **Memory folders**, turn on **Tidy up notes overnight**: related notes get linked and outdated ones fixed. Your morning brief says what changed, also over a weekend, and how to undo it.
- Every agent gets the notes your message names, also in projects where you allow lookups and in ChatGPT, Gemini and Grok threads.
- **Rewind chat** also works in your main chat: your agent goes back to one of your messages and forgets what came after. Notes and files stay. Before that it names the other threads this touches.

## 0.1.72

- When your agent starts a thread, it can leave notes on the goal, where to find things, what’s done, and what to do first.
- A new agent gets its first task without waiting for you to send a message.
- The bell shows only what waits for you. New messages keep their number beside the thread.
- **Mark all read** stays at the bottom of the bell's list.
- Work mail setup now links to Claude’s connectors, and existing connections keep working.
- Your agent asks once about keeping your Mac awake when you save your first schedule, even after a restore.
- When your Mac checks and finds no file with that name, the question no longer says a file might be replaced.
- When a thread wakes up and one tool server doesn’t answer, you can still use the others.
- On a new Mac, setup skips a few downloads you don’t need to run Talos.
- When your Mac is idle, updates you start from your phone or Mac spend less time waiting to restart.

## 0.1.71

- In **Use Talos on your phone**, choose **This Mac** to connect through Tailscale. Personal use is free. Keep your Mac on and awake. You can turn off phone access on the same page.

## The Mac app says version 0.1.70

- The entries below, down to version 0.1.69, are new in this version.

## The first setup is shorter on an ordinary line

- Setup no longer loads about 800 MB for the search in your notes when your Mac's schedules could not be set up along the way. The page stood at 88 % for minutes then. That part comes later, by itself.
- Claude loads first and alone, so you can sign in sooner. The rest of Talos loads while you do.
- Claude is loaded once, not twice: about 120 MB instead of 240. Before, the page stood still during the second time.
- The download of Talos for a new Mac is about a quarter smaller: about 103 MB, not 133.
- When a removed Talos left its scheduler's settings on the Mac, or there is another one with no schedules that nothing runs, setup makes a new scheduler. Before, it left the old one alone, and no reminder came. A scheduler with schedules of your own, or one that still runs, stays as it is.
- When Claude's download arrives damaged, Talos loads the small file (about 120 MB) once more before it takes the big one (about 350 MB).

## Talos rests when you do

- The vase and the robot stand still while the Talos window is not in front, or when nobody has touched anything for two minutes. They go on at your first touch. This saves power.

## Every agent shows its plan

- ChatGPT, Gemini and Grok show their plan above the message box now too, as Claude does, when a job has three or more steps or takes longer than a few minutes. With ChatGPT it is the plan ChatGPT keeps for itself.

## One question, not two

- Before a delete your agent no longer asks with a card of its own when Talos asks anyway. You get one question.
- The "no" on your agent's cards is in plain words, such as "No, keep it". It never says "Kill" anymore.

## Stop means stop

- When you press Stop, your agent no longer wakes itself later for that work. The chat says so in one line. Your schedules stay.

## Four words you can see

- When you connect a window or a phone, the small window with the four words stands lower and further left. macOS's own notes at the top right no longer cover the fourth word.

## Buttons you can read on the iPhone

- With the next iPhone app, the buttons on "Can't confirm your Mac", and those on the strip that says your Mac isn't answering, have light words in light mode too. Before, some were black on dark grey.

## A server of your own

- When you set up a server without the code from your Mac, the link in the server's log now works for one day, not 30. After that, restart the server and it writes a new one. A code from your Mac still works for 30 days.

## The Mac app says version 0.1.69

- The entries below, down to version 0.1.68, are new in this version.

## The whole app without an invite

- Without an invite, your Mac now has the whole Talos app: threads, schedules, files, notes and Settings. If you had the small chat window, it becomes the whole app with this update, and your messages are in it.
- Settings has a new page, "Use Talos on your phone". It leads you step by step to a small server of your own, moves everything over, and shows the code for your phone. It takes an invite too.
- On that page, under Railway, your agent can set the server up for you. You sign in and pick the plan, about $5 a month; it does the rest and shows the code for your phone.
- When you join a server later, you press Connect this Mac once. You no longer compare four words for it.
- When something of Talos's own server on your Mac breaks, Talos puts it right by itself and your messages stay. If it can't, you get the small chat window, which says so and has a "Try again" button. Talos also tries again by itself every 15 minutes.
- After such a repair, or when your server was put back to an earlier copy, your threads, your projects and your agent's name are there again at once.
- After "Sign out", connecting again no longer hangs at "Still opening Talos storage…". What the last person had on this device is never shown to the next one.
- The small window with Connect this Mac has its button every time it opens.
- When Talos's own server has to take another address on your Mac, your agent no longer tells you of a new device, and Your devices shows this Mac once.
- What you typed in the small chat and didn't send moves along into the whole app. What you sent there shows there as itself.
- While Talos puts its server right, it no longer shows Connect this Mac when you don't have to press anything.
- Help, the first questions and the notes on your Mac no longer speak to you as if you only had the small chat window.

## The Mac app says version 0.1.68

- The entries below, down to version 0.1.66, are new in this version. Version 0.1.67 was not published on its own: its entries are new for you too.

## Fewer questions for your permission

- When your agent wants to ask you something with a card, it just asks. Before, Talos first asked whether it may use the card.
- On "Auto", a project makes and changes files in its own folder without asking. Before, a small website took a question for every page. Deleting, moving and sending still ask, and so do files that can run by themselves and anything outside that folder.
- Your agent no longer asks before it only looks at files, or at your schedules, threads, notes and Talos settings, on "Ask me" and on "Auto" alike. Names that sound like a password, a PIN or a key still ask, and so do web pages. A project still asks before it looks into your agent's own folder or that of another project or thread.
- When your agent only asks a program for its version, such as "make --version", there is no question on "Ask me" and "Auto", and elsewhere the card stays calm.
- To be asked for every file of a project again, choose "Ask me". "Behind the curtain" shows each of these steps, and why you weren't asked.
- When your agent makes or changes a project's list of what it installs and runs ("package.json"), the question is the same calm one each time and says what that file is. When the change names something that would run by itself during an install, the card warns you.
- Both need "Run my agent and threads without a window" to be on, in Talos on your Mac under Settings.

## You see your agent's plan

- When a job has three or more steps, or takes longer than a few minutes, your agent starts with its plan. It stands above the message box, in the main chat, in projects and in threads with Claude.
- Your agent can change the plan while it works. What is finished stays marked.
- When your agent stops with a plan still open, Talos reminds it once to put the plan right.
- In a thread, your agent no longer asks before it notes its plan. ChatGPT, Gemini and Grok don't show a plan yet.

## Smaller repairs

- "Starting a session for this thread" goes away as soon as your agent works. Before, it could stay there while the plan already stood at 2 of 4.
- When you write just as your agent finishes an answer, it can ask you for permission in its next answer too. Before, those questions never reached you and your agent said it couldn't do it. Stop works there again as well, and your message no longer gets lost if Talos restarts in that moment.
- When you quit Talos during the first setup, its downloads stop too. Before, they went on alone, and each new start added one more, so setup got slower and slower. The page now shows how much of Claude is loaded and about how long it still takes.
- When you press Stop in a project, your agent knows there too that you stopped it. Before, it said that a setting blocked it.
- When your agent was also reading a message in another thread as you pressed Stop, that thread now says that you stopped it before it answered.
- "Start a project" on the first screen only opens the form. Before, your agent also asked "What is it?" in the main chat, and that question stayed there.
- A web page your agent sends shows with its colors and pictures, also when they are in files of their own beside it. Before, it could come without any style.
- A question about a file that is already there says "Replaces", and names the folder it is in. Before, it said "Creates" and "somewhere in your home folder". In a project, a command is explained with the name of the project's folder.

## The Mac app says version 0.1.67

- The entries below, down to version 0.1.66, are new in this version.

## What you stopped stays stopped

- What you stopped stays stopped, also after an update or a restart. Before, your agent could start on the same message again after Talos restarted.
- When you press Stop while your agent waits for your permission, the card says that you stopped it.
- After such a Stop, your agent knows that you stopped it. Before, it could take the Stop for a no to its question and offer to try again.
- Talos no longer says that messages "may not have been answered" when they were answered after a restart. Without an invite, it now tells you in the chat when a message really got lost.

## Questions for your permission in plain words

- A question for your permission says what the call does more often. When every step only looks, it says "Only reads files." or names what is read. When a call does two things, it names both.
- When your agent asks to look at your schedules, threads, notes or Talos settings, the question says plainly that it only reads them.
- When Talos can't check a call, the question says "Talos can't check this one." and, under it, what your agent says about it.
- Without an invite, the small window's title says in plain words what your agent asks for. Before, it could show a tool's inner name.
- Your agent no longer says "Done" while its question still waits, or after you pressed Deny.
- A question about a new file is called "Make a file?". A look at the free space beside another step is named too, and nothing is said twice.

## Also new

- An agent you already had asks once whether your Mac should stay awake, when its next new schedule is saved and your Mac may go to sleep.
- In the chat without an invite, a block of code or text to copy stands in a box of its own, without the ``` marks.
- On a Mac without Apple's developer tools, your agent works on in threads and schedules too. Before, Apple's window "Install the command line developer tools?" could open in the middle of its work.
- After a change to a switch, "To undo" calls the switch what Settings calls it, such as "Keep my Mac awake while plugged in".

## The Mac app says version 0.1.66

- The entries below, down to version 0.1.65, are new in this version. Versions 0.1.63 to 0.1.65 were not published on their own: their entries are new for you too.

## Setting up a new Mac goes faster

- Setup takes about 5 to 10 minutes.
- You no longer drag Talos into Applications. Open the disk image and double-click Talos: it goes into your Applications folder by itself, opens there, and the disk image closes. Dragging still works. If this very version is in Applications already, that one opens. If an older Talos is there, it asks as before.
- If Talos can't move out of the disk image, for example because the Mac is full, it says why and closes. It no longer goes on with the setup from there.
- If Talos may not write to a folder, it names what does work: your Mac's other Applications folder, or an administrator.
- Talos and Claude now load at the same time, while you paste your invite and sign in to Claude. The sign-in opens as soon as Claude is there. One line says what is still loading, and your invite is used as soon as Talos is ready.
- If the internet drops, your Mac goes to sleep or you quit in the middle, setup goes on at the page where you were. Before, it stopped with "Setup stopped", and "Try again" stopped again.
- When the internet is gone, the page says so in one line, waits for it, and goes on by itself.
- The question whether Talos may update itself no longer lies over the setup page.
- After an invite that didn't work, you can continue without one at once.
- When Claude has confirmed your sign-in, Talos starts by itself. "Stop" beside "Starting…" ends that. If this Mac has recent Claude chats you could bring along, or takes over an agent from an old Mac, you still press Start.
- Your agent asks what to call it and what to take off your plate, and then offers one reminder that fits. The other three questions come after that. You can skip each of them or say "later", and it asks again on another day.
- When you talk about something else during the first questions, your agent goes with you and doesn't come back to them that day.
- Setup no longer ends with the question whether your Mac stays awake. Your agent asks it in the chat, after your first reminder is saved.
- The welcome page no longer asks how much your agent asks before it acts. It starts with Auto, which setup suggested before, and your agent tells you where to change it when it first asks you for something.
- The page for an invite is shorter: "Got an invite? Paste it. No? Continue." What an invite is stands behind a link.
- The setup window opens lower and further left, so macOS's three notes at the top right don't cover its headings and buttons.
- After you pressed Stop, setup doesn't start your agent by itself, also not when you open Talos again.
- During the first questions your agent adds nothing else in between, but for the one about keeping your Mac awake. It asks one question at a time, and waits for your answer about the reminder first.
- The buttons for your first reminder say "Save reminder" and "No thanks".

## Reminders without an invite

- If you set Talos up without an invite, your agent can now remind you and run schedules. A small Talos window on your Mac asks you first. Press "Save reminder" there ("Create job" for later ones), and the chat says when the first one comes. A yes in the chat isn't enough.
- When you add an invite later, these schedules stay on and nothing asks you again.
- Your agent now asks how you want to start there too. Before, that question never came without an invite.
- You can give your agent a name there. Before, it said that a server had to be updated first.
- When the chat isn't in front, your Mac tells you about a new message.
- If you chose how long chats and files are kept, that works there too. Before, nothing was deleted without an invite.

## Your agent's questions without an invite

- When your agent needs your permission for something, the small Talos window on your Mac asks you. Press "Allow" or "Don't allow". Before, nobody saw the question, and your agent stood still for an hour.
- That window shows everything that would run. If it doesn't all fit, it says "Scroll down: there is more." until you have seen the end.
- It first says in words what your agent wants to do, then exactly what would run.
- It shows what the page shows with an invite: what the call does and what to know about it, one line each.
- If something needs an approval that can't be shown without an invite, your agent tells you so in the chat at once, and says what works instead.

## The chat window without an invite

- While your agent works, the chat says "Talos is working…", with a Stop beside it. Before, you couldn't tell whether anything was happening.
- The chat stays at the newest message, also when the line about your agent's work comes and goes. Before, the next question could stay hidden below the edge. When you scroll up to read, it leaves you there.
- The buttons under a question no longer jump down when your agent has finished.
- Once your agent has a name, the chat uses it: at the top, over its messages and while it works.
- You can click a link in an answer, and it opens in your browser. A table looks like a table.
- A word between single stars is shown in italics, without the stars.
- To share a file, tell your agent its name and folder. When it makes a file for you, it says where the file is, and a click on it shows it in Finder. Before, both failed.
- When a schedule didn't work, the chat says to ask your agent. Before, it named a Schedules page that isn't there without an invite. Help opens the chat, too, and no longer asks for a server's address.

## On a company's network

- "Check for Updates" no longer waits about a minute when the network's proxy wants a password and a direct connection works. macOS shouldn't ask you for that password then; this has not been tried on a real company network yet.
- When the network stops the check for updates, Talos says how, and "Copy for your IT team" copies what to ask.
- When the network keeps your Mac from your Talos server, the Talos window on that Mac says so too, with the same button. Settings says it after half a minute, not after three.

## Repaired

- On a Mac without Apple's developer tools, a project thread starts. Before, it said "didn't start".
- An ordinary new file or change gets the ordinary question. When a question asks for more care, it says why in one line.
- In the Mac's own Settings window, Return presses the button you are on, such as a permission card. Before, only Space did.
- When a command has several lines, the question before it no longer describes only the first one. It says "Talos can't tell what this does." and shows all of it.
- When your agent changes a setting for you, it says so in plain words, such as "This Mac now stays awake while it's plugged in."

## The Mac app says version 0.1.65

- The entries below, down to version 0.1.64, are new in this version.

## Your first schedule on a new Mac

- On a Mac that Talos has just set up, you can make a schedule straight away. Before, Talos said that another timer runs your jobs, though it was its own. A Mac set up earlier is put right by this update, unless you use a timer or jobs of your own.
- The Schedules page no longer lists jobs that came with Talos and that you never used. Search still finds them. Before, they stood there as "On hold".
- Talos's own upkeep jobs stand under one closed line at the end of the Schedules page. The number of jobs above it counts yours.
- The card for a new schedule says what, when and where it posts. The rest is under Details. The button to refuse says "Don't make it".
- The card for a job that works by itself in the background shows all it will do, with a warning in plain words.
- On a phone, the buttons on a schedule card say what they do, like "Create job" and "Don't make it".
- When "Getting Talos ready" is done, the setup window comes to the front. The next page says that macOS may show three notes.

## Repaired

- A message or a list that begins with "5." shows a 5. Before, it showed a 1. The same goes for a reply that is still being written, for your agent's notes, and for text you copy.
- When nothing is going on, the Talos app writes much less to your Mac's disk and works less in the background.
- After a move, the line for Talos's own upkeep jobs opens by itself, because they come back paused like your own. Turn them on there.

## The Mac app says version 0.1.64

- The entries below, down to version 0.1.63, are new in this version.

## When your agent moves to a new Mac

- A schedule that is running on the old Mac at that moment is ended there. It gets a few seconds to finish. Before, it ran on to its end. On the old Mac it says "Interrupted" and why, not "Failed", and no red dot comes for it. The new Mac doesn't run it again. The window says that the schedules are off only when none is running anymore.
- "Remove Talos from this Mac" ends a running schedule in the same way.
- The browser that your agent used closes on the old Mac.
- After "Bring my agent back to this Mac", the Talos window has one button, "Connect this Mac". Before, you had to look for it in the menu bar. The four words to compare come at once, in four boxes, as in the small window. A link or code still works: press "Use a link or code instead".
- When a thread was cut off by the move, it asks you once whether to go on. Before, a second card could come from the other Mac.

## Very long threads scroll smoothly

- When you have read back through thousands of messages, scrolling no longer stutters, and older messages come in faster.

## Repaired

- A thread that runs in a terminal no longer asks you when your agent only notes that a message needs no answer.
- When you bring back a copy of your agent, setup names each project folder that goes outside your home folder, before you press.
- A copy with a thread that works at the top of the disk comes back. Before, the new Mac said that the copy was damaged.
- When an update is put off because the Mac is short of memory, your agent's browser opens again at once. Before, a schedule could find no browser for up to 30 minutes.

## The Mac app says version 0.1.63

- The entries below, down to version 0.1.62, are new in this version.

## Your project folders move to a new Mac too

- The card "A copy of my agent" in Settings, This Mac, Accounts has a new tick: "Take my project folders along", with how many there are and how large they are. These are the folders outside your agent's folder that your threads work in. The tick is on by itself, but for more than 2 GB. A folder on another drive, or one that iCloud has not downloaded, is only named: copy it yourself.
- Folders in Documents, on the Desktop and in Downloads come along too. macOS may ask whether Talos may read them, and only after you press. If you say no, that folder stays out, and the card says where to change it. The same happens on the new Mac.
- A project folder outside your home folder comes back to its old place if that place is on the new Mac. If not, it goes to "Talos projects" in your home folder. Your threads work there, and the last screen says so.
- On the new Mac each folder comes back to its old place. If a folder with that name is there already, Talos asks you first. Then it renames that one, with "old" and today's date, and the last screen says its new name. Nothing is deleted.
- When the card gets longer after you press something, it moves into view, so its buttons are no longer cut off.

## Setup checks your Claude sign-in for real

- Setup says "Ready" for Claude only after Claude's own server has answered with your sign-in. That uses nothing of your plan. If Talos can't tell, it says "Signed in, not checked", and you can sign in again right there.
- When your agent moves to a new Mac, this happens before the old Mac is disconnected. Until your sign-in is confirmed, Start Talos waits; "Go on anyway" is there if you want to skip that.

## Letting your agent ask less

- With VoiceOver on, Talos now says, and reads out, how to change this from your phone. macOS can't tell a press with VoiceOver from one that a program makes.
- In Settings, This Mac, Setup, saving the start command or importing one now takes your own press too, with this Mac's mouse or keyboard, once your agent is set up. So does taking over a running agent.

## Repaired

- When a thread did not start because of a setting, Talos tries it again by itself after an update. Before, it kept showing the old reason until you pressed Restart.

## Updates on a Mac that is short of memory

- Before an update installs, Talos looks at the free memory of your Mac. If less than a fifth is free, it first makes room: threads that are doing nothing go to sleep, the Talos browser closes for a while, and test runs left behind by ended threads stop. A thread that works, or waits for your answer, is left alone, and then the browser stays open too.
- If that is not enough, the update waits, and Talos tells you once. It tells you again when the update goes on. After a day it goes in anyway, at night while your agents rest; after two days, at any hour. When you press the button to install or to finish an update, it does not wait.

## The Mac app says version 0.1.62

- The entries below, down to version 0.1.61, are new in this version.

## Talos works on a company's network

- Talos now uses the proxy that is set by hand in your Mac's network settings: for joining a server, staying connected, setup and updates. It is also made to trust a certificate that your company put on your Mac, but nobody has tried that part on a real company Mac yet. If a download fails through that proxy, Talos tries once more without it. There is nothing to set in Talos. Gemini uses that proxy too when it can't connect directly. If your company adds its certificate to your Mac later, Talos notices and connects by itself.
- If the network still stops Talos, it says what is in the way and what to ask your IT team. "Copy for your IT team" copies the request. A proxy that comes from an automatic file, or that asks for a password, doesn't work yet; Talos says so.

## If a company rule stops Talos, it says which one

- On a company Mac, the rules your company set for Claude can stop Talos. Setup and Connection details now name the rule and say to ask your IT team. If a rule turns off the safety checks Talos needs, your agent waits, and starts by itself once the rule is gone. An agent that runs in the Terminal is not held back yet.
- The words about plans now name Team and Enterprise too.

## Lists you can tick

- Ask your agent for a list, such as what to pack for Friday. It stands in the thread, and you tick it there, on your phone or your computer. Your ticks stay when your agent adds something. A tick is only a mark: it starts nothing.
- Three widgets for the iPhone's Home Screen come with the next iPhone app: your list, how your agent is, and your day with its next schedules. You tick items there too. On a locked phone they show no words.

## Repaired

- A new agent has Talos's own skills from its first answer, such as the short interview that sets it up. Before, it could miss them and search your Mac for them. An agent you already have gets them by itself after this update.
- When your Mac slept past the end of a card that asks for permission, the card can now be asked again with one tap, and your agent hears that nobody answered. Before, it could hear that you had said no.
- When you compare the four words, long words no longer touch the edges of their boxes on your Mac.
- In Settings, This Mac, Permissions, letting your agent ask you less now takes your own press, with this Mac's mouse or keyboard. A click that a program makes changes nothing there.
- On your phone, the buttons of a card about a connected tool now say "connected tool" too, like the sentence above them.
- The card for making an empty file says it plainly: "Makes an empty file, unless it is already there."
- Buttons that get a program for you, such as the one for ChatGPT, say its size first.
- A message to Gemini that starts with "/" arrives as your message and is never taken for one of the program's own commands.
- The texts in Talos use American spelling, such as "color" and "canceled".

## The Mac app says version 0.1.61

- The entries below, down to version 0.1.60, are new in this version.

## Your agent back on a new Mac

- On a new Mac, press "I have a copy of my agent" on the first screen and choose the copy you made. Talos checks it and shows its date and what does not come back. Then you sign in to Claude, sign in with your passkey, and say yes on a phone or browser that is connected to your agent. No Terminal and no server settings are needed, and the new Mac's account may have another name.
- Your phones and browsers stay connected. The new Mac lists them with "Remove" next to each, and every device is told that your agent moved. An iPhone app that says "This is not your Mac" has to be connected again.
- The old Mac says where your agent went, in its window, in the menu bar and once as a notice. Your agent, its threads and its schedules stop there, also when that Mac was off during the move, and nothing is deleted. From there you can remove Talos from that Mac, or press "Bring my agent back to this Mac" and say yes on a connected device. If a Talos server runs on the old Mac, it stays on until you remove Talos there.
- If your threads used project folders outside your agent's folder that are not in the copy, the new Mac says so before you bring your agent back. Copy them yourself.
- Your schedules come back paused. Turn on the ones you want under Schedules; the switch in the list now also works for a paused schedule that runs a command or waits for an event. A schedule that was running while the copy was made shows as stopped and is not started again.
- If a folder you added to the copy can't come back, such as a hidden one, the last screen names it. It is still in your copy.
- If this Mac still has schedules, settings, messages, conversations or keys from an earlier Talos, setup says so, also after a normal uninstall. Press "Put the old ones aside and go on", and Talos puts them under a name with today's date and brings your agent back. Nothing is deleted, old keys and devices are not used anymore, and the last screen says where everything is. If an agent is already set up on this Mac, Talos says so and changes nothing.
- This works with copies made from this version on. For an older copy, use the steps in the text file beside it, or make a new copy first.

## A copy of your agent on a drive

- On your Mac, in Settings, This Mac, Accounts, "Make a copy…" saves your agent's notes and conversations, messages, schedules and settings to a drive you pick, and shows when you last did. Talos's own keys, saved keys and sign-ins stay out of it: on a new Mac you connect your phone, sign in and enter saved keys again.

## Setting up and removing Talos

- To take Talos off your Mac, choose "Remove Talos from this Mac" in Settings, This Mac, Setup. Your agent and its schedules stop and nothing starts by itself anymore; then you drag the app to the Trash. Your agent's folder, notes, messages and schedules stay unless you delete them. If you open Talos again, it asks once whether to turn your schedules on again. Until you say yes they stay off, and Schedules has a button, "Turn on".
- When you set up Talos, macOS should list its background part as Talos, also on a Mac that already has developer tools. Before, it could show a stranger's name.
- An API key on your Mac, or a setting that sends Claude through another provider, no longer stops the setup. Your agent and your schedules run on your Claude plan without it, and Settings, This Mac, Setup says so under Details.
- After an update, Talos counts the restart of its background part only when the new one is really there. If it isn't, Talos tries once more, and then tells you what to do.

## Threads go on after a crash

- When Talos, your agent or your Mac stops in the middle of a thread's work, the thread goes on by itself afterward, once. It looks first at what is already done.
- When Talos can't tell whether the last step finished, such as a message being sent, it doesn't try again. The thread says what you had asked for and what is unfinished, with a button "Go on".
- When a thread doesn't start, your next message tries again, once. Before, only Restart did. Where only Restart helps, the line above the message box says so.
- Helpers that your agent starts in a thread with its own folder now follow that folder's rules too, and the thread's own.

## Calmer cards for a look

- Before the first save in a project's history, your agent looks up which name and address it carries. The card now says that this only looks something up. Before, it said that Talos can't tell what it does.

## Repaired

- In Settings, This Mac, the keyboard now reaches every button on macOS 15 too, and on macOS 26 also when "Keyboard navigation" is off on your Mac. Tab goes to them in the order you see them, and Space or Return presses them. Before, Tab passed some buttons by.

## The Mac app says version 0.1.60

- The entries below, down to version 0.1.59, are new in this version.

## Six new color themes

- Settings, Appearance has six new color themes, each light and dark: Clear, with the strongest contrast, Villa, Ink, Rose, Olive and Night. Your other devices follow your choice.

## Projects ask you less

- A project reads its own thread, from your first message to it on, and keeps its own notes without asking you. For what is older, another thread, another folder or your agent's files it asks as before, and the card names the thread. A project you already have goes on asking before it reads its thread.
- Before a project saves a version of its work, the card shows which name and address go with it. When Talos can't tell, the card says so. If none are set, the project asks you once which ones to use. It doesn't take the address of your Claude sign-in by itself.
- When a folder can't be used for a new project, "Choose another folder" opens the choice again.
- The message box in a project says the project's name.

## Repaired

- The memory search switch from our own guide (`TALOS_RECALL_RERANK`) in your agent's settings no longer stops your threads from starting.
- When a thread doesn't start, the line above the message box says why and what to do, with a Restart button. Your waiting messages go out after the restart, and "Your message hasn't reached…" stands there once, not once for each message.
- After you connect your Mac, Settings shows This Mac also when a sheet was open at that moment. Before, it could stay away until you went to another window.
- When you connect a phone, your Mac tells you to look at the phone, no longer at the Talos window.
- When you choose which files come along into a new project, the list no longer moves when you remove a tick.
- "Your message hasn't reached…" goes away once the answer is there.
- A thread no longer says "Stuck · needs a restart" when none of your messages is waiting for it.
- After an update, the line about threads that restart later says that they also finish their background work first.
- The red dot, the other dots and the numbers in the menu stand out in every color theme. In light mode some were hard to see.
- When every part of Talos was in use on your Mac, it could stop asking for a password on a private card and stop showing an answer while it was being written. Both stay now.
- The buttons in the Talos popup react on every Mac.

## The Mac app says version 0.1.59

- The entries below, down to version 0.1.58, are new in this version.

## Memory: ask about a note

- An open note has a button, "Ask about this note". Choose a thread, and the note waits in its message box. You write your question and send it yourself.

## A new project gets its files

- When you make a thread a project, the files your agent names in its note can come along. They are listed under the note with their sizes, and you choose with a tick. Talos copies them into the project's folder; the originals stay where they are. Personal notes and Talos's own files are marked and never ticked for you. If a file can't be copied, nothing is moved and Talos tells you why.

## Setting up a new Mac downloads much less

- Talos needs over 1 GB less before your agent can answer. The part that finds notes by their meaning now comes by itself soon after the first answer, when your Mac is plugged in; until then your agent finds notes by their words. A large part that sorts search results better comes later, once your agent has about 50 notes. If you already have them, nothing changes.
- The first update after that is smaller too: it leaves out what your Mac does not need.

## The Mac's settings say it in plain words

- The Agent tab and the menu say your agent's own name, such as "Atlas is working".
- Setup says in one sentence where your agent runs. The technical lines are behind Details.

## Plainer words when your agent changes something

- When your agent changes a setting for you, the line in the chat is one short sentence, such as "Your agent is called Atlas now." Tap Undo under it to see how to go back.
- A note in Memory no longer ends with a pointer to Talos's own help files.
- When one agent asks to hand a task to another, quotes in the message look like normal quotes.

## Repaired

- When you connect your Mac and the words match, the Talos window goes on to your agent. Before, it could jump back to "Connect this device", and you had to press Continue again.
- When you choose "Make it in your home folder instead" for a new project, Talos says if a folder with that name is already there.
- Schedules names the right place for restarting your agent.
- In Settings, This Mac, the keyboard now reaches every button on macOS 26: Tab goes to them in the order you see them, and Space or Return presses them. On macOS 15, Tab still passes some buttons by. If you press Stop twice by mistake, your agent keeps running.
- When Claude asks whether your agent may work in a folder or use a new connected tool, the Talos popup comes again and you can answer there. With newer versions of Claude it never came, and the agent stood still.
- When Claude asks something that Talos can't show in a popup, "See what to do…" now opens your agent's screen, where you can answer.
- When Claude asks about several new connected tools at once, the thread says that it is waiting for you and where to answer. Before, it said nothing.

## The Mac app says version 0.1.58

- The entries below, down to version 0.1.57, are new in this version.

## Your threads start higher up

- The line under the name at the top of the thread list on your computer is gone, and so is the empty space around it. The phone's menu is a little tighter there too, and narrower, so you see more of the chat behind it. So is the panel about your agent on the right.

## Threads start on your message sooner

- When a thread is free or asleep, your message now reaches its agent right away, as it already does for your main agent. Before, the agent was first told that there was a message and had to fetch it. Shared pages, very long messages and messages sent while it works still take the old way, and so do threads with ChatGPT or Gemini.
- When you send a file to a thread that is asleep, your Mac wakes it while the file is still on its way.

## A message is not worked on twice

- If your Mac goes off in the middle of an answer and your agent's conversation cannot be found afterward, your main agent no longer starts on the same message a second time. Talos asks you instead whether it arrived.

## The buttons on a card stay as they are

- On a card that asks for permission, the orange button no longer changes from Allow to Deny, or back, a few seconds after the card came. While Talos works out what the request does, neither button is orange; you can already answer.

## A message Claude's safeguards stopped is no longer met with silence

- When Claude's safeguards stop a message and you choose to stay on the same model, the thread now says that your message was not answered and what you can do: write it differently, or send it again.

## Memory: see what your agent remembers

- Memory is now the first entry behind the three dots, on your phone and on your computer. It shows your agent's notes by people, projects, decisions and days. Tap one to read it; the notes it is linked to are below it.
- Search looks through all your notes. Graph shows them as dots with lines between them: tap a dot, then open the note. Zoom in to see more names; Show all brings the whole picture back.
- If you have connected Nyx, you find it at the bottom of Memory.

## Projects

- A project is a thread with a folder of its own. As soon as you have one, your thread list shows two groups, Agents and Projects. You can change the order inside each group. Without a project the list stays as it was.
- To start one, open a new thread and tap "Start a project thread". Give it a name; Talos makes a new folder in Documents, or you choose a folder you already have. If more than one agent is ready, you also choose who answers it.
- In a project's settings you decide whether it may look things up in your agent's memory. That is on from the start.
- A thread you already have can become a project: open its settings and tap "Make it a project". Your messages stay. Your agent writes a note about where things stand, you can change it, and the project starts with that note.

## A new start with your agent

- After setup, Talos asks how you want to start: set up your own agent, start a project, or both. Close it if you'd rather just write.
- Setting up your agent is now a short chat: five questions with answers to tap, or your own words. You can stop at any of them, and nothing you said is lost. At the end your agent shows what it knows now, and you can change it.
- "Set up my agent" in Settings uses the same questions, in your agent's own chat instead of a thread called Setup.

## Threads with ChatGPT and Gemini

- ChatGPT and Gemini can now answer threads, ChatGPT on your own ChatGPT plan and Gemini on your own Google account. Each can read and change the files in its thread's folder and look things up on the web.
- To set one up, open Settings, Other agents, and tap Sign in on its card. From then on, a new thread asks "Who answers?".
- For ChatGPT, your Mac gets the program it needs and opens the ChatGPT page, which you can open again from the card; on your phone you get a link and a code. When you cancel or sign out, the program goes away again.
- For Gemini, first get Google's own program, Antigravity, version 1.6 or newer, on your Mac. When you sign in, Google's page shows a code at the end; put it into the card.
- If ChatGPT needs something elsewhere on your Mac, it asks you with a card. Gemini asks you before each command, but it never reaches anything outside its folder, also after a yes. Put a file into the folder if Gemini should see it.
- When your limit is reached, the thread says so, and when it resets if that is known. If your sign-in ends, its threads say so and wait for you. Claude never answers in their place.
- Google may use what is written in Gemini's threads to improve its products, and people there may read it. The card says where to switch that off.
- Not possible yet with either: being your main agent, scheduled jobs in their threads, and your mail, calendar or other connected apps there. Who answers a thread can't be changed later; start a new thread instead.

## Connected apps under the extra lock

- The extra lock reads the arguments of connected apps more exactly.

## Folders with a space in their name

- Folders with a space in their name are checked like any other when the extra lock is on. A sign-in helper (`headersHelper`) in such a folder now works when you put its path in single quotes. The commands that setup prints can be copied as they are.

## "Let my agent use any app" stays off when you turn it off

- If you turn off "Let my agent use any app", it now stays off until you turn it on again in Settings on your Mac. If it was on, it stays on. If the file with your Mac's settings is damaged, it counts as off until the file is repaired.

## Choosing a shortcut on your Mac

- When you choose a new shortcut and press the keys of Talos's other shortcut, Talos now says that they are already in use. Before, the other shortcut opened.

## Your agent knows when it can't speak

- When spoken replies stop working, your agent now hears it at every reply that stays silent, so it can tell you or send you the audio another way. Before, only you were told, once.

## A new key stays when GitHub is busy

- If you paste a new GitHub key while GitHub has no time to check it, Talos now keeps the new key and tries again by itself. It tells you that the key is saved but not checked yet, and closing the setup no longer removes the connection. If GitHub refuses the key later, paste a key again. If GitHub refuses a new key right away, Talos goes back to your old one and tells you so.

## A problem report says when your picture was left off

- If you report a problem and your picture cannot be sent with it, Talos now tells you so. Before, it only said that your report was sent.

## Cancel no longer pretends to stop a work app

- When you turn a work app on or off, Cancel and closing now wait until the change is through, and you see it if the change did not work. Before, the app was turned on anyway after Cancel.

## A message that could not be sent is still there after a restart

- If you send a message, switch to another thread and the message cannot be sent, your words now wait in that thread, also after you close Talos. Before, closing Talos lost them.

## Many notes no longer hold up your messages

- If your agent has thousands of notes, your messages now go through while Talos reads the notes again. Before, they could wait a few seconds each time a note had changed.

## Your answer to a job card reaches the thread that asked

- When a thread asks for a scheduled job and you decline it or ask for changes, your answer now goes back to that thread. Before, it went to your main agent.

## Turn on a heartbeat without a test

- On a heartbeat's page, "Turn on anyway" now works without a test, as it already did in the test window. Talos warns you first. Before, the button on the page stayed gray.

## A Talos server on your own Mac is updated too

- If your Mac runs its own Talos server, an update now brings that server up to date and restarts it. If the new version does not start, your server goes back to the one before. Before, it always kept its old version.

## A damaged setting no longer keeps your agent from starting

- If the permission setting you chose in the chat can no longer be read, your agent now starts anyway. It asks you before it acts, and says so in the chat. Before, it did not start at all.

## One Settings on your Mac

- The settings of your Mac now stand in the Talos window, under Settings, This Mac: General, Agent, Accounts, Permissions and Setup. The search in Settings finds them too. "Mac Permissions & Startup" is gone from the menu; "Settings in a Separate Window…" opens the same settings by themselves, for example if you use VoiceOver.
- At the top of Agent you see what your agent is doing, with Start or Stop, and Restart. Stop asks once, and an agent that runs without a window then stays off until you start it again.
- The Tab key goes through Start, Stop and the other settings of your Mac in the order you see them. A setting you can't change right now says why.
- With large text or in a small window, Settings shows either the list or one page, with an arrow back to the list. So the settings of your Mac have room at every text size.
- The title bar of the Talos window is dark when Talos is dark.
- If you change "Keep it working when I quit Talos" while your agent is off, Start is gray and says beside it that Talos has to be quit and opened again first. Change it back and Start works at once.
- In the boxes you type in, such as the address of your Talos server, press Return to save. Closing the window no longer saves what you typed.

## An agent you stopped stays stopped

- When you stop your agent and then change whether it runs in a window, it now stays stopped until you start it again. Before, that change started it. The same goes for an agent that was not started when you opened Talos.
- If your agent is busy when you change whether it runs in a window, it moves once it has finished. Until then you can still stop it on your Mac: it ends at once and stays stopped until you start it again. Restart is off until it has moved.

## An agent you start again stays on

- If you used "Quit Talos and stop my agent" while your agent was waiting to move into a window, it now stays on after you open Talos again. Before, it was off again the next time you switched it to run without a window.
- "You stopped your agent" goes away by itself once your agent runs again. Before, it stayed until you pressed Dismiss.

## "Restart it if it stops by itself" now works for every agent

- When your agent runs without a window, Talos now follows this switch too. Before, it started such an agent again even with the switch off.

## The Mac app says version 0.1.57

- The entries below, down to version 0.1.56, are new in this version.

## Search in Settings

- Settings now has a search field at the top. Type what you want to change, such as "sound", "dark" or "sign out", tap what you find, and Talos takes you there and marks it for a moment. If nothing matches, you can ask your agent.

## Removing a phone also deletes its notification keys

- When you remove a phone from Talos, its notification address and keys are now deleted too. They were no longer used. Phones you removed earlier are cleaned up with this update. If a Talos box is still on the phone's Lock Screen, Talos keeps what it needs to close that box for up to 12 hours.

## Hands-free: one spoken answer is enough

- When you ask your agent for spoken answers, it no longer has to answer a second time after it already sent a spoken version.

## Saved keys no longer says your Mac is away while you sit at it

- In the Talos window on your Mac, Saved keys in Settings now says that Talos on this Mac isn't connected. Before, it said "Your Mac is away".

## The apps you know come first in Integrations

- When you add an app in Integrations, apps such as GitHub and Stripe now come first. Zapier, Make and n8n follow, and "Any app" is last. In those four, the boxes you can leave empty now wait behind "More options".

## Search finds a thread by its name

- Type "Garden" in the search above your threads, or on the Search page, and the thread Garden is the first thing you see. The messages that hold the word follow below it.

## Connection details says what to do

- In Settings, Connection details, the red and orange lines now say in plain words what is wrong and what to do about it. Before, some only said "Nobody can be alerted", "nearly full" or "not installed".

## New scheduled job: each choice says what it is

- When you press New in Schedules, each choice now has a short line under its name that says what it does, so you no longer have to guess what "Heartbeat" means.

## A failed job says why at the top

- When a scheduled job failed, its page now says why right under "Failed". Before, you had to scroll down to Recent runs.

## Threads say in plain words what they wait for

- When a thread on your Mac waits for you to sign in, or for an answer Talos could not put on a card, the line in the thread now says so in plain words, for example "This thread is waiting for you to sign in."

## The Mac app says version 0.1.56

- The entries below, down to version 0.1.54, are new in this version. Version 0.1.55 was never released; everything in it came with this one.

## A new Mac no longer needs Apple's developer tools

- You can now set up and use Talos on a Mac without them. Talos brings its own Python and downloads itself without git, so the app is about 60 MB bigger.
- Setup no longer opens Apple's window asking you to install them. If your agent needs git for something, it hears that git isn't installed.
- A Mac that already has Apple's tools works as before.

## A tidier menu on your phone

- On your phone, the bottom of the menu is now just a gear for Settings and three dots. Tap the dots for Schedules, the driving screen, Terminal and Browser. Archived is now a small icon with its number next to the moon.

## Settings is one click on your computer

- At the bottom of the thread list on your computer, Settings now opens right away. The three dots beside it open the rest: Schedules, Nyx, Thread files, Terminal and Report a bug. They all have plain line icons, and Nyx is an owl.

## Swipe a photo away

- On your phone, you can now close a photo by swiping it up or down. The X still works, and a photo you have zoomed in on moves with your finger and stays open.

## Swipe the side panels closed

- On your phone, you can now close the thread list by swiping it to the left, and "Your agent" by swiping it to the right.

## Search and new thread match the icons beside them

- At the top of the thread list, search and the + for a new thread are now plain line icons like the bell and the pencil, without the orange square. On a computer, the search in the narrow column of the folded thread list is one too.

## When your shell ends, the page says so

- When a shell you opened on your Mac ends, for example after you type "exit", the page now says "The shell ended." Before, it said that the agent's terminal had ended.

## Your agent is back online sooner

- When your Mac is slow with its files, Talos now shows your agent as online right after a restart. Before, it could show it as offline for ten seconds or more.

## The play button on a command works on your phone too

- In a chat with its own agent, the play button is now also there on your iPhone and in the browser. It opens a shell on your Mac, runs the command there and shows you what it says, and you can type on, for example a sign-in code. The Talos app must be open on your Mac.

## Videos from your agent that your iPhone can't play

- Your agent now hears before it sends a video that an iPhone can't play, and how to make one that plays; if one still won't play, "Ask for a copy" under it writes the message to your agent for you.

## Memory folders says when Talos found no notes

- Settings, Memory folders now tells you when Talos found no notes in the folders you picked, or when your Mac couldn't make its list of them. Before, everything looked normal and your notes just never came up.
- A folder you untick no longer leaves its notes in that list. A folder on a drive that was away when Talos started works again once the drive is back.

## A thread says when its repeating job stops

- When Talos puts a thread to sleep because your plan's limit is close, or restarts it because its settings changed, the thread now says that its repeating or scheduled job stopped and what to do. Before, the job stopped without a word.
- A mistake that could put a thread to sleep while its repeating job was still on is fixed.

## Help shows the easy way to Gmail and Google Calendar

- Help now says how to let your agent read Gmail and Google Calendar: connect them in your Claude account, with no other service in between. Zapier, Make and n8n are for when new mail or events should come in by themselves.

## You can read more of a thread's name

- With larger text on a phone, a thread's name in Edit no longer shrinks to its first letter. The name has its own line, and the gear and the arrows are below it.
- On a computer, the name of a thread with side threads now uses the empty space beside it in the sidebar. The "..." still comes when you point at the thread.

## Pasted commands stay as you pasted them

- In the Mac app, quotes, dashes and dots you paste into a card, a schedule, a thread's topic, the share box or a problem report no longer turn curly. Spell check and macOS text replacements are off in those boxes too, because macOS switches them together.

## Pressing Stop doesn't move the text

- When you press Stop, the text you are reading stays where it is. It also stays when the "Stopped" note goes away. Before, it jumped a little both times.

## Connected apps pick up again after an outage

- When GitHub, Jira or a news feed can't be reached for hours, Talos now keeps trying about once an hour and picks up again by itself. It tells you once. Before, it stopped for good until you turned the connection on again.

## A thread that can't start says so

- When a thread's agent can't start and Talos stops trying, the thread now says so and tells you where to press Restart. Before, it stayed silent.

## "The agent is back." only when it is

- After you restart your agent, Talos now says "The agent is back." only once the agent really runs. Before, it could say so while the agent was still starting.

## A command only you can run comes with a button

- When your agent needs you to run a command yourself, such as a sign-in, the Mac app now shows a play button on it that runs it in Terminal with one click. In a narrow Talos window, Terminal opens over the chat, and "Back to chat" brings the chat back.
- The play button now sits in one row with Copy. It used to hang over the lower edge of the block. The Wrap button now shows only where it does something: on a block with a line too long to fit, and never on a command with a play button.

## Nothing is missing after you come back to an earlier server

- When you come back to an earlier server, a chat you had opened there but not written in now also shows what you wrote on the other server. Before, those messages were missing.

## Macs without git update themselves

- If your Mac has no developer tools and Talos was set up by downloading it, it now updates itself like every other install: it checks the download, waits for a healthy start, and goes back if the new version does not come up. If you changed files inside Talos's own folder, it leaves them alone and does not update. When you install a new version yourself, your agent moves to it too, at the next quiet moment; until then the update window shows "Finish update".

## "Finish update" says what it waits for

- If you press "Finish update" while setup is open, the window now says that it waits for setup, and that it goes on when you finish setup or close it. Before, it said "Getting ready" for minutes.
- "Finish update" now also works when you closed setup before signing in to Claude. Before, it waited about five minutes for an agent that could not start yet, said it had failed and went back.

## You hear at once when your agent keeps stopping

- When your agent stops several times in a row, Talos says so in the chat right away, on your phone too, and says when it runs again. Before, the chat could stay silent while a question waited on your Mac.

## Your main agent starts on your message sooner

- When your main agent is free, your message now reaches it right away. Before, it was first told that there was a message and had to fetch it, so the answer took longer. Shared pages, very long messages, messages sent while it works and an agent that runs in a terminal still take the old way.

## The Mac app says version 0.1.54

- The entries below, down to version 0.1.53, are new in this version.

## The Talos window keeps a readable size

- On your Mac, you can no longer drag the Talos window so narrow that only one letter fits on a line.

## Going back to an earlier server offers the restart

- After "Go back to" an earlier server in Mac Permissions & Startup, Talos now offers "Restart your agent", which it needs to connect there. Before, it only offered Close.

## The update window says what happens to your threads

- When an update is ready, the window now says that threads without a terminal window stop and start again too. Before, it said that all threads keep working.

## Chats are in the right order after a move between servers

- After you move Talos to another server, a chat you had open before shows today's messages at the bottom right away. Before, they stood at the top until you scrolled up once.
- After you go back to an earlier server, your chats also show what was written on the other server in between.

## A job on hold says so before you press Run

- When you ask your agent to run a job that is on hold, you no longer get a Run card that can't work. Your agent tells you to open the job in Schedules and review the change.

## The line you are reading stays put

- When you read further up in a thread, your line stays where it is when you resize the window, turn your phone, open the keyboard or change the text size. The same goes when older messages or a picture come in above it.

## Reading far back stays quick

- When you scroll far back in a long thread, scrolling and typing no longer get slow.

## A new version you installed yourself is finished after a cut

- If Talos is cut off while it brings your agent up to date with a version you installed yourself, it puts the files back the next time it opens and then finishes. With automatic updates off, it then shows "Finish update" for you to press.
- Installing another version yourself after an update failed no longer leaves a mix of old and new files behind.

## Updates and starting say what is really wrong

- When an update can't install because this Mac isn't connected to your Talos server, Talos says so. It used to blame your agent, which was running fine.
- After a slow restart of your Mac, Talos no longer says it couldn't start your agent when the agent starts a moment later.
- If an update failed while the update window was closed, Check for Updates now shows that first, with the reason and Try again.
- Installing an update yourself, or pressing "Finish update", now also works when your agent doesn't start, so a new version can repair it. If your agent doesn't start with the new version either, it goes back to the old one, and Talos tells you what to do next.

## macOS names Talos during setup

- When you set up Talos on a Mac, the macOS notice about its background helper says "Talos" instead of the name of a person you don't know.

## The sign-in window no longer says Claude is signed out when it isn't

- On the Mac, the "Sign in to Claude" window always said that Claude was signed out, even right above "Claude is signed in." Now it says so only when it's true.

## Signing in no longer stops your agent mid-job

- If you finish a sign-in card while your agent is working again, it now finishes its job first and restarts afterwards. Before, it was stopped at once and did not go on. An agent that runs in a terminal is still stopped at once.

## A deleted thread is gone from all your devices

- When you delete a thread, its unsent draft, its cards and its Inbox items now disappear from every phone, browser and Mac too. A device that was off does it the next time it connects.

## Closing the pairing window keeps your phone connected

- If you close the pairing window on your Mac, or start again, while it shows the four words, a phone that was already connected stays connected. Before, it was told your computer said no and had to be connected again. "They don't match" still says no.

## Your agent no longer says Talos is closed when it isn't

- On a Mac where Talos can't run agents for single threads, your agent could say that the Talos app isn't running. It now says that the app is either closed or can't run them there (#1627).

## A schedule card in the bell says what the job does

- When a thread's agent asks for a schedule without giving a reason, the bell now shows what the job does instead of only where it runs (#2377).

## The Mac window no longer calls its own Mac offline

- Messages about files, search, the browser, added tools, Nyx, schedules and voice said "Your Mac is offline" while you were sitting at it. In the Mac window they now say that Talos on this Mac isn't connected. Your phone keeps its words (#1875).

## Plainer words when a thread asks about a folder

- When a thread's agent stops to ask whether to trust a folder, the line in the thread now says so in plain words, and where on your Mac to answer (#2483).

## A snoozed card stops saying it needs you

- The thread list and the number at the top of a thread no longer count a card you snoozed. The mark comes back when the card does (#2378).

## Paste a file you copied in Finder

- Copy one or more files in Finder and paste them into the message box: they are attached, as when you drag them in. Before, only the name was pasted. A folder can't be pasted; in the Mac app you can drag it in instead.

## The Mac app says version 0.1.53

- The entries below, down to version 0.1.52, are new in this version.

## A new app icon

- The icon is now only the robot's head on plain orange, so you can see its face at every size.
- It is the same on the iPhone, on the Mac, in the browser and on the launch screen.

## An update that is cut off is put back completely

- If your Mac loses power or its disk fills up in the middle of an update, Talos now puts all of its own files back to the version you had. Before, a mix of old and new could stay, and Try again could not repair it.

## The old undo copies are deleted

- After this update, Talos deletes once the copies of files that "Undo to here" saved in Talos's own folder. Nothing uses them any more, and they take up space. Files in your own folders are not touched.

## One line when you connect a device

- Connecting a device now leaves one line in your chat instead of two. A device that got in any other way is still announced.

## Setup stops offering a server you already joined

- Once your Mac is on a server, "Use Talos on your phone" shows two choices; "Join a server" is only there while you have none.

## An update no longer leaves a thread's background work lying

- An automatic update now also waits, for up to 3 minutes, for a thread that runs something in the background between two answers. If the update still stops that work, the thread wakes by itself, is told what was stopped and can start it again. The line in your main chat names the thread. A thread you parked or stopped stays that way.

## A sleeping thread answers sooner

- When you start typing into a thread that went to sleep, your Mac wakes it while you write. It costs nothing of your Claude plan.
- A message you send just as a thread falls asleep now wakes it. Before, it could wait until you wrote again.

## A broken tool server no longer slows every wake

- When a tool server does not connect, a sleeping thread now starts without it after one minute instead of two, and for the next hour starts without that wait. The agent is told those tools are missing. Talos tries them again sooner if you change their settings, sign in to a server or restart the thread.

## A long thread gets shorter while it sleeps

- When a very long thread has been quiet for a while, your agent sums up its memory of it before it sleeps, so your next message there doesn't have to read the whole conversation again. Your chat stays as it is. It is not done if you switched compacting off in Claude Code. Your main agent and threads where you set your own limit are left alone.

## Setup asks whether to keep your Mac awake

- At the end of setup on the Mac, Talos asks once: "Keep this Mac awake while it's plugged in?" A sleeping Mac can't answer you. You can change your answer in Mac Permissions & Startup, General. A Mac that is already set up isn't asked.

## Updates finish sooner

- After "Update now", Talos no longer waits for its own 30-second timer: it restarts as soon as the new version is ready, and says "updated" once your agent has been running well for 20 seconds.

## One broken side feature no longer keeps Talos offline

- If the saved list of a job's steps cannot be read, jobs with steps switch off and the rest of Talos starts as usual. Until then a card comes even for things you always allow.
- When an update is put back because the new version could not start, the Mac app's details and its log now say why.
- After an update was put back, Try again and Check for Updates now try that version once more. Automatic checks still wait a week.

## A dropped folder says why it doesn't fit

- When your Mac has less than 5 GB free, Talos now says that it keeps that much free, instead of only "not enough space". The message goes away with your next drop.

## "Didn't answer" goes away once it did

- When your agent answers after all, the "read your message but didn't answer" card finishes by itself, and Ask again never sends an answered message a second time.

## Your chats come along to another server

- When you move Talos to another server, you can scroll back to your old messages and files again. Before, the app stopped showing most of them, although your computer still had them. If you have already moved, this update brings them back where it can tell the old server's messages from the new one's; it cannot always.

## Approval cards say what they know, more simply

- A card that copies one file is titled "Copy a file?", and a copy or move keeps its own title when the AI's reading disagrees with your agent. The warnings and buttons are as before.
- The AI's reading now sets its sentence against your agent's words only when the command really does something else.
- A card that has been standing still no longer answers "Too quick".

## The iPhone app no longer waits for your Mac

- When you open Talos on your iPhone, it shows your chats right away and checks your Mac at the same time. Before, it could wait up to 10 seconds if your Mac was asleep.

## Talos opens faster on a weak connection

- The iPhone app no longer downloads the Talos logo again each time you open it, so your chats are there sooner.

## A scheduled job no longer stays on "running"

- If Talos stopped just as a job began, the job could say it was running for a day and Run now was refused. Talos now marks that run as failed when it is back, and you can run it again.

## A new scheduled job waits for its first time

- When you made a daily job for 9:00 at 10:00, it ran right away, though the card said tomorrow. Now its first run is tomorrow at 9:00.

## A long job in a thread is no longer called failed

- A job that worked for more than about 40 minutes in a thread with its own session was said to have run out of time, and could then be done twice. It now shows "Running long" for as long as the session works on it.

## Run now says what happens to a one-time job

- Run now on a one-time job says that it runs now instead of at its time, and not again.

## Undo to here is gone

- "Undo to here" was switched off in 0.1.44. It is now taken out of Talos, along with "Undos" in the Always allowed list. The copies it saved in Talos's own folder are deleted once, after the update.

## What the extra lock does not cover

- Help for "Extra lock on protected files" now also names a hook inside a project's skill or agent file. Your agent's own notes name the same three limits.

## Your agent knows Talos

- Ask your agent how something in Talos works, where a setting is or what to try when something fails: it now looks it up in the same Help you read, without asking for your permission first.

## The reminder about claims without evidence is gone

- Your agent no longer gets a note after it says something flatly without saying how it knows. An update removes that check, also when you had changed its line in your settings; the update shows you the old line and keeps a copy of the file.

## A new agent's own file is about you

- A new agent's `CLAUDE.md` holds only what you told it about yourself and about it. Talos's own rules are two short files that updates replace; your existing agent's `CLAUDE.md` is not changed.
- Setup no longer asks what your agent should never do. A scheduled job now says what it chose when it had to decide by itself.

## Your agent hears which helpers a restart stopped

- When your main agent is restarted while helpers are working for it, it is now told which ones were stopped, so it can start them again. Before, it went quiet. Nothing is said if you pressed Stop.

## Background helpers can ask you too

- When a helper working in the background needs your OK after your agent has finished answering, you now get the card. Before, the helper was refused. The card closes when you answer it or the helper ends, when you press Stop, at an update, or after about an hour.

## You read a thread's reply while it is being written

- A thread with its own session on the SDK now shows its reply as it grows, like your main chat. Before, it appeared only when it was finished. Threads that run in a terminal stay as before.
- A half-written reply no longer stays on the screen after the Mac's helper crashes, in any chat.

## "Run my morning brief now"

- Say it to your agent and you get a card: tap Run and the job runs once, as with Run now in Schedules. The card says if the planned run still comes. A job that is on hold stays on hold until you approve it.

## Your agent can search your chats

- Ask for something said long ago, such as a name you sent in October, and your agent can search the chat messages for it. An agent in a thread with its own session searches only that thread.

## Your agent goes on after the plan's limit

- When work stops at your plan's usage limit and the reset is less than a day away, Talos now goes on by itself a minute after the reset, and says so. The waiting wake-up is in your list of schedules, where you can cancel it. Turn off "Continue at the usage limit" if you don't want this. A thread you parked yourself stays parked.

## Your agent can use the Talos browser

- When the Talos browser is installed, your agent now has the tools to use it: open pages, read them, click and fill in forms. You don't connect anything. It shows as "browser" in your agent's Tools list, where you can switch it off or remove it. Threads that run in a terminal don't get it.

## Catching up uses less data

- When you open Talos or come back after a while, your Talos server now packs what it sends, as it already does for a thread's messages. After a night away this is less than half the data, which you notice on a slow connection (#435).

## Put a thread to sleep yourself

- "Let it sleep" in a thread's menu puts it under the moon, on all your devices. A new message wakes it, or you choose "Wake it up". An archived thread stays away until you bring it back; a sleeping one comes back by itself.
- The moon now holds the same threads on your phone and your Mac.

## Update your Mac from your phone

- When a new version is ready on your Mac, Settings, About on your phone says so, with the button "Update Mac". Your Mac waits until your agent has finished, updates, and your phone shows how it went. Until it starts you can cancel. If the new version doesn't start properly, your Mac goes back to the one before it by itself, and that version can then only be tried again on the Mac (#1672).

## Your chats are kept for good

- Your Mac now keeps your chats for good. Before, messages older than 90 days were deleted without a word. If you had set a number of days yourself, it stays.
- Want old messages deleted? Choose 30, 90 or 180 days or 1 year in Settings, under Privacy & sharing, Chats and attachments, "Keep chats on your Mac". Talos asks first, and nothing is deleted for an hour.
- Your agent remembers a thread you haven't used for a while. Claude deletes its own record of a conversation after 30 days, and every session Talos starts now tells it not to. If you also use Claude Code outside Talos, that can still delete those records; your messages in Talos stay.
- Your Mac keeps its copies of files your agent sent you as long as your chats.

## Talos no longer holds back near your plan limit

- Your thread agents now start and keep running until Claude itself says your limit is reached. Before, Talos stopped waking them at 80% of the five-hour limit or 85% of the week, and put them all to sleep at 95%.
- If you want that back, ask your agent to hold back near your plan limit. It works with the same numbers as before. The switch and the three percentage boxes are gone from Settings.
- If you had changed those numbers, holding back stays on for you until you ask your agent to turn it off. If you had switched it off, it stays off. Otherwise it is now off.

## Post a bug report on GitHub too

- After "Report a bug" has sent your report, you can press "Also post it on GitHub". It opens a new issue with your words and the versions already filled in: no screenshot, no logs, no messages. Anyone can read it there, you need a GitHub account, and nothing is posted until you press the last button yourself. The button shows only when your report stays on your own Talos server and computer.
- If setup stops, it now says to send its log to the person who gave you Talos.

## The Mac app before setup is finished

- "Open Talos", its "Start Talos" button and "Talos Help" now bring the setup window forward instead of an empty grey window or the Advanced settings. Quick message says "Finish setting up Talos first." with a button for it.
- Settings says once that Talos isn't set up yet, with a button that sets it up.
- Privacy & access says "Not allowed yet" unless macOS says you really said no, and the screen line shows once, in plain words.
- The "Checking" line while setup looks for your Claude sign-in now says what it checks, and the page stays still when the button appears. Setup also says that macOS may show a few notes, and that you don't have to do anything.
- Starting has one name everywhere: "Start Talos". The agent's card shows its technical lines only when something is wrong.
- "Report a bug" in setup says who to send the log to, and its main button shows the file.

## The Mac app says version 0.1.52

- The entries below, down to version 0.1.51, are new in this version.

## The Paste button for your invite link wakes up

- On the screen for your invite link, the Paste button no longer stays gray after you copy the link in another app and come back to Talos. While there is no text to paste, the button is not shown.

## Updates keep coming if one Mac breaks

- Every update is signed, and Talos installs only what is signed. Until now one single Mac could do that. Now a second one can too, so your Talos goes on getting updates by itself if the first Mac is ever lost.

## "Is working" ends sooner after an answer

- Your main agent no longer takes an extra step after each answer to confirm that it got your message.

## Your agent knows what a scheduled job posted

- When your morning brief posts a list in a thread, your agent now sees it with your next message, so "do the second one" works.

## "Compacting the conversation" shows while it happens

- While the conversation is being compacted, the working line says so, so a long pause no longer looks like a hang.

## Pages that load from the web get repaired

- When your agent publishes a page that tries to load a chart or font from the web, it is told they can't load there and puts them into the page, so you don't get a blank chart.

## A wrong field in a tool call is no longer ignored

- When your agent gets a field name wrong, for example a file under the wrong name, it is told that nothing was done and tries again, instead of saying a file was sent that never was.

## Your main agent goes on after a restart

- If an old card of yours is still open when Talos restarts in the middle of a job, your main agent now carries on with the job instead of stopping.

## Links to Talos's own pages in answers

- Your agent now knows it can link to Settings, a thread, Schedules, Files or Memory, so "turn that off in Settings" is one tap. On the lock screen a link shows only its words.

## No question about tokens after a break

- A chat you come back to after a long break no longer asks "Compact it before continuing?". Your agent reads the whole chat and answers.

## An update waits while your agent works

- Talos now sees when your agent is working, so an update waits up to three minutes instead of starting at once and cutting the work off.

## A message no longer cuts a file in half

- If you write while your agent runs one command after another, the first command is no longer moved to the background before the next one has used its result.

## Your agent starts with a short text

- What Talos tells your agent at the start is now a short page instead of a long one, and all of it arrives. Before, most of it was cut off.
- Your agent can take a password or key you write in the chat. The private card is still there if you prefer it.
- It gives big work to helpers, opens a thread only for a topic that lasts, asks everything it needs in one message and writes in plain words.
## A file that is too big says what to do

- In the Mac app, a file over the upload limit but under 500 MB now says "Put it in a folder and drop the folder here." A folder is copied straight from your disk and has no limit per file.

## Copy keeps the formatting

- Copying one of your agent's replies now keeps its headings, bold text, lists and links when you paste into Mail, Notes or Word. Chat apps that only take plain text still get the text as before.

## Back to the app after a minute

- When you open Talos on your phone after more than a minute away, a dead connection is replaced in a fraction of a second instead of a second and a half.

## A dead connection is replaced sooner

- If your phone lost its connection without telling anyone (leaving the Wi-Fi, say), the first message you send now gets a fresh connection in about two seconds instead of ten. A slow connection that is still working, or a big file that is still going up, is left alone.

## Your agent starts on a message sooner

- When you send a message, your agent now picks it up within a few milliseconds instead of up to a second later. Nothing else about how it answers changes.
## The words no longer wait for the voice

- When your agent gives a reply a spoken version, the words and their notification are there at once. Before, they could wait up to 20 seconds for the sound. The sound comes into the same message a moment later, without a second notification.
## Talos writes far less to your disk

- Talos keeps a record of what your threads used. It wrote the whole record again after every turn and every ten minutes, on a busy Mac about 20 GB a day, and text that was just coming in could stop for a moment. Now it only adds what is new. Your record so far is kept.
## Scheduled jobs start on time

- On a Mac, a job set for 9:00 now starts within seconds of 9:00. Before, a job that runs in the background could start up to five minutes late, and one that runs in a thread up to a minute late.
## No more false "waiting for you"

- A thread that is busy with a long job is no longer called stuck. Your messages wait until it is done.
- A thread that really is stuck is restarted by Talos itself. It keeps its conversation and gets your message.
- Only if that doesn't help do you hear of it, with a button "Restart" in the thread.
## A new thread names itself

- Tap + and an empty thread opens with the cursor in the message box. There is no form to fill in first. Your first message makes the thread and names it: first its first words, then, a few seconds later, a short name such as "Saturday in Denver". A name you typed yourself is never changed. The usual kinds of keys are left out of the name, and out of the request that makes it. A message with a password, a PIN, a code or a sign-in link in it names nothing: the thread stays "New thread" (#2497).
- If you leave a new thread without sending anything, no thread is made. Words you typed and did not send are there the next time you tap +. So is a first message whose thread wasn't made yet when the page reloaded or you switched to another Mac.
- Color, icon, topic and notifications are in the thread's settings, as before.
- In a new, still empty thread there is no "Save privately" yet: send your first message, then paste the key again. If a pasted key still waits above the box when you send that message, it is not kept, and Talos says so.

## Connecting your iPhone takes fewer taps

- On your iPhone, tap "Scan the code on your Mac", check the address and tap Connect. There is no "Done" or "Continue" after that: the four words appear, and you confirm them on your Mac as before.
- If a code expires or your Mac says no, the iPhone app now offers "Scan again" instead of asking you to paste a link (#1707).
## See which threads are working

- A thread that is working right now has three small dots on its icon, in the sidebar and in the phone's menu.

## The bell shows everything, and clears itself

- The bell now has two parts. "Needs you" holds what waits for your answer. "New" holds the threads with something new, each with the start of its last message. Tap a line to go there.
- What you open leaves "New". A question or a request stays until it is answered, has run out or was taken back.
- The number on the bell counts only what needs you. A small dot means there is something new.
- "Mark all read" now sits at the bottom of the bell. The small bells beside the threads are gone; the numbers stay.

## Quiet threads sleep under a moon

- Threads nobody has used for a week now sit under a small moon with their number. Tap it to see them.

## No more Inbox line

- The Inbox is gone from your lists. Your agent reads what comes in from connected apps and tells you in your main thread what matters. The whole list is in Settings, under Integrations, "What came in", and a notification still opens it.
- Talos's own notices now arrive in your main thread. If something is still written into the Inbox, the bell lists it.
- The number on the app icon no longer counts what came in from connected apps.

## One hello, with buttons

- After setup your agent greets you once, in your main chat: "Let's do one small thing now. What would help?", with the buttons "Write a message", "Plan my day" and "Make a checklist". It asks a short question or two and then does it. You can ignore the buttons and type. If you close the setup window on the Mac before the end, the greeting comes once your Mac or a phone is connected (#2508).
- The second "Welcome to Talos" page is gone, and the long setup questions no longer start by themselves. You find them in Settings, under My agent & threads, Agent, "Set up my agent".
- The greeting is there at once, also when Claude is signed out. If you have written to your agent before, or your agent is already set up, you don't get it.
- The card about turning on notifications waits until you have written your first message.
- The chat on a Mac without a Talos server shows your agent's short answers as buttons, and calls your agent Talos instead of Main.
- The setup kit is now 1.2.17-cli, so existing agents take this change.

## One press connects your Mac in setup

- When you set up Talos on a new Mac, you press "Connect this Mac" once and you're done. Before, you had to compare four words in two windows of the same Mac. If anything looks unusual, Talos still asks for the four words, and phones and other devices always do.

## Drop a whole folder on a thread

- In the Mac app you can now drop a folder on a thread. Talos shows its name and how many files it has, and asks first. Press "Give it to Talos" and the thread gets a copy, already named in your message. Your own folder stays as it is, and hidden files and key files stay out. Up to 2,000 files or 500 MB. On the phone and in a browser you still add the files themselves.

## Headphones out means silence

- When your headphones come out or disconnect while Talos reads a message aloud, it stops. Nothing goes on through the phone's speaker until you tap again.
- While Talos is open on the screen, a long message no longer stops between two parts when the iPhone cuts off the start of the next part.

## Connecting a phone has one name

- It is now "Connect a phone" on the Mac, in Settings and in Help, and what you open or paste is a "setup link". Before, it was also called pairing, adding and setting up (#2371).

## A card cut off by a restart still learns how it ended

- If your Mac restarts just as you approve something, the card says "This may not have reached your agent. Check before asking again." If your agent did get it and says how it went within a day, the card now shows that. Before, the warning stayed for good, even when the thing was done. Nothing is approved or sent a second time.

## Longer jobs keep their place

- When you ask for something that takes several steps, one line above the message box now says what the job is and how far it is: "2 of 4", "Waiting for you" when it needs your OK, or "Stopped" after you press Stop. Tap it to see the steps or to stop the job (#1688).
- If your Mac restarts in the middle, your agent carries on where it was. A finished step is never an OK: anything that sends, posts, pays or deletes still asks you each time.
- If a restart cut a step off in the middle, your agent asks you again before it sends anything in that step, even a kind you always allow. It may have gone out already, and the card says why it asks.

## An update that is cut short no longer leaves Talos broken

- If your Mac loses power in the middle of an update, Talos now sorts it out by itself after you log in again. If the new version doesn't come up, the old one comes back.
- The line in the chat about how an update ended is now sent again until it arrives. Before, it got lost when there was no connection right after the restart.

## macOS shows "Talos" instead of "bash"

- The notice that something was added to run in the background now names Talos. If you already have Talos, the notice comes once more, for its two background parts, this time with the right name.

## The Mac app says version 0.1.51

- The entries below, down to version 0.1.50, are new in this version.

## A card also warns about a linked file in more folders

- An approval card now warns about a linked file in more folders.

## An approval card no longer guesses a website

- A card no longer names a website for a command; the exact address is in Details.

## "Behind the curtain" names your agent's helpers

- When your main agent has helpers at work, the first line says how many and at what, for example "Working · 3 helpers: check the tests, write the text, look for pictures". Tap it to see each one, since when, and which are done.

## One tap on Listen is enough

- On the iPhone, a message sometimes did not start after Listen until you tapped Resume. When the phone stops the sound before it began, Talos now starts it again by itself.
- From your tap until you hear something, the button shows that the audio is being prepared. A tap meanwhile stops it.
- If it still cannot start, the button says Play, with one line that says so.

## The exact reason is one tap away again

- When something fails in a thread's settings, in Schedules or while connecting a device, Talos still says so in plain words, and "Show details" now holds the exact reason.
- Home and the bell say what a request does when Talos can tell for certain and there is nothing to warn about.
- Typing a letter after "/" finds every command by its name, "/context" shows the numbers again, and "Raw" in "Behind the curtain" stays on until you turn it off.
- "Make room" is called "Compact" again, in the "/" list and beside the chat, and a small line says what it does.

## One "Behind the curtain" in every thread

- "Behind the curtain" now shows at the top whether your agent is working and when it last did something, for example "Working · last step 4 min ago". On a computer it is in the thread's "..." menu, on a phone on the thread's page.
- The two buttons "Chat" and "Raw feed" above the chat are gone. The raw form is a switch inside "Behind the curtain".

## Plain words on Home, the bell and errors

- Home and the bell no longer show commands or error text from the computer. Open the card to see what it is about. A card with a warning shows that warning there too.
- When connecting a device or uploading a file fails, Talos now says so in plain words.

## Plainer notices from your computer

- When the agent stops, a message is refused, a device is removed or a job does not start, Talos now says so in everyday words, without commands, error codes or ids.

## A shorter "/" menu, in plain words

- Typing "/" now lists five everyday choices under plain names, plus your own skills and commands. Type a letter to find any other command by its name.

## Plain words in Connection details, Settings and Schedules

- These screens now say in everyday words what happened. Versions, ids, file paths and error text are no longer in the open view.

## A nearly full server clears old copies first

- When your Talos server is nearly full, it now first deletes old copies of its database that it no longer needs. The newest one and the one from before the last update stay. Messages, and files that have not expired, are not touched. Only if that is not enough do you get the notification, and Connection details now says what to do about it (#2327).

## Your own safety checks and an old agent folder

- When Talos moves an old agent folder to its new layout, your own checks (hooks) move with it if their file clearly needs nothing around it. If not, Talos moves nothing, names the check and says what to do, so expect it to stop more often than you might think necessary. Before, some checks stopped working and nothing said so (#2268).
- What this does not look at: hooks written inside agent or skill files or in .mcp.json, helper commands for keys or for the second status line, and a file of yours that has the same name as one of Talos's. It can also miss a script outside your agent folder that calls into it, or scripts that call scripts more than two deep.
- A folder that was moved earlier is not repaired by itself. Ask your agent to point your old hook commands at the custom folder.

## A job missed while your Mac was off for days is reported

- When your Mac comes back after days off, Talos now tells you which jobs were missed in the last week. Before, it looked back only two days, so a weekly or one-time job could be missed without a word. Older misses come together in one line in your main chat, once (#2244).

## Updating an old agent folder adds the safety checks it never had

- Updating an agent folder from an old Talos, or one copied from another Mac, now adds every Talos safety check it is missing, such as the one that keeps your never / ask / allow rules. Before, Talos said you had removed them and left them out for good. If you did remove one yourself, it comes back in this one case. The update says which ones it added: in Terminal, or in the update log when the Mac app updates itself (#2267).
- A folder that an earlier update already marked as up to date is not repaired by itself. To repair it, open the hidden file `.talos-version` in your agent folder (in Finder, Command-Shift-Period shows hidden files), delete the line that starts with `version=`, save, then run `talos update --agent <your agent folder>` in Terminal.

## A message passed on to your main agent isn't sent twice after a restart

- When you choose "Have Main take it" and Talos restarts at that very moment, it can't tell whether your main agent got the message. Before, it sent the message again by itself. Now a line in the chat names the message and asks you to tell your agent again if nothing happens (#722).

## Putting back your agent's settings really puts them back

- If your agent's settings were damaged, `talos restore .claude/settings.json` could say "restored" and leave the same damaged file in place. Now it goes back to an earlier copy. If there is none, it says that nothing was restored (#2461).

## Setup no longer waits for a speed test

- Setting up Talos on a new Mac is minutes shorter. A speed test of the memory search used to run while setup showed no progress. It now runs once in the background when your agent already works, and not while your Mac is on battery. Search works in the meantime. An agent that was already tested isn't tested again (#2511).
## A larger photo upload can survive a short network cut

- If your connection drops for up to about 25 seconds part way through uploading a larger photo or file, Talos can now send it again by itself, once. Before, it often said "Couldn't upload: no answer" even though the network was back, and you had to tap Retry (#2472).

## The file filter looks in folders you haven't opened

- The filter in Thread files now also finds files and folders inside folders you haven't opened. It looks in up to 100 folders by itself, and says so if it didn't get to all of them. If the thread uses your whole home folder, it stays with the folders you opened, so your Mac doesn't start asking for access to your other folders (#2385).

## No false "didn't answer" in a terminal thread while its work runs

- When you ask a thread that runs in a terminal window for something that takes a while, like a build, you no longer get "read your message but didn't answer" or "has been quiet for 5 minutes and isn't doing anything" while it runs. After 30 minutes without an answer, one quiet line says "Still working on this; no answer yet." If the work ends and no answer comes, you are told as before. This works in threads that use your agent's own folder. A terminal thread with a different folder can still show the message too early (#2484).

## Thread names stay readable at larger text

- With larger text on a phone, a thread's name in the Threads list could shrink to its first letter while your agent was working there. Now "Working…" moves to the line below when both don't fit, so you can read the name. At normal text size nothing changes (#2368).

## Plain words after a question ran out

- When the card for a question from Claude runs out without an answer, the line in the thread now says what is asked, for example "This thread is waiting for you: should it trust this folder?", and where on your Mac to answer (#2483).

## You hear it when your agent can't start

- When your agent can't start, or stops for good, your Mac sends one line to your phone. If that line can't go out, for example because the Mac has just started and isn't online yet, the Mac now sends it again until it's through or your agent runs. Before, it tried once, and your agent could be stopped for days without you knowing (#2090).

## A PDF opens in its own window on the Mac

- In the Mac app, "Open in new tab" on a PDF now opens it in its own window, and your chat stays where it was. Before, the PDF took the place of the chat (#1437).

## Old copies on your server no longer block an update

- Before some updates, your Talos server saves a copy of its data. When its storage was fairly full, the older copies could leave no room for the next one, and the server didn't start again. Now it deletes the oldest copies first, only as many as needed, and always keeps the newest good one (#2399).

## A waiting card comes back after a server backup is put back

- If your server is put back to an earlier backup, a card that still waits for you is sent again as soon as your Mac reconnects, so you can answer it. Before, a tap failed with "unknown card". A card you answered, or that ran out, is not sent again (#2225).

## A removed phone stays out after a server backup is put back

- If you remove a phone and your server is later put back to a backup from before that, your Mac now removes the phone there again before it sends anything new. Before, whoever had the phone could read your new messages. If the server doesn't take the removal, your Mac stays disconnected and keeps trying (#2222).

## A tap on a card that comes too soon says so

- A card takes no tap for about half a second after it appears or moves, so you never answer something you haven't read. Such a tap used to be dropped without a word. Now a line says "Too quick, so nothing was sent. Press again." (#1769).

## A card that comes back keeps what you typed

- If your Mac hands an answer back, the text you edited or typed is still on the card while it is on the screen. Before, the card came back with the original text, and pressing "Send" again would have sent that. "No thanks" on a card that asks for a password can then also be pressed again (#2279).

## A permission question that ran out can be asked again

- When nobody answers a permission card for about an hour, the card can now have an "Ask again" button. Tap it and your agent is told to ask once more, on a new card. The tap itself allows nothing, and the old card stays closed. Forms, helper agents and threads in a terminal window don't have the button (#1442).
## The reply stays in view with another question open

- When two questions are open and you answer one, the thread now goes to its end and stays there while the reply comes in. Before, a long reply could end up below the screen and already count as read. If you are about to press a button and something new comes in below it, the button still stays where it is: the down arrow now shows how many messages are new, and they stay unread until you get to them (#2416).

## A deleted thread no longer turns up in search

- When you delete a thread, its messages now also go from the copy your phone, browser or Mac app keeps. Before, search could still show them while your Mac was off or asleep. A device that was off when you deleted the thread clears them the next time it connects (#2247).

## A thread says when its saved conversation is gone

- Claude Code deletes conversations that have not been used for a while (30 days by default). A thread that runs in the background can now tell you when this happened to it: a new conversation started, and the agent does not remember the earlier messages. Before, it started over without a word. It can still stay quiet if the conversation was deleted while the thread ran in a terminal, or before this update (#2178).

## See which paragraph is being read aloud

- While Talos reads a reply aloud, the paragraph being read now has a soft warm background, and the page moves along with it. A thread that was at its end goes back there when the reading is over, or at once when a new reply comes in. Scroll, and the page stays where you put it; pause and press Resume, and it moves along again. Your Mac needs this version too: with an older one you hear the reply as before, without the mark (#2502).

## Two alerts no longer give up after five minutes

- If your phone can't be reached for a while, Talos now keeps trying to send you the summary after quiet hours, until it arrives or nothing in it is waiting any more. The reminder that a card expires soon is tried until the card is over. Before, both gave up after five tries. Each still comes as one alert (#2425).

## A new job no longer says "Missed" right away

- When you make a job in the afternoon for 9:00 every morning, Schedules no longer shows it as missed that same day. Its first run is the next morning (#2246).

## A burst of mail is no longer dropped

- A job that starts when an email arrives looked at the 10 newest matches and lost the rest without a word. It now reads up to 100 and runs the oldest first, and tells you if it still has to leave some out (#2142).

## Inbox items you haven't opened stay for 30 days

- A new Inbox item was deleted after 7 days, without a word. It now stays for 30 days, and in the last 7 the Inbox says how many will be deleted, in both tabs. Items you have opened or marked done go 7 days later. Items from work tools are still deleted after 7 days, as you agreed when you turned them on. If more than 5,000 old items pile up, the oldest go first and the Inbox says it is full (#2400).

## Plain words when a device connects

- The line in your chat now reads: New device connected: "iPhone", Dec 24 at 9:14 PM. If this wasn't you, remove it in Settings under Account & devices. It comes at the same moment as before. Your agent no longer starts work just for this. It gets the full line with your next message there, with the four words and a warning that the device chose its own name.

## Setup is calmer and says what comes next

- The wait shows one bar and no guessed time. The invite question has a Paste button and says where to find a lost link, and joining asks "Join this Talos?" with the server's address small below. The Claude step says that your browser opens and that you need a paid Claude plan, has an answer if you don't have one yet, and shows red only when something went wrong.

## One press downloads Talos

- "Download for Mac" now starts the download itself instead of opening a page with ten files. A version that is out is no longer called "(release candidate)" on its page.

## Setting up a Mac is no longer interrupted

- If Talos updated itself while you were in the middle of setup, you came back to an empty chat. Now it waits while you are setting up. If it does restart, setup opens again where you were, and a pasted invite link is still there. The big Talos window stays away until you finish or close setup.
- Claude's sign-in page no longer opens in your browser unless you press a button for it.
- The Talos menu bar item has **Connect this Mac…** whenever the window needs it, as the window's own words say.
- When Claude isn't signed in, the "Sign this Mac in" window now says so and has a **Sign in to Claude** button, instead of saying Talos isn't running.

## A company network can't sign you out

- On some company and hotel networks, a gateway answers in place of the Talos server and asks for a sign-in. Talos took that as the end of your session: it signed you out and erased the chats and unsent messages on that device. Now only the Talos server's own answer ends a session. Until the network lets Talos through, the app opens as offline and keeps everything.
## An online relay version that didn't start isn't sent again

- When an update stops your online relay from starting and you put the old version back, Talos no longer sends that same update again the next day. It waits for a newer version, or for you to run `talos-app relay update` (#2398).

## A reply alert waits for a phone without signal

- When your phone has no signal for a while, for example on a flight, the alert for a new reply now waits up to 12 hours for it. Before, it was gone after an hour. You get one alert for each thread, the newest. If you read the reply on another device first, the alert can still come; it goes away when you open Talos (#2437).

## Answered cards leave your iPhone's notifications

- When you answer a card on your Mac while Talos is closed on your iPhone, its notification now goes away the next time you open Talos on the iPhone. Before, it stayed there as if the card still needed you (#460).

## Opening a thread uses far less data

- Your Talos server now packs a thread's messages before it sends them to your phone or computer. Opening a thread takes much less data, which helps most on a slow phone connection. Nothing looks different, and older versions of the app keep working (#435).

## A security page you can read

- The page about security and privacy (`docs/SECURITY.md`) is new and short. It says what your agent can do on your Mac, what asks you first, what leaves your Mac and for how long, what could happen if a part is broken into, and what isn't solved. A second half is for IT.
- The update window no longer says that nothing is cut off: an update can interrupt your agent, and Talos then sends the work again or tells you. The extra lock's list of limits leaves out two that are already closed. Only words changed.

## The app and the guides say more exactly what happens to your data

- Some sentences in the app sounded safer than they were. These now say what really happens: what a bug report brings from your Mac when you open the form, what stays after you delete a thread, how long your Talos server keeps work events, and which apps your agent can use on your Mac. The guides are corrected too. Only the words changed; Talos works as before.

## No false "may be lost" when the connection stalls

- When your Mac's connection stalls, a thread with its own session now hears that its reply is waiting to be sent. An earlier version said so already, but the change was missing: the session was told the reply might be lost, so you could get the same answer twice (#2155).

## Your Mac reconnects as soon as the network is back

- When Talos on your Mac has lost its connection and your network comes back, or you join another Wi-Fi, it now tries again within a second or two, so waiting messages go out sooner. Before, it could wait up to 18 seconds (#1804).
## Start on your phone works after your Mac restarts

- If you stopped your agent and your Mac then restarts, your phone now still says that your agent is stopped, and Start on the phone works. Before, the phone said that your Mac was offline, and Start only worked on the Mac. The Talos app has to be open on the Mac. This doesn't work if your agent runs in Terminal. Your agent stays stopped until you press Start. If “Extra lock on protected files” is on, this doesn't work yet: you still have to press Start on your Mac (#1759).
## A job for another machine is not sent when the permission mode can't be read

- When your agent hands a job to another of your machines and Talos can't tell which permission mode it runs in, the job is no longer sent marked as plan mode, which the other machine then refused with a confusing reason. Talos now looks up to three times, and if it still can't tell, nothing is sent and your agent is told what couldn't be read. On a Mac, a job between machines now also follows the permission mode you chose for Main in the app, such as Bypass or Auto, where before it counted as Default.
## The Mac notices a lost server sooner

- When your Mac can no longer reach your Talos server, it now notices in about 13 seconds instead of up to a minute, and tries to connect again right away. The Talos menu on the Mac checks the server at that moment too, so it stops saying "connected" soon after (#1899).
## No doubled message when your agent restarts

- When your main agent restarts, or Talos changes how it runs, while a message is on its way, Talos sometimes can't tell whether your agent got it. Before, it sent the message again by itself, so your agent could act on it twice. Now a line in the chat names the message and asks you to tell your agent again if nothing happens. A message that surely didn't arrive is still sent without asking. Right after this update, one message can still come twice (#721).
## Your agent goes by one name on more screens

- The list of agents in Settings, adding a plugin, signing in to a tool, the Nyx list and watching the terminal from your phone or browser now use your agent's own name instead of "Main". In Settings › Agent the Stop and Start buttons carry your agent's name, and the answer no longer says "Main". A tool's sign-in note reads just "Sign in to" and the tool's name. The Terminal tab in the Mac app says "Your agent". The button "Have Main take it" and some messages from your Mac still say "Main" (#2358).
## Setup never sends you to a terminal to sign in

- When Talos can't use the Claude account on your Mac, setup, the thread and Connection details now say what to do in the app or in your Claude account. Before, they told you to type a command. If a thread's Claude sign-in runs out, Sign in to Claude… in the Talos menu now starts a new one. Where the app can't do it, such as switching from an account without Pro or Max, Talos still names the command (#304).
## Talos Settings goes dark with your Mac

- When your Mac is set to Dark, the Talos Settings, About Talos and Talos updates windows are now dark too. Before, they stayed bright under a dark title bar (#1748).
## Advanced says where your agent really runs

- When your agent runs in the background, Advanced on the Mac now says so, and that it keeps running when Talos quits. Before, it said that the agent runs in tmux (#2473).
## The update notice names the real wait

- Before Talos updates itself on your Mac, it now says "in about 3 minutes", which is how long it really waits, and that your main agent restarts then. Before, it said 2 minutes. You can still send any message to make it wait (#2070).
## The Talos character keeps off your messages

- The character on your Mac could stand on the words of a message or a notice. In a conversation it now moves to the nearest free spot, as it already does for buttons (#1581).
## The Mac window says "Not connected" for its own Mac

- When your agent loses its connection to your server, the Talos window on that Mac no longer says "Mac offline" at the top of a chat, on the agents list or in the line at the top of Settings. It says "Not connected", or "Talos on this Mac isn't connected". A few messages in other places still say "offline". Your phone and the web keep the old words (#1875).

## The invite page leads to the download

- When you open an invite link on a computer, the page now says what Talos is and has a "Download Talos for Mac" button that gets the current version straight away. The page stays open, so you can copy your invite link there and paste it when Talos asks for it. On a phone, the page says that the link belongs on a Mac (#2510).

## iPhone photos sent from Chrome or Firefox

- When you send an iPhone photo (HEIC) from Chrome or Firefox, your Mac now makes a JPEG copy of it, so your agent can open it. The copy leaves out where and when the photo was taken. The photo in the chat stays the original, and these browsers still can't show it there (#1727).

## Approval cards in plain words

- When your agent asks to do something, the card now says it in plain words: "Change a file?" or "Delete a folder?", then one sentence, such as "Changes part of “Visitor rota.txt” in your Documents folder." The card never shows code: the exact request is behind "Details", with what your agent says about it. It looks the same on a computer and a phone.
- Warnings always stay on the card: that something is deleted, installed, sent or can't be taken back, or that it changes how your agent works, what runs by itself later or who can sign in to your Mac. What Talos sees in a command stands there from the first moment, whatever the explanation says. When Talos can't tell what a request does, it says so, and Deny is the main button. Harmless everyday things, such as looking into a folder, opening a document or seeing what changed in a project, say so in one plain sentence.
- "Always Allow" says in plain words what else it says yes to, and for whom. A card you answered keeps its plain title, and "Ask again" sends a plain sentence. "Allow this until your agent restarts" and "Deny and tell your agent why" are in Details (#2505).

## After an update, Talos says that your agent restarted

- When Talos has updated itself on your Mac, the main chat now says "Updated to 0.1.51, your agent restarted.", so you know that anything it was in the middle of was stopped. If your agent did not have to restart, it only says that Talos was updated. The sentence about the relay is gone (#2071).

## Stop says the right thing when nothing runs any more

- If you press Stop while your agent runs one last command after its answer, Talos now says "Stopped what was still running." Before, it said that background tasks were still running when none were (#2488).

## The update window names the button you see

- When an update is waiting on your Mac, the window now says "Press Install to try right away." Before, it told you to press "Update now", but the button there is called "Install" (#2103).

## Talos on your iPhone's Home Screen, step by step

- Opening the connect link in Safari on an iPhone now shows three pictures: where Share is on your iPhone, Add to Home Screen, and the Talos icon. After that there's one button, Paste link. Face ID and the four words stay as they were.

## A pasted key is caught before it is sent

- When you paste something that looks like an API key into the message box, it no longer goes in right away. A line above the box says "This looks like a key." Choose "Paste anyway", or "Save privately": give it a short name, and it goes to your Mac sealed, like a key you type on the private card. Your message then only says that you saved a key and what you called it. Talos knows the key formats of well-known services, such as OpenAI, Anthropic, GitHub, Google and Stripe. If your Mac can't be reached, Talos says so and keeps nothing. "Save privately" shows once your Mac and your server have this version (#2500).

## A snooze holds on all your devices

- When you snooze a thread or a card on Home, it is now snoozed on your phone, your Mac and in the browser alike, and it comes back on all of them at the same time. Undo and "Bring back now" work everywhere too. If your Mac is offline, your other devices follow when it is back (#563).

## Talos works on networks that block its live connection

- Some office and hotel networks block the live connection Talos uses, but let web pages through. The app now notices this and carries on over an ordinary web connection, usually within about 15 seconds: messages go out, replies come in and you can answer cards. Once the live connection works again, Talos goes back to it by itself. A device you haven't finished pairing still needs another network, such as mobile data (#2320).

## "Ask me" for an agent that is busy

- A correction to the entry below ("Choosing 'Ask me' now counts at once"): that holds for an agent that is not in the middle of a turn. A busy agent is first asked whether to restart; "Save, restart later" leaves it in Auto until it restarts.

## A handed-back answer names the right button, and the thread stays put

- After a press that did not get through, the line now names the button you really pressed last, also when that was Approve on a notification. Before, it could name an earlier Deny.
- A card that came back unanswered no longer counts as answered on this screen, so when it later expires or is answered on another device the thread does not jump to its end.

## The / list forgives a small slip

- Type / in the message box and a small typing slip or a missing accent no longer empties the list: "/claer" now shows /clear. Enter never runs a name that is only close to what you typed: choose it with the arrow keys and Enter puts it in the box first (#1668).

## Models your Claude can't run are greyed out

- In the list of models, one that the Claude Code on your Mac is too old for is now grey and says "Needs a newer Claude". A thinking time that the chosen model doesn't have is grey too, and says "Not with this model". If Claude Code doesn't say what it supports, nothing is grey (#532).

## Plainer words in the Mac app's first hour

- Setup on the Mac, its small windows and some of its error messages now use plain words and say what to do next. For example, the invite page says "Paste your invite link, if you have one" and what the link gives you, and the button in the chat window says "Add invite link".
- When Talos moves itself to the right Applications folder, it no longer shows a message about it. "Show details" in the small sign-in window now only appears when something went wrong (#2504).
## An update on a full Mac says so

- When your Mac doesn't have enough free space to update Talos, the message now says that and how much it needs. Before, it said that the new version wasn't signed (#1603).
## Setup asks for less free space on older macOS

- On a Mac with macOS 15 or older, setup now goes on when 16 GB is free. Before, it stopped below 20 GB, the amount Apple's installer asks for on macOS 26 (#1417).

## Threads you go back and forth between stay open

- This is for threads that run without a terminal window. With the limit of running threads reached, writing to one thread parked another you had just used, and writing to that one parked the next. Now a thread you used in the last 10 minutes stays open while your Mac has memory for it: up to six threads with 32 GB, four with 24 GB. With 16 GB or less, or a limit you set to 1 or 2, it works as before (#2482).

## Your first schedule saves without a detour

- When Talos does not run your scheduled jobs yet, saving a new one now sets that up too. If jobs that already run would go on hold until you approve them, the form says so and asks first. Before, Save was refused and sent you to How to fix (#1629).

## Plainer words in the app

- Many lines now say things the way a person would, from connecting a device to what to do when your agent goes quiet (#2503).
- In Settings → Privacy & sharing → Approvals, "Trust mode" is now "Fewer questions", and "Tool prompts as approval cards" is now "Show questions as cards". They work as before.
- When Talos can't explain what a card asks, it says so: "If you're not sure, press Deny."
- The sign-in page no longer has "Reset theme".

## A card cut off by a restart now shows how it ended

- If Talos restarts just as you approve something, the card says "This may not have reached your agent. Check before asking again." If your agent did get it and reports back within a day, the card now shows how it went.
- Before, the warning stayed for good, even when the thing was done. Nothing is approved or sent a second time.

## One iPhone, more than one Mac

- Your iPhone can now stay paired with all your Macs. It shows one at a time, and you switch between them. In Settings, Account & devices, tap **Add a Mac** to scan another one (#1711).
- With two or more Macs, a chat shows the open Mac's name under the thread's name, and the message box says "Message" and that name. Tap the name to see **Your Macs**, open another one, or add one. Each Mac keeps its own drafts and unsent messages.
- To take a Mac off the iPhone, swipe its row in that list. The question says that unsent messages to it are lost, and that to stop its notifications you also remove the phone on that Mac. Your other Macs stay.
- With two or more Macs, a notification is titled with its Mac's name, and a tap opens that Mac, also when another is open. If Talos can't tell which Mac it came from, it opens the list instead and never a wrong Mac. This works for notifications that show message text: open each Mac on the iPhone and turn on **Show message text** in Settings, Notifications.
- A notification from a Mac that is not open may have no Approve or Reply button. Tap it and answer in Talos.
- With two or more Macs, if **Show message text** is off for one of them, reading General on it no longer clears its notifications from the lock screen, and a new one still rings while General is open. Turn the setting on to get both back.
- Each Mac gives the iPhone its own name (the one in System Settings) when you scan it, so the list says "Studio" and "Laptop". A Mac paired before this is called "Mac" until you rename it: swipe its row and tap **Rename**. Names stay on your phone. A second Mac with the same name gets a number, and removing a Mac never renames another.
- With two or more Macs, a page with no way to that list (signing in, setup not finished, no connection, a Mac with an older Talos) has a **Switch Mac** button at the top. You can also hold the Talos icon on your Home Screen and tap **Your Macs**.
- Update the iPhone app first. An older iPhone app shows none of this.
- A notification from one Mac no longer replaces the same kind from another Mac. Update the Talos server of every Mac for this.
- The number on the app icon is the count of whichever Mac reported last, not all of them together.
- Open each Mac in the app now and then. If Apple gives your iPhone a new notification address, a Mac learns it only when you open it.
- Sharing from other apps goes to the Mac that is open in Talos. With two or more Macs the share sheet says which one ("To: Studio"). Each Mac keeps its own share sheet setting.

## A page that doesn't finish loading says what to do

- If Talos can't finish loading in your browser or in the iPhone app, you used to see only the Talos picture on black. After about 6 seconds a line below it now says to reload the page, or to close Talos and open it again. Reloading an invite page keeps your invite.

## The offline page shows its picture

- When Talos can't reach your server, the "You're offline" page in the Mac app now shows its picture. Before, it could show a broken one.

## A waiting message reaches a thread in a terminal sooner

- Talos types a short line into a thread's terminal when you send it a message. When it can't type there safely, your message had to wait, even while the agent went on working. Now the agent also picks it up as soon as it finishes what it is doing. Nothing is typed for that, and no message comes in twice (#2447). The setup kit is now 1.2.14-cli.
## Follow your agents on the iPhone Lock Screen

- With the iPhone app, lock your phone and one quiet box on the Lock Screen shows which agents are working and which one waits for you, up to three, whoever waits on top. On iPhones with the Dynamic Island a small Talos head shows while you use other apps.
- Each row says one of five things: Working, Waits for you, Done, Stopped or No news. It never shows a message, a question, a command, a file or an error. It makes no sound. A tap on a box opens that Mac and the thread of its top row; nothing can be approved from it.
- It appears when a thread waits for you, or when an agent has worked for a minute and you are not at a screen. Done and Stopped leave after 5 minutes. If your Mac stays silent for 10 minutes the rows say No news instead of pretending to work.
- The box shows the name of every thread, unless "Show thread names" is set to Never. Names show only if "Show message text" is on for the phone too. Apple can't read them. If the app can't show a name (or names are off), the row says "A thread".
- Swipe the box away and it stays away until a thread newly waits or new work begins. Signing out or removing a server ends the box at once.
- The switch is Settings, Notifications, "Show on the Lock Screen", only in the iPhone app. In this trial version it starts off. A box starts only when your Talos server is set up for iPhone notifications, not in your quiet hours and not with notifications switched off. It needs iOS 17.2 or newer, Live Activities allowed for Talos, a new version of the iPhone app installed once, and an updated Talos server and Mac. An older server or app keeps working without it.
- With two or more Macs, each Mac has its own Lock Screen box, with the Mac's name beside "Talos" as long as thread names show in it. Taking a Mac off the phone also takes its box away; the other boxes stay.
- A box that comes up while the phone is locked is meant to change and go away there too, without you opening the app.
- Not yet tried on a real iPhone: showing the thread's name while the phone is locked, and whether the box comes up, changes and goes away while Talos is closed.

## No code words in the iPhone app

- When your Mac has a new security key, the question on the iPhone no longer names a command. Adding a Talos server no longer shows an ID you can't use, and a file that won't open no longer shows an error number.

## The Mac app says version 0.1.50

- The entries below, down to version 0.1.49, are new in this version.

## The reply after your answer stays in view

- When you answer a question or an approval and nothing else waits, the thread now goes to its end and stays there while the reply comes in. Before, it could stop above the end and show the down arrow (#2493).

## A press that didn't get through says so

- If you press a button on a card while Talos has no connection, the card now says "“Deny” didn't get through. Press it again." until you press again or the card closes. Before, that note went away as soon as the connection was back, and the card looked as if you had never touched it. The same goes for an answer that left your device and was handed back while the card was on screen. Talos never sends it later by itself (#2494).

## Quote, right at the selected words

- On a computer, select words in a message and a small "Quote" button appears just above them. Click it, or press Tab and Enter, and the words are in the message box as a quote. It goes when you scroll, press Escape or select something else. "Quote selection" is no longer in the "..." menu there. On phones and tablets nothing changes (#2499).

## Three examples on the empty Schedules page

- While you have no schedules, the Schedules page now shows three examples: "What's on today", "What got done this week" and "Remind me to pay rent". Tap one and the message is already written in the message box. Nothing is set up until you send it. "Something else" lets you write your own.

## Setup promises only what it can do

- On a Mac without a Talos server, your agent's first message no longer offers to connect your phone, because a phone needs a server. If you ask about it, the agent tells you what it takes.
- Setup on the Mac says from the start that you need a paid Claude plan, promises a phone only when there is a server, and gives an honest time for Apple's tools: 5 to 40 minutes. You can go on without an invite, and the page says so.
- If you choose "Ask me" during setup and quit before it's done, your choice is still there when you open Talos again. Before, it went back to Auto without telling you.
- Choosing "Ask me" in the Mac's settings now counts at once, also for an agent that's already running. Before, the agent went on in Auto until its next restart.
- The front page of the project now starts with one download button and says that you need a paid Claude plan. The guides name the real price of a server at Railway, $5 a month, and that the free trial stops it after 30 days.

## A guide for a dead or stolen Mac

- `docs/SETUP.md` now says what to do before and after your Mac dies or is stolen, and which steps nobody has tested yet.
- `scripts/pack-folders.py` packs your Talos folders into one file on a drive. It finds folders you moved, and Talos can
  keep running while it copies.
- `.env.example` said a sign-in lasts 30 days, or 14 unused. It now says 90 for both, as the relay does.

## Signed out of Claude? The chat on your Mac says so

- If you use Talos without a server and Claude is signed out, the chat window now says so and has a button to sign in. Before, your message just sat there without an answer.
- Without a server, this chat now also shows other notices about your agent, for example when it has reached its usage limit.

## Open a PDF that has a password

- A PDF with a password, like many from a bank or a doctor, now asks for it in the preview. A wrong one says so and lets you try again. The password stays on this device: it is not saved and not sent to your server or your agent (#2495).

## Drop a folder and Talos says why it isn't added

- When you drop a folder on a chat or on a thread in the list, Talos now says that folders can't be added yet, but the files inside can. Files dropped together with a folder are still added. Before, the folder was skipped without a word (#2496).

## The Mac app says version 0.1.49

- The entries below, down to version 0.1.48, are new in this version.

## Long threads open faster

- Opening a thread with hundreds of messages now takes much less time, on the Mac and on the phone.

## No vase on the iPhone and iPad

- On phones and tablets, switching to another thread now shows it at once. The vase stuttered there, so it is gone, also after three minutes of rest, and its pictures are not loaded. The "Look" choice is gone from Settings on those devices. On the Mac nothing changes.

## The newest messages first after days away

- When you open Talos after a long time away, it now goes straight to how things are now: the newest messages, the cards that changed and the unread counts. Before, it first worked through everything you had missed. Older messages load as you open a thread or scroll up (#1731).

## No false alarm while your agent is still working

- When you ask for something that runs for a while, like a build, you no longer get "read your message but didn't answer" or "has been quiet for 5 minutes and isn't doing anything" while it runs. If there is still no answer after 30 minutes, one quiet line in the thread says "Still working on this; no answer yet." and your agent is reminded once that you are waiting. If the work ends or your agent restarts and no answer comes, you are told as before. This does not yet cover threads that run in a terminal window (#2484).

## A click during the vase opens the thread

- If you click another thread while the vase is still turning, that thread now opens at once. Before, the click only ended the turn and you had to click again.

## A removed phone loses its access once the server is back

- If you remove a phone by command or through your agent while your server can't be reached, Talos now remembers it and tells the server as soon as it answers. You get a line when it's done. Before, the phone could keep reading your messages until somebody ran the command again (#1709).

## See which devices a setting changes

- Chat sounds and Seasonal looks now say that they apply to this device only. A thread's Notifications say that they apply to all your devices: turning them off on your phone also turns them off on your Mac (#1679).

## A video keeps its sound and speed

- When you scroll away from a video and come back, it now keeps its sound and speed: still muted, or as loud and as fast as you had set it. Before, it only remembered the place.

## Small things

- "Mark all read" in the dark menu can now be read while the mouse is on it. In light mode it was light on light.
- When the Mac window has lost your server, its line now has the missing space: "to your server 42 s ago".
- Mac Permissions & Startup now says "Main: runs in the background" instead of a term only a developer knows.

## The Mac app says version 0.1.48

- The entries below, down to version 0.1.47, are new in this version.

## Your own answer goes out from the Mac app

- In the Mac app, "Send your answer" on a question, the answers to several questions at once, and a sign-in code were not sent when you pressed the button. They are now, and with several questions you can click a choice's words, not only its circle. Choices on a single question and approvals were not affected.

## Hold ⌘Q or press it twice to quit Talos

- On the Mac, pressing ⌘Q once now only shows "Hold ⌘Q or press twice to quit". Hold it for about a second and let go, or press it twice quickly, and Talos quits as before. Quit in a menu or in the Dock still works at once. Mac Permissions & Startup, General, "Quit with ⌘Q" changes it to two presses only, or back to quitting at once (#1676).

## The Mac app icon has round corners

- In the Dock, Finder and the disk image, the Talos icon now has the shape and size of other Mac icons. It was a square with hard corners.

## Your place holds while an answer is being written

- If you scroll up in a long answer while it is still being written, the view stays on the line you are reading. Now and then it used to jump back to the start of the answer.

## Every reply sends its own notification

- In a thread with its own agent and all notifications on, each reply now sends a notification with its own words, as soon as it arrives. Before, the replies of one turn were held back and you got a single notification when the agent stopped working, sometimes minutes later. Threads set to notify only when they need you stay as they were.

## Enter never answers a card you can't see

- If a card has moved out of view, pressing Enter or Space no longer answers it. The card comes back into view instead, and the next press answers.

## Videos in a long thread

- A thread with many videos no longer loads all of them when you open it. Each one loads as you get near it, so the thread is quicker and "This device can't play" no longer appears only because the connection was busy.
- If a video still can't be played, there is now a "Try again" beside the download.

## Tell your agent what to change on a card

- "Tell Talos what to change" in a card's menu now takes you to the field, with the cursor in it. On a tall card the field used to open out of sight. If you close it without sending, your words are there when you open it again.

## A quieter top row

- The top of a thread no longer says "Working…" or "Idle". While your agent works, the line at the end of the chat says so. The top row still speaks up when something needs you, when your Mac is offline, or when a turn takes unusually long.
- On the computer, the button for the chat's width is now with the other buttons on the right. On the phone, what a thread's own agent is doing opens from the three dots, under Overview.
- When your agent says how far it is, like "Reading 14 of 40 emails", you now read it in that line at the end of the chat, on the phone too.

## Your answer is not hidden behind waiting cards

- When cards wait at the end of a thread and you write something, they now fold into one quiet line, "2 cards are waiting", and the answer stays in view above it. Tap the line to see the cards; tap it again to put them away. They are also open when you come from the bell or a notification, or open the thread again.
- Some cards stay open: a permission request, an "Allow once", a question or a password your agent needs before it can go on, a card you are typing in, and a card about the message you just sent.

## Simpler words on a question

- A question from your agent now says "A question from New kitchen", with nothing about sessions or pressing keys.

## Answer a question with a photo or file

- When your agent asks you something, you can now add a photo or file under "Other…", with words or on its own. If you tap one of the choices instead, or the question closes first, what you added moves to the message box, so it is not lost (#2468). The setup kit is now 1.2.11-cli, so existing agents take this change.

## Point to another thread with @

- Type @ in the message box and part of a thread's name, and choose the thread from the list. Your message then shows its name as a link that opens it, and the agent can read what was said there. A thread with its own session can read the linked thread for about a week after your message; it still can't write there, and General, the inbox and system threads can't be linked from it (#2467).

## Draw on a screenshot before you send it

- A picture waiting in the message box now has a pencil. Tap it to draw on the picture with a pen or an arrow, with your finger or the mouse. Undo takes the last mark off, Done puts the drawn-on picture in the message, and Cancel keeps the original. If you leave the chat halfway, your marks are there when you come back (#537).

## Drop a file on a thread

- On your Mac, you can now drag files or pictures from your computer onto any thread in the sidebar. That thread opens with them attached to the message box, ready to send (#2465).

## Quiet threads tidy themselves away

- A thread nobody has used for a week now moves to a folded group, "Quiet for a week", at the end of your thread list. Tap it to see them; a new message brings a thread back to its place. Your main thread, and any thread that is waiting for you or still working, always stays in the list (#2469).

## Choose when something snoozed comes back

- Snooze asks for how long: in an hour, later today, tomorrow morning, Monday, or your own date and time (up to 30 days for things in your inbox). A snoozed row shows when it returns, "Bring back now" ends the snooze early, and Undo works. A request always comes back before it runs out, and when a snoozed thread asks something new, that shows at once.

## Word, Excel and PowerPoint files open in Thread files

- Tap a document, a spreadsheet or a presentation in a thread's folder to read it right there, without another app.

## Look inside a ZIP under Thread files

- Open a .zip in a thread's folder to see the names, sizes and dates of what is inside, and step into its folders. Nothing is unpacked. A very large ZIP shows the first part of its list and says how many more there are; if the ZIP is damaged or hides its names, Talos says so (#967).

## Everyday words while your agent works

- While your agent works, Talos now says what it is doing in everyday words, like "Reading files" or "Using your Mac". In the steps of "Behind the curtain", tool names and what went in or came out are closed behind "Show details", and so are the commands and error text of a fixed task on Schedules. In the agents list, a tool step is said the same way while that agent is working. Approval cards still show the exact command.
- An app's card no longer says "Done" when the app reports that it failed, and when an app takes too long or answers with too much, the card says it may still have gone through.
- Many notices about an agent that waits for you are in plainer words. Where typing a command is the only way to fix something, the command comes last.

## A calmer panel, and waiting messages in one place

- The panel behind the ring now says how full this chat is, how much of this week's limit is used, and which helpers are at work, and leaves out the rest. "Compact" is now called "Make room".
- A message you send while your agent is at work waits above the message box, and moves into the conversation once your agent has it.
- "Reload" in "A new version of Talos is ready." now also works while the menu is open on your phone.

## Find a thread faster with Command-K

- The box that opens with Command-K (Ctrl+K in a browser) now starts with the threads you opened last. While you type, threads you use often come first, and it remembers what you typed to find a thread, so the same few letters find it again. This stays on your computer and is forgotten when you sign out (#1667).
- It also forgives a small typing slip or a missing accent: "tehme" finds Theme and "resena" finds "Reseña". The search in Help does the same (#1668).

## Find words inside the open conversation

- ⌘F in the Mac window now opens a small find bar on the conversation itself. On your phone, the magnifier at the top opens the list of results, and tapping one shows it in the conversation with the find bar. Every place the words appear is highlighted, the arrows go to the next and the previous one, and older messages are loaded when a match is further back. Esc closes the bar and puts you back where you were reading (#543).

## Photos from your phone send faster

- A large photo from the camera or photo library is now made smaller on your phone before it is sent. Screenshots stay sharp enough to read. If a photo can't be made smaller, the original is sent.
- To always send full-size photos, turn on "Send photos at original size" in Settings, under Appearance. Files you pick with Files in the iPhone app are never changed (#1727).

## Copy a table out of a reply

- On a computer, a table in a reply shows a Copy button while the pointer is on it. Everywhere, the message's menu (⋯) has "Copy table". One tap copies it, and it pastes into a document, a spreadsheet or an email as a table (#1726).

## Choose which key sends a message

- In Settings, under Keyboard shortcuts, "Send messages with" lets you choose Enter, ⌘Enter once a message has more than one line, or always ⌘Enter. Then a stray Enter starts a new line instead of sending a half-written message. It stays on Enter unless you change it, and it is saved on each device (#1724).

## Set a draft aside while you write another message

- Tap + and choose "Save for later". The message box empties. + then has a row "Saved for later" with the number; on an iPhone, where + goes to your photos, it is a line above the box. Tap it to put one back or delete it. If the box has words when you put one back, the two change places, so nothing is lost. Its files, quotes and reply come with it. ⌘S in the box saves for later too. A saved draft waits in the thread you wrote it in (#545).

## See which models your Claude supports

- Settings, under your agent, now lists the models the Claude Code on your Mac supports, with the effort levels each one has. The list comes from Claude Code itself, so it changes when you update it (part of #532).

## Change the model in one place

- Tap the ring at the top of a thread (on a computer, the usage numbers): the first row says which model your agent uses. Tap it to pick another, or to choose how long it thinks. In a chat with its own agent, only that agent changes, and it restarts by itself with your choice.
- While your main agent is working, the list is greyed and says you can change it when the agent finishes (#1723).
- A thread's Overview page names the model in plain words, such as "Opus 5.5". In a sub-thread that its parent's agent answers, it names that agent's model (#1723).

## Change a message your agent has not read yet

- A message that is still waiting for your agent now shows above the message box, with "Edit" to change its words and a cross to take it back. Taken back, its words return to the message box. If the agent picked it up first, Talos says so and nothing changes (#546).

## Install the Mac app by dragging it to Applications

- Each release now has a disk image: open it and drag Talos onto Applications, as with most Mac apps. No unzipping in Downloads. Updates work as before (#1677).

## Bring your recent Claude chats in during setup

- When you set Talos up on your Mac, a new optional step, Past chats, lists up to 20 Claude chats from the last 30 days by title, folder and date. Tick the ones you want and each becomes a thread, so Talos doesn't start empty. Nothing is ticked for you. To show what each chat is about, Talos reads its start and end on your Mac; only the ones you tick are copied (#2466).

## Connect the iPhone app by scanning the code on your Mac

- The Talos iPhone app can now scan the code from **Connect a phone** on your Mac, with no Terminal. Before, it said the code was from an older Talos. The iPhone app's first screen now tells you where to find the code. The Mac now shows the four words for any phone: before, it waited for a phone called “Phone” and never showed them (#1707).
- The code on your Mac shows how long it still works. When it runs out before you scan it, a new one takes its place. After about an hour with no phone, Talos stops and offers a button for a new code. A code is never replaced once a phone has used it (#1708).
- Cancelling **Connect a phone**, or a code running out, no longer leaves the dead code on your Mac's disk (#1823).

## See what's new before you update the Mac app

- When an update is waiting, the Talos updates window has a What's new button. It opens the notes for exactly that version in your browser; ⌘I does the same. If that page is gone, Talos says so (#972).

## See how far a Mac app update has come

- While Talos downloads an update, the update window now shows a bar that fills up, with the percent and the size, for example "40% done (48 of 120 MB)". When the download is finished it says that Talos is checking the update, before anything is installed (#973).

## Each Mac release says what is new

- The page of a new Mac release now lists up to seven changes in plain words, and how many more there are. Before, most said only the version and the date (#1678).

## The Mac app says why it can't reach the Talos server

- When Talos on your Mac can't reach the Talos server for 3 minutes, the Mac app now says why and what to do: no network, the server's address can't be found, the server is stopped or blocked, the server now has another address, or the server doesn't recognize your Mac. When another copy of Talos took over the connection, it says that this Mac's Talos is not getting your messages, and why. `talos-app doctor` says the same. Before, it only said it kept trying (#1710).

## When the Mac can't connect, the message says what Talos does and what you can do

- The message about a Talos server your Mac can't connect to now says it in order: what is wrong, that Talos keeps trying by itself, and what you can do. It no longer asks you to check or restart a server you may not run (#1710).

## The Mac app no longer reports a lost update server after sleep or a Wi-Fi drop

- When Talos looks for a new version by itself and the internet is not there, it now tries once more two minutes later before it says anything. Before, it said it couldn't reach the update server and waited an hour.
- After your Mac wakes from sleep, Talos looks for a new version within about a minute, once the network has had time to come back.
- When you press Check for Updates yourself, you still get the answer right away.

## Small things

- "Mark all read" keeps its place for a moment after a tap, so a second tap no longer opens the row under it.
- "Restore this device's defaults" in Settings now also covers Chat or Raw feed and the phone's voice (part of #1675).

## Background jobs start on time

- A job that runs in the background now starts within about 5 minutes of its time. Before, it waited 10 minutes more, so a job set for 23:24 ran at 23:37 (#2480).

## Turn on schedules from the app

- When Schedules says Chronos's own timers are still on, How to fix now has a button, Let Talos run my jobs. For most setups you no longer need Terminal before you can save a schedule. Jobs you have not approved yet go on hold until you review them (#1629).
- If a job also has a background backup, which is how older jobs were set up, the app says so, changes nothing, and you still need the Terminal command once.
- The app shows that command only then, and it works as written in a new Terminal window.

## Pressing Enter on a skill keeps the file you attached

- Picking a skill and pressing Enter (or tapping Send) with a file, a quote or a reply attached now sends them along with the skill. Before, the skill ran alone and the attachment was lost. If the file is still uploading, the app waits and says so, and a failed send leaves your words, file and quote in the box (#2287).

## Spaces typed into a card stay

- In the Mac app, a space typed into a card's edit box, its note or an answer box is no longer dropped when the typing comes from a screen-sharing keyboard or a similar tool (#1622).

## Give your agent a password or key without typing it into the chat

- When your agent needs a password or an API key, it now asks on a private card instead of in the chat. You type it into a hidden field and press Save. It goes to your Mac sealed, and is kept in one file there that your agent can use. Your agent is told where, never the value. "Where exactly?" shows the name and the file. Settings, Privacy & sharing, now has "Saved keys" to replace or delete one. A key that is several lines (a key block) can be pasted as it is. Delete does not cancel the key at the service it came from (#2464).

## A failed start no longer leaves your agent unreachable

- If your agent can't start in the background and the Talos app is closed on your Mac, Talos now keeps trying to connect your phone, and Restart on your phone still works. That also holds when the very first connection after your Mac restarts fails. Before, nothing happened until you opened Talos on the Mac (#2426, #2435).
- If you tap Restart on your phone and the Talos app on your Mac brings your agent back in Terminal, your phone no longer tells you to look at the computer first. It says so only if Terminal hasn't started after two minutes, or if the app closes meanwhile (#2426).

## The Talos character keeps off buttons and switches

- The character on your Mac stood on things you needed: "Remove" under Account & devices, "Ask Talos", the Seasonal looks switch, the gear and "Edit" of a scheduled job, and the usage numbers at the top right. It now moves to the nearest free spot and goes back when its own spot is free again. When a window is full of rows, it stands on the end of a row, not on a small button (#1581).

## Two busy threads without a terminal window no longer stop each other's background work

- This is for threads that run without a terminal window. Threads in a terminal window work as before.
- When the limit of running threads was reached, writing to one thread could park another whose background agents were still working, and their work was lost. Such a thread now keeps running: the new one starts anyway and says that your computer is busy (#2482).
- A thread is no longer parked when that would not make room anyway, and one whose agents have just finished is left alone for a minute, so it can report what they did.
- When a message has to wait because the other threads are all busy, the thread now says so, with the name of one that is running if it is known.

## Your place stays while a card waits

- If a card waited for you while an answer was being written, the thread still jumped when the answer was done. Now the line you are reading stays where it is.

## A thread speaks up only when a message of yours is stuck

- A thread no longer tells you it has something on its screen when none of your messages is waiting for it. You are told only when a message of yours has waited a minute, in fewer words: "Your message hasn't reached <thread> yet" (#2446).

## A link to one of Talos's own pages opens it

- A link such as `/settings` in your agent's answer did nothing when you clicked it. It now opens that page in the same window: your threads and cards, the bell, Schedules, Settings, Search, Memory, Files and Help. The terminal, the browser, driving mode and the sign-in pages never open from a link in an answer (#2485).

## Stop says what it stopped

- When the answer was already in the thread and a command was still running, Stop said "Stopped Talos.", as if your agent were off. It now says "Stopped what was still running." If background tasks go on, it says so, and if nothing was running any more, it says that nothing was stopped (#2486).

## The Mac app says version 0.1.47

- The entries below, down to version 0.1.46, are new in this version.

## Your place stays when an answer finishes

- If you scrolled up to read an answer while it was being written, the thread jumped to the start of the answer when it was done. Now the line you are reading stays where it is.

## Restart beside "Your agent is disconnected" restarts right there

- Tapping Restart in the banner or in Health now restarts your agent on the spot and says "Restarting…" until it is back, instead of only opening Settings. The line under it says when to expect it back, or why it did not work. If your Mac says no (for example, because it restarted the agent less than two minutes ago), the app no longer claims a restart when the agent drops a moment later (#2452).

## Talos opens on your main thread

- Talos now opens on your main thread, at the newest message, in place of the "Needs you" page.
- Old links to that page, the Mac's "Show me" and Cmd+J (Ctrl+J) open the bell.
- A notification for a card that is gone lands on the main thread and says so. If there is no main thread, the thread list says it. The one-time chat tip and "turn on notifications" sit at the top of that thread.
- The bell lists what waits for your answer, approved cards that failed, and threads that need you. You can snooze a line or mark it done there. New replies are the numbers on your threads.

## A tidier menu

- At the top of the menu, on the phone and on the computer, four small buttons now sit side by side: the bell, search, add a thread and edit. The bell shows how many things are waiting for you; tap it to see them. The "Needs you" page is no longer in the menu. On the phone, Schedules now sits at the bottom with Settings.

## A simpler top row and a shorter menu on the phone

- The top of a thread on a phone is now the menu, the thread's name, a ring with how full the chat is, search and the thread's settings. The menu button shows how many things wait for you, or a dot for new messages.
- The menu lost "All threads", "Thread files", Nyx and "Report a bug". Archived threads are at the end of the list, and Nyx and "Report a bug" are in Settings. A report made there still shows your last chat.
- The search button now opens one search. Files lists what was sent in this thread, with the thread's folder first; Conversation lists your messages so you can jump to one. As you type, you see matches in this chat, files and thread names together.

## Approval cards on a phone have bigger, simpler buttons

- On a phone, a card you can approve now has Deny and Edit (or More choices) on one row, and Always Allow and Allow on the row under it. The line below says what Always Allow covers. What a tap sends has not changed, and a computer looks as before.
- A permission card on a phone says what it asks in plain words, shows the command itself when the call is only a command, and says "Deletes files. Can't be undone." for a command that starts with `rm`.

## Search results read like the chat

- A hit in one of Talos's answers showed the signs behind bold text, such as `**`. They are gone.

## A thread you opened stays at its end, however late something loads

- A thread with a card or a question on screen stopped following a few seconds after you opened it: a late picture or a new message then stayed below the screen. Now it stays at the end until you scroll or press in the thread. A button that moves still takes no tap until it has been still for a moment.

## A double tap on Allow no longer reaches Stop

- In a card's Details, Allow lies where the message box has its Stop button. The second tap of a double tap went through to it and stopped your agent. No tap counts for a moment after Details closes.

## After you answer a card, the next one is there

- When several cards wait in a thread and you answer one, the next waiting card is now whole on the screen. Before, the Mac app often jumped up to cards you had already answered (#1769, #2474).

## The chat shows your agent still working while a command it moved runs on

- When you write to your main agent while a long command runs, the agent answers and the command goes on in the background. The chat now keeps the working line, saying "Still working on it", with Stop, until that command ends, and the Your agent panel no longer says Idle. Stop ends that command and leaves anything else the agent started alone (#1660).

## The Mac menu says when your agent is signed out of Claude

- When your Claude sign-in ran out, the menu under the Talos head could go on saying "Talos is working". It now says "Your agent is signed out of Claude", with a "Sign in to Claude…" button under it.
- Pressing that button now really starts a sign-in, also when Claude's own check still says you are signed in. The message goes away once the new sign-in is in place (#2440).

## Your main agent reads your message while a long command runs

- When you write to your main agent while it waits on a long command (a build, a test run), it now reads your message within a few seconds and answers. The command keeps running in the background, and it still shows in the agents list, where Stop reaches it (#1660).

## You read your agent's reply while it is being written

- When your agent runs on your Mac with the Claude Agent SDK, its answer now appears in the chat as it writes it and grows in place above "is working…". When the finished message arrives it takes the same place, with no jump and no doubled text. Copy, Share and Run show only on the finished message (#1720).

## Quick message says when no server is joined

- On the Mac, Quick message now says when this Mac hasn't joined a Talos server and has a button to join one. Before, it said "Connecting to Talos…" for as long as it was open. Its window is now called Quick message, as in the menu (#2348).

## A reply from a notification no longer says "No signal" when it may have been sent

- If you reply from an iPhone notification and the answer gets lost on a slow link, the phone now says it couldn't confirm the reply and to open Talos to check. "No signal" now means the reply never left the phone. Before, following it could send the reply twice (#2308).

## Threads never run edits when your main agent may be in plan mode

- If your organization's Claude settings and your own name `plan` and `dontAsk`, one each, thread sessions now run in `plan`, which only reads. Before, they could run in `dontAsk`, which makes the edits and runs the commands on your allowlist. A thread session set to one of the two is also never started while the main agent runs in the other (#2119).

## A slow Mac no longer tells you about the same question twice

- When your Mac stalled for a while just as a thread's screen was being redrawn, a permission question still waiting there could be posted into the thread a second time. It now keeps its one line (#2281).

## A thread no longer says "Talos could not put it on a card" when its question is already on a card

- When a thread's session asked for a permission and the question was already on a card, the Mac could still post "Talos could not put it on a card" in the thread next to that card. It no longer does. Other prompts on that thread's screen, such as an offer or a confirm, still get their line (#1890).

## Your agent's own files now follow an app update

- When the Mac app updated itself, your agent got the new tools, but the Talos files inside its folder (such as the wiki guide and its examples) and its list of hooks stayed on the older version. They are now updated too. A Talos file you had edited is kept beside the new one. This starts with the first update after the one that brings this change. The setup kit is now 1.2.10-cli (#1895).

## A Slack bot's page says where to save its token

- On a phone or in a browser, a Slack bot's page now says "Set it up in Mac Permissions & Startup on your Mac." when your Mac app has the field. Before, it always said that saving a token comes with the next app update, even when your Mac app was up to date. If the page has not heard from your Mac app yet, it tells you where the field is and to update the Mac app if it is not there (#2045).

## The app icon counts a thread that waits on you

- The number on the app icon now counts a thread that waits on you without a card (the agent asked for you, or its session sits at a sign-in, a usage limit or a start prompt), as the bell does, and Main's own wait too. Before, the app showed 1 and the icon 0 (#2161).

## A message that cannot reach your agent says so

- When Talos cannot hand one of your messages to your agent, it no longer retries for up to 7 days with nothing that says which message is stuck. After 12 tries over at least an hour it stops, marks that message as not delivered, and quotes it in its thread. Tap Edit under the message to send it again (#2159).
- Messages in one thread now keep the order you sent them when an earlier one had trouble. A later message waits up to 2 minutes for the earlier one, then goes ahead without it. Other threads do not wait (#2159).
- A Stop, a card answer, a Run or a settings change never overtakes such a waiting message: the message is handed over first, at once, so a Stop still stops what you sent before it (#2159).
- Edit on a message that did not reach your agent keeps its files when Talos still has them. Before, every file had to be attached again (#2159).

## Clearer words for a damaged agent list and for a command job's triggers

- When Talos can't read its list of linked agents, the notice now also says to repair the file within 7 days and not to delete it, because deleting it drops the messages that wait. And the card for a scheduled job that runs a command no longer says that a file, a mail or a webhook can start it: Chronos starts such a job only by the clock or by hand.

## Schedule and Heartbeat forms: errors clear when fixed

- "Pick at least one day." no longer stays after you pick a day, and the date, days-of-the-month, time, catch-up and tools errors clear when that field is fixed. The day error now sits right under the day buttons, and both forms keep one even gap between fields, so labels no longer stick to what is above them. On a phone the seven days are seven equal columns.

## A thread's inbox full of files that wait

- The files of messages that still wait are kept however old, so they could fill a thread's inbox for good. Now a new message whose files do not fit beside them waits, and Talos asks you whether Main should take it. No file is removed. Before, the inbox grew past its 1 GiB limit (#2171).

## A restart while a thread changes how it runs

- If the Talos bridge restarts just after a thread changes how it runs, a message waiting in that thread still gives the new session its 3 minutes to pick it up. Before, Talos set the message aside at once and asked whether Main should take it (#617).

## A waiting message whose card was turned away

- When the relay refuses the card that offers you a waiting message, Talos now offers that message again, waiting a little longer after each refusal. Before, the message could be marked Keep waiting although you never saw a card (#2124).

## A thread named "Main"

- A thread you named "Main", with its own session, no longer shares the main session's reminders. Its reminders now wake that thread, and it can't see or cancel the main session's. The two also keep separate lists of the notes already pointed out, and that thread's memory switch no longer turns off notes in the main session (#2149).
- The setup kit is now 1.2.8-cli (was 1.2.7-cli) (#2149).

## A message for a thread you deleted meanwhile

- If a message or a Run doesn't get through and its thread was deleted meanwhile, for example because you wrote it offline and deleted the thread on another device, Talos now tells you in your default thread, with your words so you can send them elsewhere. Before, the only notice was in the deleted thread, or a Run's notice did not say which one was lost (#2302).

## Times follow your device's clock, and a closed card no longer rings

- When your Mac comes back after losing its internet, your phone no longer rings "Needs you" for a card that ran out or was closed in the meantime. A card that is still open still rings (#2404).
- The bell and cards now show times the way threads do: in the time zone of the device you are looking at, with its 12- or 24-hour clock. Quiet hours and snoozed Inbox items keep the time zone set in Talos (#1777).

## Long answers to a question

- When you tap an answer to an agent's question, the agent now gets exactly the option it offered, however long. Before, a very long option came back cut, so two options with the same start could look like the same answer. The buttons for such options now also show how each one ends. The setup kit is now 1.2.8-cli (was 1.2.7-cli) (#2130).

## Waking the Mac while Claude is working

- Talos's own connection check now waits about 10 seconds after your Mac wakes before a failed connection counts, so Wi-Fi rejoining no longer makes it say "Can't reach Claude right now". Time asleep also no longer counts toward the message that Claude has been out of reach for a minute (#2023).

## After a relay backup is put back

- When the relay's volume is put back to an earlier backup, a phone that was away now gets every reply sent since. Before, it could silently miss the first ones. Update both the relay and the Mac for this (#2224).

## Fake system tags in messages and notes

- Text from outside can no longer hide a fake system tag from Talos by putting an invisible, never-used character (a Unicode noncharacter) in its name. Messages, notes and background jobs now all read it the same way (#2252).
- The setup kit is now version 1.2.8-cli, with the same fix for notes.

## When the relay's storage fills up

- A relay whose volume is completely full now frees itself: the hourly clean-up deletes expired files first, which makes room for the rest. Before, the clean-up failed before it deleted anything, so messages and approvals stayed refused, also after a restart (#2327).
- The relay refuses new files, and says why, when less than 64 MB would be left free on its volume, so files can no longer take the room your messages need. An old file that can't come back from your Mac for that reason says so too, instead of blaming your Mac (#2327).
- "Relay storage is nearly full" now looks at the free space on the volume, not at a fixed 800 MB of files. A big volume with plenty of room no longer warns you every day, and a small one warns you in time. A relay on your own Mac warns only when the Mac's disk has less than 2 GB free. If you set `VOLUME_SOFT_CAP_MB` yourself (also by copying the old `.env.example`), that limit still counts; remove it to go by free space alone (#2327).
- Uploading in the Files panel or from the Share page now gives the real reason when the relay refuses a file. Before, it said the file didn't reach Talos (#2327).

## A file whose upload was cut off is no longer lost without a word

- If Talos closes while a file is uploading, or after its upload failed, the file is now named when your draft comes back: "Didn't finish uploading. Attach it again." Before, only the caption came back, and Send sent it without the file. When you attach several files at once, each one shows right away, and the ones still waiting to upload are named too. The name goes when you remove the file, attach it again or send. A file the relay no longer has now also stays named after another restart (#2334).

## A scheduler that stayed on an old version

- When your scheduler was set up from an older or second Talos folder, updates now reach it. Before, it stayed on its old version for good and nothing said so. A scheduler that Talos did not set up is still left alone (#2419).
- Schedules, Health and `talos-app doctor` say when your scheduler is behind, and since when. **Update scheduler** updates it.
- A scheduler update that had to wait for a running job is done once no job is running, not at the next release.

## Scheduled jobs on hold

- Every scheduled job on hold now says "On hold" in the list, and the notice above it uses the job names you see there. Before, a job that was not due that day looked like it would still run (#2346).

## The Mac window when the internet is down

- When the internet goes down on your Mac, the banner in the Talos window on that Mac no longer says "Your Mac is offline" while you are sitting at it. If macOS reports no network it says "This Mac has no internet connection" and what that stops. If only your server can't be reached, or only your agent lost its link, it says that, and what it means if the internet is the cause. Your phone and the web keep the old words (#1875).

## A refused key, and an invite to the wrong address

- An invite that reaches the wrong address no longer blames an old server when that server already takes invites (0.1.12 or newer). Talos now says it can't reach the server and to check the link (#1395).
- When your server turns away your Mac's key, the banner now gives you the step yourself: what to run on your Mac and which line to send to whoever runs your server. Before, it told you to forward a step they can't do. The setup docs name the same command (#1395).

## Opening a new thread from a notification

- Tapping a notification for a thread your phone had not seen yet now opens that thread. Before, you landed on the thread list. This also holds when the phone or computer takes a while to get its network back: the screen says Talos is not connected, with a link to your threads, and opens the thread once it is connected again. Catching up after a long time away no longer throws you out of an open thread either. A thread that is really gone still leads to the list (#2303).

## Run now around midnight counts for the right day

- Run now on a nightly job just after midnight no longer uses up tonight's run. It counts as yesterday's run, whether that one failed, was missed or was done. If it was done, the app says when it ran and asks before running it again. Later in the day, Run now still counts as today's run (#2129).
- Run now no longer starts a job a second time while a long run of it is still going in your agent's session, at any time of day. Before, a run older than 45 minutes could be doubled (#2129).

## One-time reminders moved to later the same day

- A one-time reminder that already ran, or is running, and that you move to a later time the same day now runs at that time, once. Before, it stayed on and never came, and nothing told you. If you change your mind and move it back to the time that already ran, it does not run again (#2128).

## Schedules on a Mac set up from a copy

- After you copy your folders to a new Mac, `./install.sh` now puts the scheduler's missing background timer back and keeps the jobs you have. Before, it said the scheduler was installed and no job ever ran. If that run is cut short, the next one finishes it. If the run also adds jobs (your agent folder was not in the copy, say), it names them and says which are on. A timer you took out on purpose with Chronos's uninstaller stays out. `talos-app doctor` now warns when jobs are on and the timer is missing, not loaded or turned off in launchd (#2254).
- The setup kit is now version 1.2.8-cli.

## Hard dates in the start-of-session summary

- When `memory/STATE.md` is long, the agent now always starts with your HARD DATES: room is kept for them before anything else goes in. Before, a closed line such as "was waiting on Bo", or a long list of bets, could push your deadlines out. A very long HARD DATES list is cut short, and the summary says so. The setup kit is now 1.2.8-cli (#2194).

## The morning brief sees every note on a large wiki

- With more than about 350 wiki notes, the morning brief could miss some of them and file a second note for a person who already had one. It now sees every note it may read. If the full list cannot be saved, the brief says so and files no new stub (#2036).
- The weekly wiki check does its slow step once, not twice (#2036).
- The setup kit is now 1.2.8-cli (was 1.2.7-cli); its changes are in kit/CHANGELOG.md.

## Flying west across midnight

- If the agent wrote its daily log after midnight and your Mac then moved to a time zone where it is still the day before, a new session now gets that newest log as well as today's. Corrections written after midnight are carried across a compaction too. The setup kit is now 1.2.8-cli (#2204).
- When there is little room at the start of a session, a long daily log now loses its oldest lines. Before, it could lose its newest ones (#2204).

## Installing the Mac app on a new Mac

- `./install.sh` and its dry run now say in the first step, before anything is changed, when this Mac has no signing identity for the Mac app, and what to do about it. The same goes for a `TALOS_SIGN_ID` that names an identity this Mac does not have. Before, the install stopped at its last step (#2423).
- `./install.sh --no-app --repoint` now also repairs the path to the Talos mod in Mac app settings copied from another Mac (#2423).

## A thread's folder that didn't work out

- If you point a thread at a folder that can't be used and then set the old folder back, the thread goes on with its conversation. Before, it started an empty one and said nothing (#2226).

## A thread folder Talos can't read

- When a thread's folder in config.json can't be read, such as `~/site` instead of a full path, the thread doesn't start and says which setting to fix. Its conversation goes on once the setting is fixed. Before, it could start in the agent's own folder and lose its conversation. Threads inside another thread are covered too (#2227).

## A card whose queued copy was damaged

- When a card waiting to be sent can no longer be read from the queue, the Mac now closes it and says which card it was. Before, it kept counting as waiting on you until it ran out (#2125).

## Search in a long history

- After Talos rebuilds its search index (on some updates, and once a week), the text inside your files is searchable again much sooner. Before, a long history could take well over an hour. A rebuild also no longer leaves out the text of some files when it starts at the wrong moment. Sorting search results by newest is faster for very common words (part of #1542).

## A Slack reply approved while your Mac was off

- If you tap Send on a Slack reply while Talos isn't running on your Mac, the card no longer says it failed when the reply was in fact sent at the next start. Before, following its advice to ask again could post the reply twice (#2150).

## A thread's scheduled job while Talos restarts

- A scheduled job running in a thread with its own session is no longer marked failed when Main restarts. Before, you were told it didn't finish although the thread was still working, and Run now would have done the work twice (#2153).

## Words typed before a draft has loaded

- What you type in a message box while its saved draft is still loading is now always saved. Before, if your words already began with the draft, or the device was slow to read it, they were not saved until you typed again or left the thread (part of #1888).

## Clearer refusals

- A command sent while Main is still busy with your last one now says so and asks you to try again when it finishes. Before, it said to try again in a moment, which could be wrong for up to 40 seconds (part of #1888).

## Unread counts across your devices

- After the Mac app is relaunched, reading part of a thread on another device no longer clears the whole unread count on the Mac. Before, a thread could look read with replies nobody had seen. This needs the updated relay as well as the updated app (#2403).

## Undo and a repository inside your folder

- "Undo to here" is still switched off. When it comes back, it names every Git repository inside your folder (such as a project your agent cloned) and says that changes in it stay. Before, it could say the files already matched, or that they were back, while the agent's edits in there were still in place. It now says the same about files it could not save, also when you always allow undos (#2231).

## Rewind chat needs an up-to-date Mac

- **Rewind chat** now shows only while your Mac is connected and its Talos says it can rewind. Before, the app offered it with a Mac too old to do it, and the rewind never happened. Talos 0.1.44 and older never says so, even where it can rewind, so the item goes away there. If Rewind chat is missing, update Talos on your Mac (#1427).

## When Talos freezes

- If the Talos connection on your Mac or your server freezes while busy for 2 seconds or more, its log now says when and for how long. A freeze of 5 seconds or more is also filed as a problem report, so a dropped connection can be explained afterwards. The app does not show the reason on the connection banner yet (#1735).

## Notices name the right Settings page

- The lines about what you always allow now say where the list really is: Settings → Privacy & sharing → Approvals → Always allowed. Before, they named a page that doesn't exist (#2345).

## An upload that gets no answer

- Sharing a photo or file to Talos, or uploading files in Files, on a connection that passes nothing now stops after about 30 seconds without progress, longer for a big file, and says so. You can then try again, and a note you typed on the share page is still there. When you upload several files at once, Files stops at the first one that gets no answer and names the ones it did not put. Before, it stayed on "Sending…" or "Uploading…" until you reloaded. A picture in a problem report gets the same limit, and the report is then kept and sent later. A slow upload that still moves goes on (#2307).

## Job notifications with a file

- When a notification from the kit's `talos.sh --file` has a very long caption, the message now always shows where the file is on your Mac. Before, a caption of about 4,000 characters pushed the path off the end without a word. The caption is shortened instead, and the script prints a warning. The setup kit is now 1.2.8-cli (was 1.2.7-cli) (#1640).

## A voice sample or app page your Mac has to send again

- Play sample (Settings, Voice, Voice on this Mac) now plays the sample once your Mac has sent its file again. Before, it asked your Mac and then never played it. If the file doesn't come, it says why (#2311).
- Try again on an old app view now says you're offline when the app has no connection. Before, it said your Mac didn't answer, although your Mac was never asked (#2311).
- An old file, sample or app page asked for before your Mac confirmed this device is now asked for as soon as it does. Before, the ask could wait until the app next connected (#2311).

## Your own Claude Code folder is not taken for an older Talos

- If your project has CLAUDE.md, memory/, hooks/ and scripts/ of its own, the installer no longer calls it an older Talos or replaces its README.md. It leaves the folder alone and tells you how to connect it (#2210).

## Sharing from the browser

- If the answer to something you shared from the browser is lost and you change the note or the thread before you tap Send again, your agent now gets the change. Before, the page looked as if it was sent, but the change was dropped. If the first try did arrive, your agent gets both messages. Sending again unchanged still arrives once (#2306).

## When the Mac cannot save

- If the Mac's database stops taking writes just as your agent replaces a card with a newer one, the agent no longer gets an error for the new card and posts it a second time. The old card is closed once the database can be written again, also when the thread's session has ended by then (#2310).

## kit uninstall: remove the scheduler after its clone was moved or deleted

- This also works when you have moved or deleted the Talos folder the scheduler was set up from. Before, the first command deleted the note that names that folder, and the second one failed and left the scheduler's job behind. A scheduler you set up yourself, running from another folder, is left alone (#2313).

## When the relay's disk is full

- When the relay's disk is full, a signed-in phone can still read messages and connect, and the relay no longer stops every 10 minutes while tidying old sign-ins. A sign-in that has run out is still refused (#2328).

## Installing with your own git settings

- The installer no longer stops at step 4 when your global gitignore lists `.claude/` or `CLAUDE.md`, or when your commits are signed and the signer cannot ask for its passphrase. Your git settings are not changed. In an agent folder from before the run, files your global gitignore hides stay out of the commit, and the installer names the folders they are in. If the first commit still fails, the installer says so and finishes (#2206).
- With a newer git, the installer could still skip the first commit in your agent folder when your global gitignore hides a whole folder there, such as `.claude/`. It now makes that commit and leaves the hidden folder out.

## Finding notes by a two-letter word

- Memory search now finds notes by two-letter words such as HR or QA. Before, without the optional meaning search, it said nothing matched and that the search worked. If your question has no word it can look up, it now says so. The setup kit is now version 1.2.8-cli (#2198).

## Uninstalling keeps your changed scheduler copy

- If you changed the copy of the scheduler that an older setup kit made (`~/.local/share/talos/chronos`), `./uninstall.sh` now keeps it and says where it is and what changed. Before, it deleted the folder with your edits (#2219). The setup kit is now 1.2.8-cli.

## A message the agent was working on when the lid closed

- If the Mac sleeps for hours while the agent works on your message and the turn then ends without a reply, the agent is now told once more to answer, as it is without the sleep. Before, the message was written off and you heard nothing (#2269). The setup kit is now 1.2.8-cli.

## A reload while pairing

- If the pairing page reloads after you pasted a setup link, it still shows the four words to compare, and a first pairing still opens the Welcome step. Before, the words were gone and you landed on Home without it (#2209).

## A thread's own agent connects while the Mac app's record is out of date

- On the Mac, a thread's own background agent can connect to Talos while the app's own record is out of date, as long as the background helper that started it is still running. Before, Talos turned the agent away until the app updated its record (#2275).

## Relay: a re-pair under a new passkey drops the device's push addresses

- Pairing again under a different passkey also removes the browser and Home Screen notification addresses that device had, so an address someone else added with a stolen session stops getting your notifications. Talos adds your own again when it opens (#2212).

## Removing the app's data also stops its background helper

- `kit/uninstall.sh --purge-app` now stops and removes the background helper, and a relay you ran on this Mac, before it deletes the app's data. Before, it said "Done" and the helper started again at every login. If a job will not stop, the data is kept and the command that turns it off is printed. It also tells you if the app is still set to open at login, names what Talos saved in your Keychain, and gives one command that deletes that. The setup kit is now 1.2.8-cli (#2207).

## wiki-search.sh finds notes in the owner's own examples/ folders

- The exact-word wiki search follows the same rule, so it no longer skips your own `examples` folders either (#2312).

## Gmail and Google Calendar without a pasted script

- Talos no longer asks you to paste a Google Apps Script for Gmail, Google Calendar or forwarded email. To bring them in, add a Zapier, Make or n8n integration, which signs in to Google itself; its setup now says how, including the `Idempotency-Key` header that keeps two mails or events with the same text from counting as one. If you already connected one with a script, it keeps working and its page says what to use if it ever stops. Gmail on a work account still uses the script, because no other route has the work switch (#2180).
- Two webhooks whose `Idempotency-Key` differs only after 200 characters, which a long calendar event ID can cause, no longer count as one (#2180).

## A silent relay no longer reads as an expired file

- With the network down, Download no longer says a file has expired. It, and the cards for files, PDFs, pages and videos, now say the file couldn't be opened here and try again by themselves until the network is back (#2299).

## Keep unsaved AGENTS.md words when a reload finds the file too large

- If you press Reload with unsaved words and AGENTS.md is now too large to edit in Talos, your words stay in the editor and a message says so. Before, they were gone (#2300).

## The nightly dream job leaves a note's own characters alone

- When the dream job adds a link to a wiki note, it no longer damages a note saved in an older encoding: it skips that note and says which one. Windows line endings are kept too, and undoing a night brings the note back exactly (#2185). The setup kit is now 1.2.8-cli.

## Notifications stay off for the visit when browser storage refuses writes

- The same now holds when the browser's storage is full or blocked: after a failed "Turn on notifications" the card stays and Settings reads Off, and after "Turn off" notifications stay off until you reload the page. Before, Settings went back to On (#2298).

## Notes marked private stay out of the name index

- A note you marked private no longer slips into the name index when the mark sits behind a quoted value that runs over several lines, or is written as `private: yes`, `archive: yes`, `visibility: private`, a tag such as `private` or `confidential`, or `status: private`, even when a stray quote comes before it. A mark placed right after the header counts too, but only with a plain value such as `private: true`, so a first line like `Status: **green**` or `Archived: 3 boxes` stays visible. Notes with a long wrapped title or ordinary words like "private equity" stay visible (#2049).
- A tag that is exactly `private`, `confidential`, `archived` or `superseded` now keeps a note out of the name index. Your agent still finds the note when you ask about it (#2049).
- The dream cycle now treats a note as frozen only by its own top-level `status:`, not by a task or quoted text inside it.

- A note with an unclosed quote in its title no longer disappears because of an ordinary body line like `Status: **green**`, and a mark written with a quoted key or in an unclosed tag list now counts.
- If the name index was written by an older kit, an update no longer replaces it with an empty one.

## Cards say whether an app's action ran

- When an app's action fails after you approve it, the card now says whether it can have run: "did not run" only when the app's server never got the call, and otherwise that it may have run and to check before asking again. An action that the app itself reports as failed no longer shows as done (#2282).

## Signing out of an app's server

- `talos-app apps logout <server>` now reaches Talos while it is running. Before, an open app kept using the old sign-in, and a token refresh could store it again. Now no new call uses the old connection: it closes within seconds, or when a call the server already has ends. After `apps login` or `apps scan`, the next call uses the new sign-in or settings (#2283).

## "Allow once" cards for connected accounts

- When one of your "ask me first" rules stops a call to a connected account, the card now shows the call's description too, and your yes covers only that description. Before, it was left off the card, and the agent could send a different one after your yes. A call too long to show whole gets no card, and you answer Claude Code's own prompt instead (#2143).

## Turning an app off while a scan is open

- If you turn an app off with `talos-app apps revoke` while `talos-app apps scan` waits at a prompt, the app now stays off, and the scan says so. Before, the scan approved it again when it finished. The same goes for an app you had just approved in that scan and then turned off: if it was not approved before, `apps revoke` still answers that nothing approved matches, and adds that the open scan turns it off when it finishes. An app Talos marked for re-approval in the meantime keeps that mark (#2284).

## A full disk no longer cuts your running sessions

- When your Mac's disk filled up while your agent was in a turn longer than a minute, the part of Talos that runs your agent and your threads stopped, and every running session was cut. Now the turn goes on (#2170).

## An opened search result says where it is from and has a way back

- When you open a message from search, the screen now shows the thread's name and a back arrow to your results, also when you searched from the sidebar or the phone menu. The line under it says which thread and day the message is from, instead of "You're up to date" above an old message (#2367).

## A page put back to an earlier version says so in its thread

- When your agent publishes an earlier version of a page again, the thread now shows "Updated the page", as it does for any other change. Before, the page changed back and the thread said nothing (#2158).

## A snoozed approval comes back before it expires

- When you snooze an approval, it now comes back after an hour or five minutes before it expires, whichever is sooner. Before, one that lasts an hour or less expired while it was hidden. With under six minutes left, Talos no longer offers Snooze on it (#2396).

## A snoozed Inbox item always comes back

- If you snoozed an Inbox item that was almost a week old, the server deleted it overnight and it never came back. A snoozed item now stays until it wakes, and then for the usual week. One snooze can last up to 30 days (#2397).

## "Sign out" and "Disconnect this Mac" say how they differ

- In the Mac app, each of the two now says what the other doesn't do: signing out of the Talos window keeps this Mac as one of your approved devices, and Disconnect this Mac ends that. When Talos can't tell which device the window is, it asks in plain words which devices it would disconnect, and that each then needs a new setup code (#2389).

## A note with one very long word no longer holds up your agent

- If a note holds one very long word, such as a pasted key, hex dump or encoded file, Talos no longer stops for many seconds each time it starts. Before, your Mac could look offline in that time (#2317).

## An SVG that opens with a comment shows

- An SVG picture your agent sends now shows when the file starts with a comment. Before, the thread said it couldn't load and that your Mac may be offline. One that already failed has to be sent again (#2157).

## Removing a device while it pairs again

- If you remove a device at the moment it is pairing again, your Talos server now refuses the pairing and your Mac is not asked about it. The passkey the device was pairing with is usually deleted too, but not when another paired device uses it. Before, that passkey could still sign in, though it only reached the "waiting for your Mac" notice (#2213).

## An update no longer drops a terminal quote waiting in a draft

- When a new version of Talos is out, the page no longer reloads by itself while a draft holds a terminal quote, a card has an answer or edit you have not sent, or there are changes you have not saved in Settings > Agent, on a thread's Overview page or in a scheduled job. Before, coming back to the app could lose them. The Reload button is still there (#2172).

## Restart agent works while your agent is stuck starting

- If your agent hangs while it starts, for example after your Mac restarts, Talos updates or you press Start, Restart agent now ends that start and begins a new one. Before, nothing happened until the start gave up, up to 15 minutes later, and your tap was then dropped without a word. A Stop you pressed still wins. This covers an agent that runs without a terminal window. Work that an update cut off is not continued after such a restart; send your message again.
- If a restart you asked for comes too late to act on, Talos now tells you once in your main thread that it did nothing (#2338).

## A refused upload says why in Files and Share

- When Talos refuses a file you upload to a thread's folder or share from another app, the app now gives the reason, for example that the daily upload limit is used up. Before, it said the upload didn't arrive or couldn't be sent, and to try again (#2335).

## A thread whose folder was missing

- When a thread's folder is missing (a drive that isn't connected, a new Mac), its card and its status now name the folder. Once the folder is back, your next message starts the thread again with its conversation kept. Reopening Talos does too when a message is still waiting for it, and Restart is offered next to Start fresh (#2422).

## "Seen" arrives after a short connection cut

- If your agent read a message while your Mac's connection was down, the message stayed on "Delivered" for good, even after the reply came. Now it changes to "Seen" when the connection is back (#2156).

## A message to a thread that waits for a free slot is no longer dropped early

- When all your sessions are busy and a thread already waits for a free slot, a new message to it now gets its own two minutes. Before, it could be dropped almost at once, so the thread started without being told about it. The message is also saved right away, so a bridge restart during the wait no longer forgets it (#2179).

## Page cards and the terminal say only what is true

- A page card no longer shows a Share button that could not be pressed, or the line that sharing comes later. It still says who can open the page (#2386).
- While you watch a terminal, the line above Switch to typing now says only "You're watching." Before, it told you to close the view and open another card, which is what the button does for you (#2386).

## A long draft on an iPad is no longer cut through a line

- With the keyboard open, a long draft in the message box now shows whole lines on an iPad too, at every text size. The last one could be cut in half. An iPhone already showed whole lines since its message box became one line (#2355).

## Help sends you to the right place for Settings and bug reports

- On a phone, Help now says that Settings, Threads and Report a bug are at the bottom of the screen, and under Open menu in a thread. It names Settings → Help & updates → Report a problem instead of a Bug reports page that is not in the list (#2366).

## Notices at the top of a thread fit on a phone

- When your Mac or your phone is offline, the notice at the top of a thread now fits on a phone: "Your Mac is offline. Last seen 2 h ago." and "You're offline. Messages send later." Longer notices take two lines there instead of being cut after one. Why the Mac is offline and what to do are behind More.
- "Load earlier messages" goes away while your Mac is offline and holds the rest. The line that says they load when it is back stays (#2352).

## Quotes, tables and code are easier to read on a phone

- A reply that quotes a formatted message now shows its words ("Hotel comparison") instead of the raw marks and table bars. So do a thread's activity list and the banner for a new reply.
- A wide table or code block fades at its right edge while there is more to scroll to.
- A code block shows its language at the left, and Wrap and Copy stay in place while the code scrolls. On a touch screen both are 44 px tall with a gap between them (#2354).

## Notices stay off the header and don't move your list

- The notice that a reply arrived in another thread now sits just under the header, also when you change screen while it shows, so the menu, the thread's name and search stay in reach.
- After Done or Snooze, Undo floats near the bottom, centred on the content. The Inbox list no longer jumps down under your finger. In a thread, the button that jumps to the latest message moves up while Undo shows (#2369).

## Why your agent stopped, and what it is doing, in full

- When a thread's own session reaches the usage limit, one full line above the message box now says so and when the limit resets, with Details. Before, a phone showed only "Needs you" (#2351).
- While your agent works, the line under the thread now shows the step alone, on up to two lines and in plain words such as "Running the tests", not a cut-off command (#2351).

## Settings say why a page is locked, and when a save failed

- While your Mac is offline, every Settings page that is locked by it now says so at the top. Before, Notifications, Voice, Storage and others only went dim.
- In Notifications, a save that failed is shown in red with "Couldn't save. Try again.", and a control is dimmed while its change is being saved. A second choice in "Show thread names" made meanwhile is saved next.
- Share from other apps no longer says "No share links yet." when your links could not be loaded. It offers Retry instead (#2364).

## Client secrets for added tools

- A client secret you type for a tool now reaches Claude. Before, Talos saved it but Claude never read it, so signing in failed with nothing saying why. Adding a tool from "Use tools you already set up in Claude" that has a client id now stops to say a client secret may be needed, with a place to type it; you can leave it empty. If Claude can't take the secret, the sign-in doesn't start and Talos says why. The secret is cleared from Claude after you remove the tool, unless your own Claude setup has the same tool. A client secret can't be used with a tool that also has headers, or whose web address may hold a key (#2121).

## More work for a linked agent after its result

- After a linked agent sends its result, your agent can now give it a new task on the same job. Before, that was refused and the follow-up had to start over (#1590).

## Linear issues assigned to you

- Issues assigned to you in Linear now arrive when you set Linear up with just the API key. Before, they were dropped with no error unless you also typed your Linear user id, which setup called optional. Talos now asks Linear whose key it is during setup. An id you type still wins, and leaving that box empty when you paste the key again goes back to the key's account. If you connected Linear without a user id before this, disconnect it and set it up again, because Talos no longer has the key (#2277).

## A thread stops waiting for you once you answer its card

- A thread your agent marked as needing you leaves the bell once you answer its last open card, in the app, from a notification or on the Mac itself. Allowing a permission doesn't count as that answer. Before, it came back to the list until you replied or tapped Mark done. If the card ran out before your Mac got the answer, for example while it slept, the thread comes back to the bell (#2415).

## Signing a paired phone in again

- A phone you already paired that signs out and signs in with a new setup code now stays paired when nobody is at the Mac. Before, the Mac asked about the four words again, and ten minutes of silence unpaired the phone. The phone has to prove it holds its key; anything else is still asked about. If you left an older question about the same phone open and then said yes to a newer one, the older one is closed and can no longer unpair it. You get a "New sign-in to Talos" notification and a note in the thread, and the Mac says the device signed in again (#2144).

## Long standing rules on a review card

- The card that asks you to approve a scheduled job changed outside the app now knows whether the job's standing rules were cut. Rules of exactly 16 KiB count as whole, and when longer ones are cut, approved rules past the cut are no longer shown as removed. Approved rules the card cannot match to the cut text are listed, so one that was taken out is always there to see (#2140).

## The top of a thread

- On a laptop with the agent panel open and on a tablet, the top of a thread now stays on one row. Where it is short of room, the pane buttons, the chat width and Browse turns are in the ⋯ menu. Only where the large text sizes leave no room beside your usage does it take more rows, so the thread name still shows (#2350).
- On a phone with large text the thread name no longer disappears: Search, Browse turns and, if needed, Library move into a ⋯ menu (#2350).
- The details of a thread's own agent stay open when a card arrives or the agent finishes. With large text and a card waiting, they open from the ⋯ menu (#2350).
- While your Mac is offline the status says "Mac offline" instead of "Idle". Where only the small mark fits, as on a phone, the mark is a struck-out ring (#2350).

## Opening a card that is gone

- Tapping a notification for a card that was already answered or replaced now opens your main thread and says so: "That card is no longer waiting. It was answered or replaced." Before, you landed on Home with no explanation (#2379).

## Cards say how much is hidden

- A card with a long email, post or formatted text now shows 12 lines instead of 6, and its link says how much is left: "Show all, 14 more lines". Formatted text is cut under a whole line, with a fade. Before, you could send text without being told that part of it was hidden (#2374).
- A permission card prints a short command once. The "Ends with" line now shows only when the command does not fit in its box (#2374).
- Smaller fixes on cards: To, Subject and the other facts line up at every screen size, the top line no longer repeats the name of the thread you are in, "Needs you" stays on one line, the menu dots sit level with the title, and "View details" shows only when there are details (#2374).

## Question cards

- A question card you answered folds to one line that says what you answered, or what came of it, and no longer says "Needs you" (#2375).

## Side chats from your phone

- You can now start a side chat on a phone: press and hold a thread in the menu or the Threads list and choose **Start a side chat**. Before, the only button for it was in the header on a wider screen (#2357).
- The side chat sheet stays open, with the name you typed, when your Mac goes offline for a moment. Before, it disappeared and came back empty (#2357).
- The menu you get by pressing and holding a thread no longer touches the edge of the screen (#2357).

## Schedules, tabs, effort and the agent's name

- On a phone, a schedule now shows when it runs on its own line under the name, whole. Before, the time was cut off. A job's state is now a word, such as Waiting, instead of two small marks, on every screen size (#2358).
- The focus outline on a tab now shows on all four sides, and the effort choices in the agent panel sit three to a row, so "medium" no longer touches its lines (#2358).
- Behind the curtain, every tab of a thread's Overview, the Schedules list and Settings › Thread agents now call your agent by its own name instead of "Main", "the main agent" or "the main session". Some other screens still use the old names (#2358).

## Settings pages are easier to read

- Each Settings page now has the same name as the link that opens it. Before, Connection details opened a page called Health, for example. The notice about your Mac, the Mac app's setup and the guides use these names too (#2363).
- On a phone, Appearance no longer promises keyboard shortcuts, and it leaves out Chat width, which does nothing there. A lone link to the page you are already on is gone too (#2363).
- Text on the Agent page no longer touches the next heading or button. Change timezone under Quiet hours is easier to tap, and the choices for work system events are short enough to read on a phone and at the Largest text size (#2363).

## Voice words on a phone

- Listen on a Mac with no voice now says "Your Mac has no voice yet." with a link to Settings > Voice, in place of an instruction for a file on the Mac (#2365).
- Settings > Voice and Storage say "your Mac", the voice download asks for 1 GB, and Always and Never each say in one line what they do (#2365).

## Schedules on a phone

- On a phone, the Schedules header keeps a full-size New button, and Pause all is in the … menu beside it. A job's name wraps to two lines with when it runs on its own line, and Edit is on the job's page. The title on the job's page wraps to two lines instead of being cut at one. On every screen size, a run report is now formatted like a chat reply instead of showing raw marks such as "##" (#2381).

## Setting up a new Mac after the old one died

- Messages you sent while the old Mac was dead now wait until you pair your phone with the new one, and then reach your agent. Before, the new Mac threw them away as "signature check failed". This includes a Reply typed in a notification. The app says the message is waiting and that the phone must be paired. If a message is still waiting on day 6, a notification asks you to pair the device before the relay drops it (#2223).

## Linked agents when their list is damaged

- If `peers-inbound.json` cannot be read, or an entry in it is damaged, messages from your linked agents are now held and you are told, again if you change the file and something in it is still wrong. They arrive in order once the file is fixed. Before, they were lost without a word, and the next link you made deleted the damaged entry (#1856, #2136).
- If that file is damaged while a link is being finished, the link now goes on after the repair. Before, it ended with "didn't finish" (#2136).
- A held message from an agent you removed meanwhile is no longer shown after the repair: before it is handed over, Talos asks your relay whether that inbox is still there, and drops the message if it is not. If the relay cannot be reached, the message stays held. `talos-app peer remove` now says so, and ends with an error, when no good record of that name was removed and a damaged entry that may be that agent stays in the file (#2136).
- Past 500 held messages, a new message from the same agent waits behind the older ones, and one agent's damaged entry no longer holds back another agent's messages. When more than 1000 are held and the oldest are forgotten, that is logged once (#2136).

## A thread goes back to the SDK after you close its terminal, whatever the agent changed

- If your agent made, renamed, archived or added a plugin to any thread while you had a terminal open on an SDK thread, that thread stayed on the terminal runtime after you closed it. Now it goes back to the SDK (#2235).

## A thread keeps its conversation when its saved-sessions file could not be read

- If the file that remembers each thread's session can't be read while Talos starts on your Mac, a thread now goes on with its saved conversation at your next message after the file reads again. Before, it started a new conversation and forgot the old one. While the file can't be read, Start fresh says that is why nothing starts, and a thread you switch to the terminal says that it waits for the file (#2177).

## A card that expires while the server's disk is full no longer stops the server

- If your server's disk was full when a card reached its expiry time, the server stopped, and stopped again after every restart, so every device showed "disconnected". It now stays up, tries again, and expires the card once there is space. Your devices also hear that your Mac went offline, and when.
- If your Mac disconnects while the disk is full, it may not reconnect until there is space (#2228).

## Your main checkout's file rules now hold in its worktrees

- A thread that works in a linked git worktree now follows the path rules under `deny` and `ask` in the main checkout's `.claude/settings.local.json` and `.claude/settings.json` at the same paths of the worktree. Before, a rule such as `Read(./.env)` covered only the main checkout's own `.env`. If those rules leave a thread no place to write its notes on where it is, the thread does not start and Talos says why. Threads that run in a terminal on the Mac do not follow these rules in a worktree yet (#2174).

## A settings change your Mac refused no longer shows as saved

- When you saved a setting just after opening the app or reconnecting, and another change (a settings card you approved, for example) reached your Mac first, the app could show your change as saved although the Mac had refused it. Now the app waits for the Mac's answer to your own change, and tells you when it was refused (#2011).

## A config.json with too many threads is no longer overwritten

- If you edit or restore `config.json` so that it holds more than 40 threads while Talos is running, Talos does not take the file, and it now also leaves it as it is. A settings save is refused and says why until the file is back within the limit. Before, the next save replaced the file and the added threads were gone from it (#2234).

## Linear and Calendly setup stays with Linear and Calendly

- While setting up Linear or Calendly, Talos no longer follows a redirect to another address, which could have been sent the secret that signs your events. Setup now stops and says it could not set up the webhook (#2432).

## A thread on the Agent SDK says what its session started without

- When a thread that runs on the Agent SDK starts without an MCP server on its list, without its folder's own Claude Code settings, or with the extra lock changing what it may use, it now says so in the thread, as a terminal thread already did (#2316).

## The first message after a night of missed sign-in cards brings a new one

- If Claude's sign-in lapsed while you were away and nobody used the three sign-in cards, your first message now brings a new card. Before, it could be answered with "sign in on the computer" and no card, and only a second message brought one (#2406).

## `apps login` works again after a server has dropped your sign-in

- When a connected app asks you to sign in again because its server no longer accepts the stored sign-in, `talos-app apps login <server>` now offers the sign-in page. Before, it stopped with "the sign-in could not start" every time. It also works with servers that accept only the exact callback address they registered (#2413).

## Quit during a phone restart

- If you tapped Restart for a disconnected agent, quit Talos while the agent was still stopping and opened it again, the agent could come back still disconnected, or without its Talos tools. Now it comes back connected (#2433).

## The "blocks the live connection" notice goes away when the network does

- When a network that seemed to block Talos's live connection goes away completely, the banner no longer changes from "may be blocking" to "blocks" on a very slow connection, and it now says "Can't reach your server" even if you keep switching away from Talos for a moment (#2407).

## Answering one card, then the next

- After you answer a card in a thread, the thread no longer jumps to the answered card and away from the ones still waiting.
- A waiting card that stays where it was now takes your next tap. Before, that tap could be dropped with nothing shown, because the few pixels a card slides in by still counted as a move.
- Still open: a card that shifts because the one next to it closed takes no tap for about half a second, and nothing says so (#1769).

## A late card on a full disk

- When your Mac comes back after an outage, the relay waits a few seconds before it rings "Needs you" for a card that was made while the Mac was away. If the server's disk was full at that moment, the relay stopped. It now stays up and still rings. While the disk stays full that card is not rung again; once space is back it may ring one more time (#2228).

## An app action that timed out no longer runs later

- When you approved an app action just as the app's sign-in had expired and its sign-in server was slow, the card could close as timed out and the action was still sent afterwards. If you had approved it again, it ran twice. Talos no longer sends an action once its card has timed out (#2412).

## Sent words stay sent, and drafts in another window stay put

- If your device could not read your saved draft just as you pressed Send, part of the message you had sent could come back in the box after a reload. Talos now tries the read again (#2191).
- If those sent words did show up in the box again and you deleted them, they now stay deleted (#2191).
- A draft you wrote in another window is no longer lost when that read hangs and you switch threads and back in the meantime (#2191).

## App pages and heartbeat posts survive a busy moment on your Mac

- When your agent shows a newer result in an app page and that fails, the page you had open now stays open. Before, it was closed even though nothing replaced it. Your agent is also told plainly that nothing was shown and how to try again (#2163).
- A heartbeat post is no longer lost if Talos stops at the very moment it is saving the post. It is sent when Talos is back (#2163).

## Stop works at once while the connection to your phone is starting

- Stop and Restart could take about a minute when the bridge, the part that connects your Mac to your phone, hung while it started. Now Stop works at once and Restart no longer waits for the start that hangs. Talos starts the bridge again on its own so your phone can still reach your Mac (#2436).

## Scheduled jobs always use the Mac's clock

- If you set `TZ` in `bridge.env`, Talos no longer uses it for scheduled jobs. The app and the background scheduler now agree on when a job is due. Jobs that run in a thread may start at a different hour than before, so check their times (#2086).

## A reviewed job says when events no longer start it

- When a scheduled job was changed outside the app and lost its last event trigger (file, mail, GitHub or webhook), the card that asks you to approve the change now says that the job no longer starts on events. If it has no clock schedule either, the card says that nothing starts it by itself. `talos-app schedules adopt` says the same before it asks. For a job that runs a command or only in your live session, the card says how many triggers the approved version had, that this one has none, and that as it is now an event could not start it (#2439).

## One notification when Talos parks your threads at the plan limit

- When your plan limit is close and Talos parks your threads by itself, your phone now gets one notification for all of them, in Inbox. It says what happened and, if known, when the limit resets. You get another only if a second limit fills up and makes that time wrong, if Talos parks your threads again after the full limit has reset, or if you change the mark at which Talos parks everything. When Talos doesn't know the reset time, it counts 5 hours instead. Terminal threads that the Mac app runs still send their own notifications as well (#2420).

## A removed agent's old secret stays gone

- After you removed a linked agent, a read of its saved secret that was still waiting could copy the old secret back into the key store. Talos now checks again that the agent is still linked before it keeps the copy, and takes the copy back if not. It never deletes a copy it can't be sure about: if your settings can't be read, or the key store refuses an answer, the copy stays until the next read can tell (#2162).

## Whole words in the phone's bottom bar

- The labels in the phone's bottom bar are no longer cut, on a small phone or at the largest text size. They grow with your text size up to 14 px, or less on a narrow phone, and Report a bug is now just "Report" there. The unread badges stop growing too, so they no longer crowd the next icon (#2356).

## The Integrations page

- The Add an integration button is no longer cut off at the largest text size: it moves under the title when there is no room beside it. A new link, Give your agent a tool, opens the Tools tab, where you add one. Before, the page said your agent's tools are set up in Claude Code. Integrations and Health now line up with the other settings pages (#2359).

## Ask-first rules and everyday spellings

- The "ask me first" rules now catch connector tools with a hyphen, digit or dot in their name (`send-email`, `delete-a-block`), and the everyday forms of a deploy, push or release: `npx`, `bunx` or `pnpm dlx` in front, `VAR=value` in front, options such as `git -c` and `kubectl -n`, and a command split with a backslash. Before, these ran without asking in Auto and Bypass all. "Always allow" covers the new forms too, and a force-push to main in these forms is refused like the plain one. The setup kit is now 1.2.10-cli (#2151).

## Pasted commands stay exactly as you copied them

- In the Mac app, the message box no longer turns straight quotes, dashes and three dots into curly quotes, long dashes and "…", so pasted commands, code and tables arrive unchanged. Spell check, autocorrect and macOS text replacements are off in that box too, because macOS switches them together (#1624).

## A Homebrew update no longer keeps your agent from starting

- After Homebrew updated bun and cleaned up, Talos's background helper could fail to start after the next restart of your Mac. It now uses a path that stays the same across updates, and an existing setup is moved over by itself (#2428).

## The menu at the top of the screen keeps its Talos items

- The menu at the top of the screen, beside the Apple logo, could turn into a plain Mac menu after Talos started and stay that way for minutes: no Settings, no Quick message, and Command-comma and Command-N did nothing. Talos itself was making that menu be redrawn about once a second; it no longer does. Once a second does not explain the long outage on its own, so something else may add to it. If the menu is still replaced, Talos usually puts its own back within a few seconds; if the replacing goes on for longer than about 45 seconds, it can still take minutes.
- Opening the menu under the Talos head no longer makes Talos wait before it puts the top menu back.
- While you have one of the top menus open, Talos waits before it changes anything, for up to 30 seconds.

## The Mac app says version 0.1.46

- The entries below, down to version 0.1.45, are new in this version.

## Every thread opens at its newest message, and stays there

- Going into a thread could leave you a few messages up, with the ↓ button showing: when buttons or a card were on screen and more arrived, or when fonts, pictures or diagrams were still loading. Now every open lands at the end and stays there until you scroll up: switching threads, a reload, starting Talos, a notification, or picking the thread you are already in (#1774).
- The buttons under a question are never cut off: not in a thread with a picture further up, not when a new question comes in, and not when the message box or the window changes size.
- After you opened a thread from a card link, your own messages and the answers stayed below the screen. The thread now follows them again (#1529).
- A button that has just moved still takes no tap until it has been still for a moment.

## The Mac menu says "starting" while your agent is coming back

- Right after you restart your Mac or open Talos, the menu says "Talos is starting your agent…" while your agent comes back. An agent you stopped yourself shows as off.

## The Mac menu counts what the page counts

- The number of things waiting for you in the Mac menu is now the same as "Needs you" in the Talos window. Two cards in one thread count as 2, and a thread that is waiting for you without a card is counted too, so the menu no longer says "Talos is working" then. A card you snoozed is not counted.

## A short, plain menu under the Talos head

- The menu now says in one line how things are, with at most one button under it to fix it. Below that: Open Talos, Send a quick message, Restart my agent (hidden while Start my agent is showing), Settings and one Quit, set apart by a line.
- "Settings" now opens the Settings inside the Talos window. When that page cannot help (no server, signed out, or it will not load), the Mac window opens instead.
- The Mac window is now called "Mac Permissions & Startup". It has its own item in the menu.
- Moved, not removed: Start and Stop, the agent's notices, Help, About, Check for Updates and Connect a phone are in that window, and so are the tools that were under Advanced.
- Without a Talos server, Phone & Mac now says a phone needs one first and offers to join one (#2347).
- The list of threads under "Talos character: status" is gone. Choose Open Talos to see them.
- To end your agent when it would keep running after Talos quits, press "Quit Talos and stop my agent" in Mac Permissions & Startup → Your agent. A thread that runs without a window may keep running.
- Cards waiting for you show in the menu ("2 things are waiting for you") with a button that opens them.
- A notice in Mac Permissions & Startup now has a Dismiss button.

## Fewer false alarms about messages that arrive fine

- "Waiting for <agent> to pick this up…" now appears after 15 seconds instead of 2. Most messages are picked up in about 5 seconds, so the line showed on nearly every one and looked like something was wrong.
- "Stopped to ask you something" now appears only after the thread has been still for 2 minutes (it was 3 seconds), because most of the time the agent simply went on.
- A message sent while a thread restarts, or while its screen is one Talos does not type into, now waits up to a minute before you are asked what to do with it, since most of these clear by themselves. The card now starts "Your message hasn't reached <thread> yet. It stays queued."

## A settings or schedule change that fails now tells you

- When you approved a settings or schedule card, for example from the lock screen, and it then could not be applied on your Mac, nothing told you. Now the thread gets one line that says it hit a problem and what is known about it, also when a restart interrupted the card. A failed schedule is also no longer reported to the agent as applied.

## A slow photo upload is no longer cut off early

- A photo or file upload on a weak connection could be stopped after 15 seconds without data, while the app still waited 30. The relay now waits 45 seconds before it gives up on a stalled upload.

## A setting you had not set yet can be approved

- Approving a settings card for something with no value yet (for example the work alert thread, or a Mac app switch) no longer fails as unreadable. The card now says "not set" for the old value (#2233).

## The Mac app says version 0.1.45

- The entries below, down to version 0.1.44, are new in this version.

## A muted thread no longer hides another thread's notification

- When events for two threads arrived together and the first thread was muted or set to "needs you only", your phone stayed silent for both. Now you are notified for the first thread that allows it (#2188).

## A thread that stops taking messages

- A thread no longer stops taking messages when Claude Code shows its new "restart to apply" update notice. And when a thread does wait because of something on its screen, Talos now says that restarting it usually fixes this and keeps the conversation, and that Restart is in the thread's settings, under "Its own agent" (#2429).
## "Is waiting on you" reaches a phone that was offline for hours

- When a session waits on you while your phone has no signal, for example on a flight, the notification is now kept for 12 hours instead of two. If the wait ends first, the notification can still arrive.
- If the push service refuses a notification about a waiting session or a card that needs you, Talos now keeps trying every hour while it is still open. Before, it gave up after about 15 minutes (#2425).

## Restart your agent from Home

- When your agent is disconnected but your Mac is on, Home and Health now say so and offer Restart, as a thread already does, instead of telling you to wake the Mac. On a network that blocks Talos's live connection, you see only that, not a second notice about the Mac (#2414).

## Parking at the plan limit no longer rings your phone for every thread

- When your plan limit is close and Talos parks your threads by itself, each thread still says so, but without a notification or an unread mark. A Park you pressed is confirmed as before. Terminal threads in the Mac app still notify (#2417).

## A tapped notification keeps its thread on bad signal

- If you tap a reply notification while there is no signal for a moment, or while your server restarts, Talos now keeps trying to open that thread and offers the thread list as a way out. Before, it opened Home and the thread was lost (#2402).

## A notification that is tried again rings only the device that missed it

- When your iPhone could not be reached, Talos tried again and rang your browser each time as well: up to five times for one waiting session. Now only the device that has not had it rings. This covers cards that need you, "is waiting on you", the summary after quiet hours and the alerts about your Mac (#2401, #2408).

## Your agent reconnects by itself after a longer fault

- If the part of Talos that connects your agent to your phone can't start again, your Mac now keeps trying every 15 minutes. Before, it stopped after about three minutes, and you had to use Restart agent (#2409).

## "Your Mac session stopped" reaches a phone that was offline

- The alerts that your Mac's session stopped, that the Mac is back and that your messages have not reached it now wait 12 hours for a phone without signal, for example on a flight. Before, they were gone after an hour and nothing followed. "Mac is back" replaces "Mac session stopped", and comes once the connection has lasted two minutes.
- If the push service refuses one of these alerts, or "disk is nearly full", Talos tries again (#2408).

## A waiting session is no longer silenced by an old card

- When a session has waited on you for ten minutes, your phone is now told even if an older card is still open in that thread. Before, one forgotten card kept every later "is waiting on you" quiet. A card made for that same wait still counts as its notification, so you don't get two (#2401).

## Networks that block the live connection

- On a network that lets web pages through but blocks Talos's live connection (some hotel and office Wi-Fi), the banner now says so and how to get around it: your messages are kept, and another network such as mobile data works. Before, it said it could not reach your server, or nothing at all if the app was opened there (part of #2320).

## A sign-in card nobody took

- If Claude's sign-in lapses while you are away and the first sign-in card runs out, Talos now offers it again, three cards in all, and starts the waiting threads once you have signed in. Before, a second card often never came, and signing in did not start the thread (#2297).

## Cards that move under your finger

- A tap on a card or choice that has only just appeared, moved or come out from under a sheet now does nothing, so it cannot answer something you have not read. The thread keeps a waiting card in place; Jump goes on past it (#2336).

## One-line message box on the phone

- On a phone the message box is one line when empty, with + and Send beside the text; it grows to six lines with both staying at the bottom edge (#2332).

## Photos still loading in the iPhone app

- In the iPhone app, a photo or file you picked that is still loading (for example from iCloud) now shows "Getting your photo…" in the message box, and Send waits for it. Before, your caption went out alone and the photo turned up in the box afterwards. Tap Stop waiting to send without it; if you switch threads meanwhile, the photo still goes to the thread you picked it in (#2333).

## Restart a disconnected agent from your phone

- When your agent is disconnected but your Mac is on, Settings → My agent & threads on the phone and web now has a working Restart agent button, and the banner links to it. The phone says when the Mac was asked, when it is restarting, and when the agent is back. If the Mac itself is offline, it says so and shows no button. Only a device you paired can do it, and not more than once in two minutes. The Mac and the server both need this update. An agent that runs in the terminal also needs the Talos app open on the Mac (#2181).

## Wake-ups in Schedules after a trip

- Schedules shows a wake-up your agent set at the time it will really happen, also after the Mac changed time zone. It no longer says it is waiting for the agent while it is only waiting for its time (#2291).

## One-time reminders after a trip

- "Remind me in one hour" now comes in one hour when the Mac has moved to another time zone and Settings still has the old one. Before, it could come hours late, run at once or never. The agent can give a one-time job's time with its UTC offset. When it leaves the offset out and the two time zones disagree, Talos refuses the job and shows the agent the time on both clocks. It also refuses a time that has already passed, or a day on which that job has already run. If the Mac changes time zone while a one-time job's card is waiting, approving the card saves nothing and says to ask again (#2201).
- Saving a one-time job too late for it to run, from a card or from your own schedule form, now says so and saves nothing. Before, it said "Saved." and the job never ran. If the job can still start, the card says it runs now instead of naming a past time as its next run (#2201).

## Schedule times say whose clock they use

- When your phone and your Mac are in different time zones, the schedule form, its Saved screen and a job's page name the Mac's clock and give the time on both, for example 3:00 PM New York time, 2:00 PM where you are (#2202).

## Closing the lid during an update

- Closing the lid during an update no longer undoes it. The time your Mac spends asleep no longer counts against the update's time limit (#2301).

## Unread counts of deleted threads

- A thread you archived with unread replies and then deleted no longer counts on the app icon or in the phone menu (#2248).

## Threads say what Park, Restart and Start fresh did

- Park, Restart and Start fresh now say in the thread what they did, also for threads that run without a terminal (#1863).

## The first-chat tip

- On a new setup, the first-chat tip now waits until setup has left Home, so you get to read it (#2240).

## Page cards after a dropped connection

- A published page's card that could not load shows up once the connection is back. Before, it stayed missing until you left the thread and came back (#2249).

## Recall after you change a note

- When you correct, delete or move a note, your agent no longer quotes its old text (#2192).

## Starting a crashed thread again

- Restart, Start fresh and Resume now work at once after a thread's agent crashed several times. Before, they said the thread was starting, but nothing started for up to 15 minutes (#2169).

## Unsent answers on a card

- Answers you picked or typed on a card and did not send yet are still there after you look at another thread (#2168).

## Editing a scheduled job twice

- Editing a job a second time in one sitting can no longer put its old prompt back over a newer one (#2166).

## Replies when the connection stalls

- When the connection stalls, a thread's agent now hears that its reply is queued. Before, it could be told the reply might be lost, though it arrived later (#2155).

## Expired cards

- An expired card now says why it expired, in plain words. Before, the reason was lost (#1569).

## Messages stuck in a switched-off thread

- A message that an older version left waiting in a switched-off thread now gets a card again, so you can hand it to Main or drop it (#2126).

## Joining a server twice at once

- Two joins started at the same moment can no longer both go ahead when one of them stalls (#2113).

## Snooze on Home

- Snooze now works on a thread that is still working: it waits in Up next until the snooze ends. Before, Snooze did nothing on those rows and then hid the thread's next reply. Finished cards no longer offer Snooze (#1964).

## Questions with buttons

- Each unanswered question at the end of a chat now keeps its answer buttons. When your agent asked several questions in one turn, only the newest had buttons, and you had to type the other answers (#1878).

## Settings from a newer Mac

- A setting that only a newer Mac app knows no longer disappears from your devices when they reconnect (#1945).

## Messages handed to Main

- A message in a thread that Main takes over is no longer lost if Talos stops or its database is locked at that moment (#616).

## Adding a tool from Claude

- When you add a tool that is already set up in Claude, its sign-in port now comes along, so sign-in works for tools that need a fixed port (#2120).

## Overnight alert

- The overnight alert now says "1 item" instead of "1 items" (#1642).

## Alerts with a long agent name

- The alert that says messages have not reached your Mac no longer loses its last words when your agent has a long name (#1641).

## Secrets when two parts of Talos start together

- Moving an older saved secret to its new place can no longer overwrite a newer one that was saved at the same moment (#595).

## New device alerts

- You no longer get a "New device pinned" alert for a device you already removed, or whose pairing was cancelled (#1742).

## Approving a scheduled job

- The approval card of a scheduled job now shows what matters first: the tools that were added or removed, those that can run commands or change files ahead of the read-only ones, and the change to the prompt. A long tool list no longer pushes the prompt off the card (#1763).
- The whole tool list and long texts are below the main text. If part of something is missing from the card, the card says so, and never calls it full (#1763).

## Replies when storage fails

- If a reply or an app page cannot be queued for sending, Talos no longer leaves a copy behind that the other devices never get, and a crash cannot save only half of a reply (#1549).

## Slack messages after a changed signing secret

- Just after you change a Slack app's signing secret, a message that arrives right at the time limit of the signature check is no longer dropped by mistake (#2044).

## Removed tools

- A tool you switched off and then removed no longer stays in the Tools tab as Off (part of #1659).

## The / list after a restart

- After Main restarts, the / list no longer offers commands from the session before it (#2030).

## Messages sent around midnight

- A message that waited to be sent across midnight no longer puts a second "Yesterday" heading below today's messages (#1961).

## Questions at high zoom

- Pop-up questions now fit the window at high zoom and in small windows, so you can scroll to the heading and the buttons (#535).

## Drafts in two windows

- If the app cannot read a saved draft just after you send, clearing the box no longer deletes a different draft you were writing in another window (#2008).

## Schedules made again under the same name

- If you delete a job that was resting after a usage limit and make a new one with the same name, the new job now runs on time instead of waiting out the old rest (#1802).

## Uninstalling Talos

- Uninstalling Talos no longer removes a Chronos session hook you set up yourself. If it leaves a hook in place, it tells you (#1631).

## Stored photos and files

- The Talos server now starts even if it cannot delete one old file, and it keeps files nothing refers to for 14 days instead of deleting them at the next start, so restoring a backup no longer loses them (part of #1546).

## Changes to an agent's instructions made outside Talos

- When another program changes only the last line break of AGENTS.md, Talos now shows that as the difference. Before, it said the file had changed but showed nothing (#511).

## Chronos email and GitHub triggers

- An email or GitHub event that has to wait for the hourly limit is no longer lost when 10 newer ones arrive. Chronos keeps up to 200 waiting events per trigger, runs the oldest first, and tells you if it had to drop any (#1847).

## App icon badge

- The number on the app icon no longer counts a card that was altered on the way and that Needs you leaves out (#1639).

## Moving a memory folder

- `talos-app memory set-root` now changes the folder you named when two names look alike, such as "Project Notes" and "Project-Notes". Before, it could change the other one (#476).

## Settings changed on this Mac

- After you add a plugin to one thread, or open a terminal on a thread, your next settings change from another device is no longer refused (#1944).
## Messages after a failure on this Mac

- A message you send is no longer left on "Sent" when Talos on this Mac hits a problem handing it over (a full disk or a locked database, say). Talos asks for it again after 30 seconds, then every few minutes, for as long as it takes, and the message arrives once when the problem clears. A shared item that could not be saved to your shared inbox is asked for again the same way (#1910).
- A message from a linked agent that is retried this way shows its "From" line in the Inbox once, not once per try.

## Messages from linked agents

- A message from a linked agent is no longer thrown away when Talos cannot read its list of linked agents (`peers-inbound.json`) at that moment. Talos holds it, tells you once in the Inbox, and delivers it by itself on the next check after the file reads again (#1856).
- `talos-app peer link` and `peer accept` now check that file first and stop with a plain message, before they make an inbox or use up a code. If a later step still fails, `peer accept` removes the inbox it made (#1856).

## Suggestions on archived team pages (Nyx)

- A suggestion for a team page that is archived, deleted or a brief is now refused, both when it is made through Claude and when someone approves it. Before, approving one changed the hidden page (#1942, #2081).

## Tapping a long answer

- A tap on an option longer than 600 characters now reaches the agent. Before, the agent was told that nobody answered (#541).

## Weekly snapshot

- If your whole notes folder is deleted, the weekly snapshot now records that. Before, it said there was nothing to do and the last snapshot kept the old notes (#759).

## Memory folders in Settings

- The Memory folders section now says what the folders are for: thread sessions may look up notes in them. Before, it said Notes shows these folders, a screen that no longer exists (#1794).
## Home lists a thread that is waiting for you

- A thread that waits on you without an approval card (the agent asked for you, it needs a sign-in, it hit a usage limit, or its start is held at a prompt) now shows under Needs you on Home, with the reason on the row, instead of leaving Home to say nothing needs you (#1963).
- The Needs you number on the tab bar and sidebar is now the same number as Home's tab, so snoozing a card changes both together.
## Pairing a device under a new passkey ends the old one

- When a paired device pairs again with a different passkey, your Talos server now signs that device out of its sessions under the old passkey and closes their live connections at once. The old passkey is deleted too, unless another device that is paired, or still waiting to be paired, uses it (#1986).
- Removing a device now also keeps, and warns about, a passkey that a device you paired before still uses (#1986).
- A sign-in that is under way when its passkey is deleted, or its device is removed, is refused (#1986).
## When Claude can't be reached

- On an unsteady connection, Talos now says "Can't reach Claude" once per outage, after 60 seconds in all without a connection. Before, server errors or background work in between could make it repeat the message, or never send it (#2046).
## What became of a waiting message

- When a waiting message is sent again with Retry, or moves to its thread's own new session, its old card now says so. Before, the card could say the thread had answered it, or that it was no longer waiting (#1798).
## Searching for Chinese, Japanese and emoji

- Message search now finds a Chinese or Japanese word anywhere in a sentence. Before, only the start of a run of characters matched, so 开会 did not find 我们明天下午三点开会 (#1833).
- Searching for an emoji, such as 👍🏿, now lists the messages that contain it, also while your Mac is offline. Before, it always said nothing was found (#1744).
## Done in the Inbox stays done

- Opening an Inbox item on a slow connection no longer brings it back after you finished or snoozed it in another tab or on another device (#1232).
## Editing a thread's AGENTS.md

- Text you typed in a thread's Instructions tab and did not save yet is still there after you look at another tab on the same page. Before, it was gone without a warning (#2167).
- If you open another tab while AGENTS.md is still loading or saving, the editor closes when that ends, and Edit AGENTS.md loads the file as it is then. Words you did not save keep it open. Before, it could come back with old text (#2265).

## Nyx and fleet mode for a thread's own agent on the Mac

- On the Mac, a thread's own background agent can use Nyx while the app's own record is out of date, and its fleet work follows the permission mode it is really in. Before, Talos did not recognise the agent, because the background helper starts it and not the app (#1779).
## Old cards in long threads

- The app no longer keeps every finished approval card for good. Old finished cards are dropped from its saved copy, so a thread with hundreds of approvals stays quick to open. Cards that wait for you, wait for a result, or finished today are kept (#1960).
## A long handoff note keeps the work in progress

- When the agent's handoff note is long, the agent now gets its start after a restart or compaction, where the work in progress is, and is told which file to read for the rest. Before, it got only the end. The setup kit is now 1.2.8-cli (#2195).
## Approve on a card that mentions a link code

- Approve on a notification now works when the card has a short word after `talos-link:`, which the notification shows in full. Before, it always failed. A card with a real link code, or anything else the notification hides there, opens in the app instead. Needs the new relay (#1717).
## A wake-up set before the Mac changes time zone

- When the agent has asked to be woken at a time and your Mac then changes time zone, it is now woken at the right moment, once. Before, flying east woke it hours early and flying west hours late (#2187).
## Uninstalling the scheduler

- Following the uninstall guide in order now removes the scheduler too. Before, `./uninstall.sh` forgot where Chronos was, so `./uninstall.sh --remove-chronos` failed and the scheduler kept running every five minutes (#2208). The setup kit is now 1.2.8-cli.
## Notes in a folder named briefs or examples

- Memory search now finds notes you keep in a folder of your own named `briefs` or `examples`. Before, it left out every folder with either name and could say nothing was recorded. The shipped examples, the daily briefs and anything in a `personal` folder still stay out. The setup kit is now 1.2.8-cli (#2193).
## Turning on notifications from Home

- In a browser or the Home Screen web app, if "Turn on notifications" on Home fails, the card now stays, says so and lets you try again. If you refuse the browser's prompt, it says notifications are blocked and where to turn them back on. Before, the card disappeared as if it had worked (#2238).
## Photos the browser cannot open

- A photo your browser cannot draw, such as a HEIC in Chrome, no longer makes your Mac send the file again each time the thread opens. Talos now says it couldn't open the photo here, with Retry, and no longer blames your Mac. A photo or voice note that failed because the network dropped loads again by itself when the network is back (#1926).
## Your agent no longer thinks your name is "You"

- Until you set your name in Settings, your agent is told no name for you. Before, every new session told it your name was "You", even if you had given your name in chat. The setup kit is now 1.2.8-cli (#2239).
## Opening an old app view

- Try again on an app view from more than about a week ago now waits for your Mac to send the app's page back, then loads it. Before, it reloaded at once and failed again. If your Mac is offline or doesn't answer, the card says so (#2250).
## The setup offer after "not now"

- If you say "not now" to the setup interview, your agent offers it once more after a week and then stops. Before, the offer came back every week until you said no. You can still start setup at any time from Settings → Agent (#2241).
- The setup kit is now version 1.2.8-cli (was 1.2.7-cli), so existing agents take this change.

## Deliveries from Slack and other hooks

- Requests to a paused connection are now stored as one counted line a minute. Before, each one added a line, even without a valid signature, so anyone with the hook address could fill the relay's database. They still do not count in the 24-hour total (#2123).

## When a usage limit is reached

- When your Claude usage limit is reached, Main still says so if a background task finishes in the same turn. Before, that could turn the message into "Claude wants a short pause" (#2046).

## Secrets in logs and reports

- A passphrase typed after `ssh-keygen -N` or `-P` is now hidden in more places, and the port flag of `scp`, `sftp` and `rsync` after it is no longer cut. Before, one stray quote or apostrophe on the line, a `|` or `;` inside brackets or `$( )`, an empty `\"\"` value, a third `-N`/`-P`, a quoted value with an escaped quote, or a blank line before the value left a passphrase readable in a log or report, while `ssh-keygen ... && scp -P 2222 ...` lost the scp port. Talos now cuts every `-N` and `-P` value on the line except the port of a following `scp` or `sftp` and the `-P` of a following `rsync`, and when it cannot tell where a quote ends it cuts rather than shows; another tool's `-P` after a separator is cut as before, and a word like `-Prod` inside a quoted comment may be cut. A crafted long log line can no longer slow the report down. Fixes #2019.
- A key made of letters and digits with a slash in it is now also hidden when the slash is written as `\/` (JSON) or `%2F`, and when a plus sign is written `%2B`, as `encodeURIComponent` does. Before, the escape ended the run and most of the key stayed readable. Part of #2080: the form inside a URL path and the forms nested inside other JSON are still open.

## Undo points and hard-linked files

- Talos now also checks a file by name right before opening it for an undo point, so a hard link to a file outside the folder can't slip past the check by being removed at that moment; a file that has a second name, or keeps changing over three tries, is left out and named on the card (#2118). Undo is switched off for now, so for undo this counts once it's back. Correction to 0.1.42: it said an agent kept in the sandbox could get a file it may not read this way. With the extra lock on, a session's shell on a Mac can't make such a link, so these checks guard against links made some other way.
- The same check now covers the other places where Talos reads a file for you: a file a thread session sends, the file viewer, memory notes, a thread's AGENTS.md, and the settings and MCP files Talos updates in an agent folder. An ordinary save at that moment is tried again in the viewer, notes, AGENTS.md and settings files; a settings file saved a moment later, while Talos checks where it is, is left as it is and Talos says so (#2118).
- The wiki import is covered too: it now checks where the file it opened really is, and that it had one name throughout (#2118).

## Talos runs on the Mac only

- The install guides no longer describe Linux or Windows: Talos runs on macOS only. Your phone or browser works as before.
- Talos no longer reads a `claude-oauth-token` file in its own folder. Talos never made this file on a Mac, but one you put there by hand used to work. If you did that, sign in with `claude auth login` instead and delete the file; until you do, Talos may use a different account or say you're not signed in.
## Chronos file triggers

- A job that watches a folder no longer runs again for old files after the folder was empty or missing for a while, such as an unplugged disk or a sync app that empties and refills it. Chronos remembers the files that left, up to 5,000 per trigger (#1846).
## Run now just after midnight

- If a late-evening job has not run yet, Run now or a late timer just after midnight now runs that job once. Before, it could run twice and then skip the next night (#1799).

## Needs you goes away once you answer

- When Talos marks a thread as needing you, your reply in that thread now takes it off Needs you on all your devices, and so does Mark done on its row. Before, the thread and the number stayed after you had dealt with it. If Talos asks again after your reply, it comes back (#2164).

## The Mac app says version 0.1.44

- "Undo to here" is switched off for now, because we kept finding cases where undo could lose work. The menu item is gone and Talos saves no new undo points. If an undo card is still open, approving it changes nothing: the card closes and says undo is off. In 0.1.42 undo could delete files for good that Talos had never saved. In 0.1.42 and 0.1.43, in a folder that isn't a Git repo but has one inside it, it could also take newer commits off that repo's branch. Nothing is deleted by switching it off: your files and the undo points already saved stay where they are. When undo comes back, it will only use points saved from then on (#2182, #2314).

## The Mac app says version 0.1.43

- "Undo to here" no longer deletes files. In 0.1.42 it could delete files for good that Talos had never saved, for example a file with a second name (a hard link) that your agent had moved or renamed. Undo now only brings back what your agent changed or removed. New files stay, including a renamed folder, so you may see both the old and the new one; remove what you don't want yourself. Deleting comes back once undo uses the Trash. Don't edit files in the folder between opening the card and approving it: undo can put such a file back to its old version, and your edit is lost (#2182).
- In Git folders that use a clean filter (such as nbstripout) or Git LFS, undo can bring back the filtered version of a file: a notebook without its outputs, or the small LFS pointer instead of the file. For now, don't use undo in such a folder, or copy those files somewhere else first (#2242).
- If you turned on "Always allow undos", undos that used to ask first because of new files now run without a card, since undo no longer deletes anything (#2182).
- If you move a one-time reminder to another day while its background run is still going, the new date stays on. Before, the run switched it off when it finished, so the reminder never came (#1801).
- A burst of hook messages that Talos ignores or refuses is now stored as one counted line a minute per reason, so it crowds out your other recent deliveries far less and the relay's database grows much more slowly. The 24-hour total still counts every delivery (#1946).
- If you chose Keep waiting on a message and its thread is then switched off, Talos offers the Drop it card again. Before, no card came and the message stayed stuck (#1797).
- When the relay refuses a card that was waiting to be sent, the Mac now closes it. Before, a card you never saw kept counting as waiting on you and was later recorded as run out (#1976).
- "Use tools you already set up in Claude" now keeps the OAuth client id of a server added with `claude mcp add --client-id`. Before, the id was dropped, so sign-in failed with a provider that only accepts a client registered ahead of time. A client secret is never copied (#1840).
- A task sent to another of your machines from a session in plan mode is now refused when that machine's fleet lead runs in `dontAsk` mode, and the other way round. Before, the two counted as equally narrow, so a read-only session could have a task run where edits and commands on the allowlist run without asking. The sender gets a note that says why. Tasks from sessions in default mode or wider still run on a `dontAsk` lead (#1983).
- If a thread's agent crashes after it has searched the web, Talos no longer runs the whole turn again. Before, the same work could be done twice (#757).
- A pasted sign-in address of up to 2,000 characters is now accepted. Before, anything over 400 was refused as too long, which stopped Microsoft sign-ins (#1715).
- When your Claude usage limit is reached, Talos now says when it resets, in your own time zone, for the weekly and the 5-hour limit, in Main and in threads, except where they run in a terminal. Before, it could say Claude wanted a short pause, or give only a number of hours (#2065).
- Ask on an event you opened in a thread now fills in that thread's message box and opens it. Before, the text went to the Inbox box and nothing seemed to happen (#1965).
- The Inbox tab counts now update when an item this device has not listed is finished or moved between Priority and Other somewhere else (#1962).
- When Talos turns down an agent's status because its thread no longer has its own session, the agent is now told. Before, it was told the status was set (#599).
- Tapping a notification now opens the thread in a Talos window. Before, if a published page or a media tab was open, that tab came to the front and the thread never opened (#1853).
- After you send a command that opens a menu, such as /config, Talos now waits up to about 3 seconds for the menu. While it is open, the next command is refused. Before, the next command could be typed into the menu as it opened (part of #1947).
- Talos now supports only the Mac. Three terminal commands are gone: `talos-app supervise attach`, `talos-app supervise threads` and `talos-app update-check`.
## The Mac app says version 0.1.42

- Saving an undo point in a Git folder no longer runs `git add`. Before, a filter set in the repository's own config (`.git/config` with `.gitattributes`) ran each time a point was saved, so an agent kept in a sandbox could get a command run outside it a turn later. Talos now reads each file itself, once, and writes Git's objects from exactly those bytes; no filter, hook or file system monitor of the repository runs (#2107).
- A file or folder an agent swaps for a link while the point is saved is never followed: the point stores the link, or leaves that file out and names it on the undo card. Git LFS files are kept as their bytes (no `.git/lfs` copy), and a folder inside your folder that is a Git repository with no commit makes the point not saved, as before. If `.git/objects`, or a folder in it, has been swapped for a link, Talos refuses to write Git's objects there (#2107). In a Git folder, a file that is replaced three times in a row while it is read is left out and named too, and no longer stops the whole point (#2111).
- On a Mac this needs macOS 14 or later, which the app already requires (the open that refuses links anywhere in a path came in macOS 11). On Windows (where Talos runs inside WSL, including for folders on your Windows drives) and on Linux, Talos checks through `/proc` where each file was opened. Talos ships on no other system; on one, a Git folder's point would not be saved rather than saved unchecked.
- An agent kept in the sandbox could get a file it may not read into an undo point by hard-linking it into its folder; such files are now left out of the point and named on the card, and a restore leaves them as they are (#2111). This also leaves out a file you hard-linked yourself and, in a folder outside Git, packages your package manager hard-links into `node_modules` (pnpm, and bun on Linux); undo leaves those as they are, and the card shows the `node_modules` ones as one line.
- In a folder outside Git, a point is a copy, and it is no longer made by `cp`: Talos copies each file that passed its checks from the open file. On a Mac with Apple silicon each file is an APFS clone of the file that was checked, so it takes next to no disk and keeps the file's extended attributes such as Finder tags, but not its access control list (ACL). Where a clone is refused, such as another volume, the file's bytes are copied, and that copy keeps neither. Before, `cp -c` cloned on any Mac and `cp --reflink=auto` on Linux; now an Intel Mac and Linux copy the bytes, so a point can take real disk there. A byte copy also leaves out owner and group, fifos, sockets and devices; restore reads none of these. To turn clones off, set `TALOS_APP_UNDO_NO_CLONE=1` in the bridge's environment. If the clone call fails in any other way, clones stay off until the bridge restarts and the point is made by copying (#2111).
- A saved copy that holds a file locked in the Finder (`uchg`, `uappnd`) or with a no-delete ACL is unlocked before it is removed, so it goes when the point expires or the copy fails. A system-locked file (`schg`) still keeps its copy, as that needs root (#2111).
- When no undo point was saved for a message and Talos has a reason, the undo card now says it, in the line "No undo point was saved for this message: ..." (#2111).
- On Linux and Windows (in WSL), a file whose name is not valid UTF-8 is now saved in a Git folder's point and put back by a restore. Before, a Git point left such a file out and a restore left it in place. The card shows a bad byte as `\xE9` and never offers such a name in the Delete box (#2111).
- The folder where Talos keeps its undo copies is now on the guards' never-read and never-write lists: the shell guard refuses a command that names it, and with the extra lock on the sandbox denies reading it (writing was already outside what the sandbox allows) (#2111).
- Talos now reads Main's own status line under the input box (the model, a ten-cell context bar, `7d:` when your plan reports it, and `handoff:` when HANDOFF.md exists), on the Mac and on Linux and WSL. Before, every screen of Main was refused as a row Talos did not know, so its guard and its Escape key never typed into Main. A tip under the box is now refused if it holds one of the words confirm, keep, discard, overwrite, abort, run, retry or skip (#2105).
- On the Mac, Talos no longer sends Escape while a dialog or select is drawn above the input box, including when the row under it is Main's plain row: that Escape would deny a permission that is still waiting (#2105).
- When a linked task comes back because no lead picked it up, the note to the thread that sent it now gets its route and its deadline before the note is stored and sent. Before, the sender's lead could not read the note while it was being sent, and a bridge crash in that gap left a note with no deadline, so Main never heard of an unanswered task (#2109).
- With the extra lock on, a remote MCP server's `headersHelper` is no longer left out when the Talos folder's path has a space; Talos writes each word of the line so the space stays inside one word. A path with a real shell character is still refused, with a plain reason.
- The line that says which MCP servers the extra lock left out (the lock note, the phone post and the install warning) now names each server with its reason. A reason is one of Talos's own fixed sentences: at most a flag or variable name is in it, never a path, a command or a value.
- Sent Files now turns away a page marker whose time cannot be read, as it does any other bad marker (#508).
- On Linux, when a message waits for a thread and Talos keeps refusing to type it because the pane shows a row it does not know, Talos now raises the deaf-thread alarm there, as the Mac does: one line in the thread, then it shows as needing you and its messages go to Main at once. When it reaches Needs you, you also get one alert on your notify thread, tried again 60 s apart, at most 3 posts (the inbox if config.json cannot be read), and the thread is listed for `talos-app doctor`. A line says when Talos can message the thread again. A thread with no message waiting is not watched yet (#2105).

## The Mac app says version 0.1.41

- On the Mac, Talos no longer goes deaf to a thread when Claude Code shows its context hints under the input box ("N% until auto-compact", "auto-compact next", "Context low") or a rotating tip. A thread Talos cannot type into for 5 minutes now posts an alert to your notify thread (up to 3 tries); its scheduled runs go to Main at once, and your messages to it are offered to Main from a card (#2105).
- If your agent runs in Talos's own terminal and exits right after it starts, the Terminal window now shows what it printed and how it ended, and the menu says "last run exited with code 1" while it starts again. Switching Main to the SDK first brings an out-of-date background helper up to date, and keeps Main in its terminal window if the helper cannot be restarted.
- On Linux, a job an SDK chat (or SDK Main) started in the background and detached (for example `nohup server &`) now ends with the session, with the bridge running as its normal service. On macOS 26 those jobs are not found yet; older macOS versions get the same cleanup (#1663).
- On Linux and WSL, if Main cannot start and the phone line saying so fails to go out, Talos sends it again, waiting longer each time (5 s up to 5 min), until it arrives or Main is running. On Linux and WSL, `talos-app doctor` flags a Claude path in `supervisor.json` that no longer leads to a program (#2090).
- The after-restart check on a Linux machine now actually starts. A machine set up before this needs one refresh of its unit; the changelog section below says how.
- A forged restart request's phone alert is no longer lost when the alert before it failed to send (#2106). The next alert of its kind, and the same rule for the "Main was not restarted" refusal line, may now go once inside the usual 2-minute spacing. If a failed send had in fact been delivered, both alerts can arrive.
- `talos-app peer fleet <name> on|off` marks a link as one of your own machines' fleet links, and moving a fleet link to a new address now asks you to type the new host to keep the mark (#2093).
- After your Talos server is blocked or restarts, the Mac and the web app wait about 15 s at most between tries to reconnect, and a web page in a desktop browser notices a silent connection in about 15 to 20 s. A phone keeps the slower 25 s check; the faster check is for a desktop page only (#1766).
- A chat on the SDK stopped by your plan's usage limit says which limit and, when Claude reports it, when it resets (#1958). A signed-out chat gets one line, not two (#1967). A task nobody picks up now comes back to the thread that sent it (#1996).
- A config.json edit by hand reaches your phone and the web page (#2009). A settings save your Mac refused is no longer shown as saved once your Mac has answered one save; the first save after it comes online is not covered yet (#2011). A cited line far into a long file is found (#2014).
- With the extra lock on, an MCP server argument that is a whole plain https address (for example `npx -y mcp-remote https://host/mcp?x=1`) is no longer refused; an address with `&`, `~`, a quote or a backslash still is (#2042).
- Files: a PDF in the thread folder opens inside Files (up to 25 MB) and Word, Excel and PowerPoint files are named plainly. A file row has "Mention in chat" (tap or the `m` key). A long text preview now ends on a whole character (#505). Sent Files orders and pages by the real time, so a time written with an offset no longer sorts out of place (#508).
- Needs you: a permission row now shows the tool call (the command for Bash). A page no longer reloads for a new build while a reply plays aloud. Read aloud keeps words between a `<` and a `>` in ordinary text. Contents links in Markdown pages follow only the headings Contents lists (#2007).
- Undo: a copy undo keeps folders that existed before the turn (#635); rerouting one message's saved copy no longer changes another message's restore, and the start-up sweep no longer loses a copy reached through a link (#644); a saved copy with read-only folders is now removed when it expires (#641); on a case-folding volume a saved folder renamed to another case is kept.
- Search no longer indexes an attachment unless its bytes match the hash Talos recorded for it, so a file swapped or hard-linked into the media folder cannot leak into results (#1308).
- A hand-off to a lead whose send failed is sent again on the next delivery (#1062). A long link shared into your inbox is filed in full, up to 2,000 characters (#1030). Peer message bodies already delivered are dropped after 30 days even while the bridge stays up (#1028). A reply or card is refused, and a published page gets no row in the thread, if the thread was archived while it was being made (#1988).
- The note posted when you turn Trust mode on no longer says your messages run without a card now: the rules apply after the agent's next restart, and Claude Code's own permission prompts do not change (#1783).
- On the web app, a connection check no longer cuts off a slow upload or a busy link: the link is kept while bytes are still going out, an upload is running, or any frame has arrived since the check began (#2054).
- A task sent to a lead that is still starting now waits for it to launch instead of being refused (#397).
- A heartbeat source that is slow to report its start time is looked for again in the background, so it still gets its crash-recovery record (#2100).
- Windows: a shared folder that dropped off is mounted again when you add it (#826); signing in no longer asks for a code after the sign-in step quit early (#836); the tray now reads the "waiting" reasons theme and security notes on a first start (#835). Attaching a long note notices edits past the preview (#1000).
- Installer: the printed Start command works for a folder name with spaces (#1099), and a rerun after an early install stop now sets up the phone's memory browser when neither memory.json nor history.sqlite exists yet.
- The setup kit is now 1.2.7-cli (was 1.2.6-cli): the gazetteer drops a removed wiki note on the next `--if-stale` (#761), the state sweep shows a row's nearest upcoming date (#1103), and `apple-notes-pull --dry-run` no longer asks Notes for bodies (#768).
- Diagnostics only, no change to routing: when a message to a thread falls back to Main, the bridge log now names the cause (for example a stale supervisor heartbeat, workers off, or the claim deadline passing), once per fallback and never with message text (#2105).
## Smaller fixes

- On Linux, a thread whose screen Talos can't type into now gets one line in the thread, shows as needing you, and is listed for `talos-app doctor`; its messages go to Main at once, and a line says when typing works again (#2105).
- On Windows, a shared folder that dropped off (a failed mount at start-up, or a manual unmount) is mounted again when you add it (#826).
- On Windows, signing in no longer asks for a code when the sign-in step quit early; it now says the sign-in failed, with the step's exit code when it is known (#836).
- The installer's printed Start command now works for an agent folder whose name has spaces or quotes (#1099).
- Attaching a long note now notices edits past the part shown in the preview (#1000).
- The setup kit is now version 1.2.7-cli; its changes are in kit/CHANGELOG.md (#761, #1103).

## A Mac without tmux no longer shows a blank pane when the agent exits at the start

- If your agent runs in Talos's own terminal and exits right after it starts, the Terminal window now shows what it printed and how it ended (for example "The agent exited with code 1"), instead of a blank screen under "Starting". The menu's agent line says "last run exited with code 1" while it starts again (#1431).
- Why the agent exited in the first place on a fresh install is not found yet; this shows the reason so it can be.

## Switching Main to the SDK now brings an out-of-date background helper up to date first

- When you switch Main from the terminal window to the SDK, Talos first checks that the background helper (the process that hosts SDK Main) runs the same code as the app. If it is older, Talos restarts it before the switch begins. If an SDK turn is running, Talos waits for it to end and tells you after a minute. If the helper cannot be restarted, Main stays in its terminal window and Talos tells you, then tries again. A helper that notices the switch before the app does may still start SDK Main once on its old code; Talos then restarts it onto the new code as soon as it is quiet (#1806).

## You can mark a fleet link from the terminal, and moving one asks before it keeps the mark

- `talos-app peer fleet <name> on` (or `off`) now marks a link as one of your own machines' fleet links, so you no longer edit config.json by hand. Run it at the computer on both machines. `talos-app peer list` shows `fleet: yes` or `fleet: no` on each link, and the default thread gets a row when a mark changes (#2093).
- Pointing a fleet link at a new address with `talos-app peer add` used to drop the mark quietly, which ended fleet messages over it. Now Talos asks you to type the new host in the terminal to keep the mark. If you press Enter or type something else, the link still moves, loses the mark and tells you how to set it again.
- Talos refuses both from your agent and your phone, and the move also asks you to type the host in the terminal. This keeps a careless agent out, not a determined program running as you; the extra lock and your own review are for that.

## Trust mode note

- The note posted when you turn Trust mode on no longer says your messages run without a card "now". It says the agent reads the new rules after its next restart, and that Claude Code's own permission prompts do not change, so with Settings > Permissions on Ask me you are still asked before each tool (#1783).

## Reconnecting

- After your Talos server is blocked or restarts, your Mac now waits at most 15 s between tries to reconnect (18 s at worst, with a little random spread), instead of up to a minute (#1766).
- While your Talos server stays down, the web app now waits at most 15 s between tries to reconnect (19 s at worst, with a little random spread), instead of up to 30 s (#1766).
- The web app in a desktop browser now checks the connection to your Talos server every 5 s, so a connection that has gone silent without closing is noticed in about 15 to 20 s, not after about a minute (#1766).
- A phone keeps the slower check, every 25 s, so its mobile radio can rest while Talos is open. It tests the connection to your Talos server at once when you open the app, when the network comes back, when an Android phone switches network, and when you send something (#1766).

## A plan usage limit says when it resets

- When a chat on the SDK (or Main) stops because your Claude plan's usage limit was reached, it now says which limit and when it resets, instead of "send a message in a minute". A short rate limit keeps the short line (#1958).

## A signed-out chat gets one line, not two

- When Claude's sign-in has expired, a chat on the SDK (and Main) now gets just the sign-in line. It no longer adds "Open its terminal to check on it" or a "did not pick up the message" line right after. A 401 or 403 that the sign-in line does not cover keeps its own stop line (#1967).

## A task nobody picks up comes back to the thread that sent it

- When a thread passes a task to another thread and nobody picks it up in 15 minutes (or that thread goes back to the main session), the thread that sent it is now told, naming the thread the task was for. Before, only Main heard about it, though Main never sent it (#1996).

## A config.json edit by hand is not missed

- If you edit your Talos server's config.json by hand, the change now reaches your phone and the web page even when a tool call happened to read the file first. Before, that read could hide the edit, so the devices kept the old settings and a stale save from your phone could undo your edit (#2009).

## A line cited in a long file is found

- In Files, a link to a line far into a long text file now loads more of the file until that line is reached and scrolls to it (up to a fixed number of loads per opening). If it stops short, the pane says the line is past the part shown. A line beyond the 2 MiB the pane reads says that too, instead of "past the end of this file" (#2014).

## A refused settings save is no longer shown as saved

- In the web app, when your Mac refuses a settings change (for example because the settings changed under you), the page no longer marks it as saved just because some other update arrived. It waits for your Mac's own answer, or says it has not confirmed. This does not yet cover the first save after the page opens or reconnects, or after your Mac comes back online (#2011).

## Jobs Claude started in the background now end with the session

- On Linux and WSL, a job Claude started in the background and detached (for example `nohup server &`) used to keep running after its session ended. Those jobs now end with the session, Main's too (#1663). A bridge started by hand from a WSL terminal leaves such jobs running, on purpose.
- On macOS 26, detached jobs are not found yet: Talos cannot read other programs' environment there, so only the existing cleanup of the processes under the session applies (#2091). Older macOS versions that show it get the same cleanup as Linux.
- Left alone: tmux and screen servers and anything started inside them, ssh connections, the processes of apps you already had open, and on a Mac the apps a session opened.
- To keep a job running on purpose, start it as its own service: `systemd-run --user <command>` on Linux (not with `--scope`).

## Talos tells you when Main could not start, even if the network was not up yet

- When Main cannot start, Talos sends a line to your phone. If that line failed to go out (on a computer that boots before its network is up), Talos used to forget it, and Main could sit stopped for days without you knowing. Talos now sends the same line again, waiting a little longer each time (5 seconds, then 10, up to 5 minutes), until it arrives. Those retries never add a second copy of a line. If Talos itself restarts while Main is still stopped, it raises the stop again, and that is a new line. A stop line is dropped when Main is running at the moment it is retried, and other lines are dropped after a day (#2090).
- `talos-app doctor` now flags a Claude path in `supervisor.json` that no longer leads to a program, names the real Claude it found (reading past wrapper scripts, and preferring your distro's own launcher over any file your account could rewrite), and `talos-app doctor --fix-claude-path <path>` writes that one setting. The change has to be approved again, as the doctor tells you (#2090).

## The after-restart check now runs by itself

- On a machine that restarts, the check that runs after the restart now actually starts. Before, the system found a loop in its start order (the check waited for the supervisor, and the supervisor waited for the machine to finish booting), threw the check away, and nothing told you (#2092).
- The check now says it starts after boot has finished, so the loop is gone. The supervisor and the relay are started the same way as before.
- A machine set up before this keeps its old copy of the unit, so refresh it once: `talos-app reboot-test unit > ~/.config/systemd/user/talos-reboot-test.service && systemctl --user daemon-reload`. `talos-app reboot-test before` now tells you when the installed copy is out of date, and still arms the test.

## The Mac app says version 0.1.40

- On the SDK, a resumed thread with its own tool list, or a locked one, now starts even when one of its MCP servers never connects. Talos tries once more, then starts the thread with only its own tools and tells you in the thread which servers were left out; the next start tries the full list again.
- On the SDK, a message you send while Claude runs a long command (a build, tests) now usually reaches Claude within a few seconds. The command keeps running in the background.
- On the SDK, a thread with a command running in the background is no longer put to sleep for being idle until that command ends, or at most six hours after the wait began.
- On the SDK, a thread waiting on a Claude request that never answers now ends after 10 minutes without an answer (counted from Claude's last retry) and says so. Send a message again to retry.
- A scheduled job that is still running is no longer started a second time when it was started from the app in another language or time zone.
- A long key-like string with a `/` in it, pasted on its own, is now cut whole in reports, bug reports and messages to a linked agent. Web addresses, file paths and git shas are left alone.
- A Nyx suggestion sent while someone brings back an old version of the same page now says the page changed, instead of "not found" or "Not allowed".
- With the extra lock on, your agent's commands on a Mac can no longer reach your login keychain. Settings and `sandbox on` say: "With the extra lock on, your agent's commands can't use passwords saved in your Mac's keychain or your SSH keys (for example git or gh signed in through the keychain, or git over SSH). Token files still work."
- With the extra lock on, an MCP server (from your settings, a folder's `.mcp.json` or a plugin) is now left out, and named in the thread, when its command starts another program (for example `caffeinate`, `arch`, `time`, `script` or `find`), or has a shell, an interpreter or a wrapper among its arguments. An argument with a quote, `$`, `;`, `*`, `~`, a `?` or a non-ASCII character is refused too, so a server whose arguments use a glob, a `~/` path or a web address with a `?` may be left out. A remote server's `headersHelper` must now be one program given by its full path.

## A resumed thread with its own tool list starts even when a tool never connects

- A resumed thread that has its own tool list, or is locked, now starts even when one of its MCP servers never connects. Before, it waited a minute, failed, and tried again up to eight times against the same server, and nothing told you why (#1662).
- Talos now tries once more, and if that also fails it starts the thread with only its own tools and tells you in the thread which servers were left out, since it cannot tell which one hung. Fix or remove the broken server, or take it off the thread's tool list. The next time the thread starts, Talos tries the full list again.
- If the thread still does not start with only its own tools, it fails as before and is retried later.
- A thread without a tool list still waits as before: Claude loads your servers itself there, and Talos cannot leave one out.

## A message sent during a long command now reaches Claude

- A message you send while Claude runs a long command (a build, tests) now reaches Claude within a few seconds. The command keeps running in the background and Claude reads your message at once (#1660).

## A thread with a background command is no longer parked for being idle while it runs

- A thread that has a command running in the background (a build, a long test) is no longer put to sleep for being idle until that command ends, or at most six hours after the wait began. The idle time starts again when the command ends (#1660).

## A running scheduled job is no longer started twice

- A scheduled job that is still running is no longer started a second time when it was started from the app in another language or time zone (#1800).

## A thread stuck on a Claude request now ends and tells you

- A thread waiting on a Claude request that never answers, or keeps retrying, now ends after 10 minutes and says so, instead of showing as running until you press Stop. Send a message again to retry (#1661).
- Each retry Claude makes is now kept in the thread's trace.

## A key pasted without its name is now cut even when it has a slash

- Reports, logs, bug reports and messages to a linked agent cut long key-like strings. A base64 key with a `/` in it, pasted on its own (no `TOKEN=` before it), could come through whole, or with short pieces left at its ends. Talos now cuts the whole value when it stands alone and does not start with a `/`. Before it there must be the start of the text, a space or line break, a quote, or one of `= : ( [ { , < >`; after it the end of the text, a space or line break, a quote, one of `, ; ) ] } < >`, or a full stop that ends a sentence (#2079).
- Web addresses, file paths, routes, git shas and names in code are left alone, as before. False cuts are near zero, measured: 56 of 1.6 million path forms (extensionless relative paths built from 2-letter words). A key that starts with a `/` is still only cut in the pieces the older rules find.
## A Nyx suggestion sent while a page changes

- A suggestion sent (or approved at once) while someone brought back an old version of the same page could say "not found" or "Not allowed". It now says the page changed, so you can open it again and try on the new version.

## A Mac whose setup never finished can update again

- On a Mac where your agent never started (setup stopped before Claude was signed in, for example), Talos found each update but never installed it, and Update now said "The update didn't work… your agent isn't running normally". Nothing on that Mac could fix it, and with no Talos server joined, you were never told (#1872).
- Talos now installs updates on such a Mac. It checks the new version starts, and goes back to the old one if it doesn't, as before. Once setup has finished, the usual checks on your agent apply again.
- This also covers a Mac that was never set up at all: the new version now counts itself healthy as soon as it opens, and settles the update by itself, so the update is kept.
- While an update waits, the update window and the menu now say it is waiting, and why, instead of "ready to update".
- A Mac still on an older version keeps the old behaviour: finish setup and the update installs by itself; if setup can't be finished, install Talos again the way you first installed it (your agent folder is kept). Help, under Fix it, has the steps.

## The Mac app says version 0.1.39

- "Behind the curtain" is now in a thread's three-dots menu (and the phone's agent drawer): for General it shows what Main did, step by step, in every thread it answers; for a thread with its own agent, that thread's steps.
- Slack replies can be set up from the Mac app: paste your Slack bot's token there once (Save and Remove are in the same place), with no Terminal step.
- A message waiting to be picked up now says "Waiting for <agent> to pick this up…" after 2 seconds, and when Claude can't be reached, "Can't reach Claude right now · your message will go when it's back" within about 20 seconds (it took about 30 seconds, with nothing shown before).
- A Mac whose setup was never finished now takes updates; while an update waits, the update window says what it is waiting for instead of "ready to update". If an older version is stuck saying "The update didn't work", finish setup, or install Talos again the way you first installed it (your agent folder is kept). Help, under Fix it, has the steps.
- Restart scheduler no longer says "timed out" when the restart worked, and the Schedules help matches what `chronos doctor` tells you.
- The "Tool prompts as cards turns on after you restart the session" line no longer repeats after every restart of the SDK Main.
- Talos's own scheduler and relay controls no longer start, stop or restart background services for a home folder that isn't your own.

## An untouched old scheduler copy now moves to the one that comes with Talos

- A Mac set up by an early Talos (installs from 2026-11-05 to 2026-11-21) may still run its scheduler from its own copy, at `~/.local/share/talos/chronos`. That copy never got a scheduler fix since, and nothing told you.
- When Talos updates or is installed again, it now checks that copy. If you never changed it, the scheduler moves to the copy that comes with Talos. Your jobs, schedules, run history and job memory stay exactly where they are; only what runs changes. You see one line: "Your scheduler now runs from the copy that comes with Talos. The old copy is no longer used and can be deleted." Talos never deletes the old copy.
- The move waits while a scheduled job is running and tries again at the next update, so a job never runs twice. If you had paused everything, it stays paused. A job that comes due while the move happens starts right afterwards.
- If you did change that copy (edited a file, added a commit of your own, or pointed it at another repository), Talos leaves it exactly as it is and tells you once what is different, and that it won't get scheduler fixes until it moves. A button to move it comes in a later version.

## A message your agent read can no longer end in silence

- When your main chat or a thread reads a message of yours and its turn ends without an answer, Talos now gives it one more pass: it tells the agent which message that was and to answer it, or to say that no answer is needed. Before, you saw nothing at all, and with Main on the SDK the phone even stayed on "Delivered" (#2058).
- If that pass also ends without an answer, the thread shows one row, "<name> read your message but didn't answer", with an Ask again button. Ask again sends your message once more, once.
- A reply, a card or a question from the agent in that thread counts as the answer. So does a new small tool, `no_answer`, that the agent calls when none is needed, such as for a "thanks". It posts nothing.
- Talos waits while a sub-agent is still working, and does nothing if you stopped the turn, archived the thread, or sent a newer message that is already starting the next turn. It never asks twice for the same message, and it leaves hand-offs, schedules and outside messages alone.
- The phone now shows "Seen" for a message your main chat on the SDK has read, as it already did for threads.
- Main in a terminal keeps its own check from the kit (it still stops the agent from ending its turn without a reply, and now accepts `no_answer` too).
## Quiet-window digest lines can be opened

- Each line of the overnight digest now starts with the item's id, and `inbox_raw` opens it, also for a work item the relay has already deleted after your Mac took it: the Mac keeps what the digest listed, with its full text: work items within a day while your computer is running, your own connections' items for seven days. A line whose item could not be kept says "(can no longer be fetched)" instead of giving an id (#2064).

## The Mac app says version 0.1.38

- An agent that reads your message and stops without answering gets one nudge; if it still says nothing, you see "<name> read your message but didn't answer", with a button. A message that needs no answer can be marked that way, so a "thanks" doesn't trigger it.
- Messages held during quiet hours, including Slack DMs to your bot, now reach your agent in full: each item can be opened. Work items are kept on your Mac for 24 hours at most.
- Messages from other agents are no longer cut where they only looked secret (encoded test data, hashes, placeholder names); real secrets are still removed.
- `chronos doctor`, which Schedules already told you to run, now exists: it checks your scheduler and says how to restart it.
- If you still run the scheduler from an older separate copy, Talos moves you to the copy that comes with it, unchanged copies only, and tells you once. Settings that pointed into the old copy are switched over with a backup.
- The guard that keeps a thread from editing Talos's own files now covers threads on the new engine too.
- Every publish now refuses anything shaped like a real access token, so test values can no longer trip GitHub's push protection.

## Note pointers now work for every chat, built from your memory folders

- When a message names someone you keep a note on, your agent is pointed at that note again, in your main chat and in threads, whether they run on the SDK or in a terminal. Before, an agent on the SDK got them only when the kit had already built a list of names, which many setups never had, and 0.1.36 also stopped them for a list built by an older kit (#2057).
- Talos now builds the list of names itself from the memory folders you chose in Talos, and updates it within about a minute when notes are added, copied in, renamed, deleted or marked private. Before, only the kit's session-start hook built it, and only from the kit's wiki folder.
- A note you mark confidential or archived, or keep in a private or hidden folder, is never pointed at, checked again each time a pointer is made.
- A first name inside a longer name no longer points at a different person with that first name: "Sam" in "Sam Rivera" no longer brings up your note on Sam Ortega, while "Lunch with Sam Tuesday" still does.
- Turning Memory off now also stops note pointers in terminal sessions, within about a minute.
- If you have memory folders but no usable list of names, the doctor and `talos-app memory show` now say so, instead of the pointers silently stopping.

## Long Slack, email and comment text reaches the agent whole

- A Slack direct message, group message or mention longer than 280 characters used to reach the agent cut at 280, with nothing to say so (#2060). The agent now gets the whole text, up to 4,000 characters; the Inbox list still shows the short line. A longer message is cut at 4,000 and ends with a plain line saying where the full text is (for Slack, the channel and time stamp). The same holds for forwarded and previewed email, Jira and Linear comments, GitHub mention and comment text, webhook messages and feed items. Salesforce, Stripe, Calendly, Zoom and calendar events carry no message text, so they are as they were.

## The Mac app says version 0.1.37

- This release is 0.1.37. Note pointers now work for your main chat and threads on the SDK as well as in a terminal, are built from the memory folders you set in Talos, and never point at a note you marked private. Turning Memory off stops them everywhere, within a minute in a terminal, and the doctor says when the list of names is missing (#2057). Long Slack, email and other messages now reach your agent whole, up to 4,000 characters; anything longer says it was cut and where to read the rest (#2060).
## Messages to a linked agent keep more ordinary text, and say what was cut

- A message to a linked agent (`peer_send`) is cleaned by the same rules as before, so nothing that was cut before is let through by them. Only a few kinds of harmless text that those rules cut are put back: a full 40-character git sha after "commit", "sha", "merged", "cherry-picked", "revert" or "reverted", a UUID after "thread", "job" or "card" (never after a bare "id"), and the start of an environment lookup such as `os.environ.get(` when that is the whole cut. A sha or a UUID never comes back inside quotes, an assignment, a header, a `.env` line, near base64, in a link's user and password, or next to another cut, and the lookup start never comes back next to another cut. Cuts that touch, or have only separators or base64 characters between them, are now one `[redacted]` and one line in the report. If the cuts cannot be matched to the text in one way only, nothing is put back. When something is cut, the answer to the sender lists each cut by line and kind (never the text) and asks them to rephrase or send it another way; for an Authorization header it also says to describe the header in words (#1813).

## A typed /model stays inside your model list

- On a main chat with no mod (the SDK main, or a tmux main whose mod is offline), typing `/model <name>` for a model that is not in Settings → Models offered now says "That model is not in your model list." instead of switching to it and saving it across restarts (#1657). It no longer slips past the "may use usage credits" step for a credit model.

## Tools tab shows when Talos's own tools fail

- The session's Tools tab hides no more Talos's own tools: if they fail or are still starting, a row says so, with "always on" and no switch, so you can see why Talos can't reply (#1887). It still can't be switched off there or with `/mcp disable` (#1703).

## A Main that really stops answering now shows up as Needs you, and an outage does not

- When Claude cannot be reached from this computer, Main is not marked as stuck, however long it lasts: there is nothing for you to do. When the connection comes back, Main gets its full waiting time again instead of being called stuck at once. A stuck notice raised just before Talos saw the outage is taken back.
- When Claude is reachable and Main still says nothing past its limit, the Mac menu bar now asks for you (with Main on the SDK) and your phone gets Main's wait ("not answering") in its session status and, after ten minutes, the usual one push. It goes away by itself when Main replies. No banner and no terminal window open for it (#1786).

## Slack bot connections (relay side of replying)

- The relay now learns which Slack workspace a bot connection belongs to, and hands your own bridge what it needs to check a bot before replying as it (a signed read of one bot connection, and a list of them). A Slack DM, group DM or mention sent to a bot now also carries where a reply would go, kept off the web pages and old apps simply ignore it. Messages to a bot are no longer held for the overnight digest: they arrive at once, since someone is waiting. Replying itself comes in a later release (#1812).
- Your Mac (or Linux computer) can now keep the Slack bot token for a bot connection, so your agent will be able to reply as the bot. `talos-app slack bot-token <connection id>` asks for the token (typed, not shown), checks it with Slack and against the bot the relay learned, and stores it in this computer's key store, never on the relay; `--remove` deletes it. It needs a relay that has the read routes, and the bot must have received one DM first. The connection's status (none, set or invalid) is kept for the connection page, and a token whose connection was deleted is removed, or marked invalid if Slack revokes it. Anything that looks like a Slack token is now blanked out of Talos's own log lines, and the agent's shell is refused the usual ways of reading the key store (`security`, `secret-tool`, the D-Bus secrets service): a pattern guard that raises the cost, not a wall (#1812).
- Your agent can now reply to a Slack bot message as the bot, in the same DM or thread. A DM, group DM or mention that reaches your agent can be answered with `slack_reply`, and only that message's own DM or thread (never a channel the agent names, and only within 7 days). Each reply shows you a card with the text, which you can edit before it goes; the bridge on your computer sends it with the bot token it keeps, and your thread says what was sent. On the bot connection's page, a new row shows whether a token is saved and has a switch, "Let my agent reply in Slack without asking" (off until you turn it on; only you can: your agent cannot): with it on, replies go out with no card, and each one still appears as a line in the thread. A timeout is reported as "may not have been sent" and is never retried. `slack_whoami` tells the agent which bot and workspace a connection replies as. A reply that mentions the whole channel or a user group (`<!channel>`, `<!here>`, `<!everyone>`, `<!subteam^...>`) never notifies anyone when it goes out with no card: it is sent as plain text (`@here`) and the agent is told. On a card the mention goes out as written, and the card says "This will notify everyone in the channel."; a mention added in an edit is sent as plain text. The token never reaches the agent, a card, a log line or the relay.

## The Mac app now installs an update even when your agents are always working

- Before, the Mac app waited for every agent to be idle at the same moment, gave up after 2 hours and waited again, so a Mac whose agents never stop never got an update, including the fix for threads wrongly marked as not listening (#1827). Now, when an update is ready and an agent is in the middle of a turn, Talos says so in your main chat and gives the agents 3 minutes to finish. If they are all idle sooner, it goes at once. After that it installs anyway. Your main agent restarts; threads keep working, except a thread that runs in the background helper, whose current turn is cut off; that thread then gets a card to Send again or Dismiss it. Typing in your main chat, or sending a message, still holds it.
- An update that skipped the restart of the bridge or the background helper because they already ran the new version no longer rolls back with "the new app did not report healthy": a part the old app saw running the new version before the swap counts, and one it did not see still has to restart after it (#1871).
- Update now skips the 3 minutes. After the restart, each background-helper thread that was in the middle of a turn gets one line, "Updated to <version>, your agent restarted."
- If the update cannot start because Talos or your main agent is not in a state to restart, Talos says so once and tries again less and less often (up to every 6 hours) without moving any files in between.
- Claude Code's own "Update installed · Restart to update" row (and the older "Restart to apply" wording, and the cut-off form) next to the status line is confirmed not to mark a thread as not listening: more captures and checks were added (#1827).

## Thread names

- Two threads can no longer share a name. Renaming a thread, or making a new one, with a name another thread already has (any capital letters, extra spaces, or an archived thread's name) is refused with "Another thread is already called ..., Pick a different name." under the Name field, and the Mac and your agent refuse it too. An empty name now says "A thread needs a name." instead of doing nothing. Threads that already share a name keep working (#1867).

## Browser panel

- On a Mac with no browser yet, the Browser panel now says "The browser isn't installed on this Mac yet." and offers "Install browser (about 202 MB)" instead of an "Open again" button that could never help. It downloads the browser with a progress bar, then opens by itself; if the download fails it says why and the button is still there (#1870).

## Thread limit and Delete

- An archived thread can now be deleted, which frees a place under the 40-thread limit (archived threads still count for now). Delete is in an archived thread's settings, after a confirm card that names it and says its history in Talos goes (never Main, the inbox, the default thread or a live thread; your files and folders are not touched). A thread with a card still waiting can't be deleted. When the limit is hit, the New thread sheet says how to make room right beside the disabled Create button, and the + button says it too. Needs your Mac updated (#1816).
## Your agent sheet

- On the SDK, the Your agent sheet now lists Main as running under Agents, instead of saying "No agents running." while Main is up (#1788).
- On the SDK, the Your agent sheet now lists Main's own background shells, monitors, subagents and workflows with a live count, and Stop ends one of them. The app's turn Stop no longer kills them: you stop each from the sheet, or tap "Stop background tasks (N)" in the session panel while Main is idle to stop them all. An older app has no such button; ask Main in chat to stop them (#1788).

## Plugins

- "Ask me to add it" no longer says Claude Code was not found when it is installed in your home folder (~/.local/bin, where its installer puts it). The permission explainer and the command-line tool find it there too (#1822).
## Connection state

- During a relay outage the window now says "Can't reach your server" steadily after about 10 s, instead of after a minute or more and then on and off with each reconnect try. It clears only once the link has stayed up for a few seconds. The thread's status reads "Not connected" instead of "Idle" while it is shown, and a sent message keeps the time you sent it after it was delivered from the queue (#1766).
## Keyboard

- Tab now stops on the app's links in the Mac window: the Settings sections and sub-tabs, the sidebar's thread rows, "See all results" in the sidebar search, and the schedule names (#1789).
## Switching threads

- A click in the message box while a thread switch is still playing (about the first 1.6 s) now ends the switch and puts the cursor in the box, so what you type next is kept. Before, that click only ended the switch and was thrown away, and typing went nowhere until a second click (#1790).
## Permission cards

- A permission card for one of Talos's own tools now reads in plain words ("Change a Talos setting: theme → dark") instead of the tool id and raw JSON; the whole call is still under Details. After you allow it, the card says "Answered" rather than "Sent to Claude Code".

## When Claude can't be reached

- When this computer can't reach Claude, the thread header now says "Can't reach Claude right now · your message will go when it's back" instead of "Busy with another task", and after a minute you also get one line in your thread saying so. It clears by itself when Claude is back (#1786).
- Talos now notices that Claude can't be reached after two failed connection checks, about 20 to 30 seconds after Claude goes quiet, instead of after nearly two minutes: once Main has been silent for 15 seconds it tries a plain connection to Claude's host (or your proxy), and again 5 seconds later. The minute before the thread line counts from the mark. In a narrow window the same words now also show as a line under your message, not only as a tooltip on the hourglass (#1898).
- A "can't reach Claude" mark that only Talos's own connection check made no longer hides a real "stuck": stuck still raises on its normal timer while the label shows. If Claude's output arrives while only that check says it is unreachable, Talos takes the label away, stops using the check until the supervisor restarts, and logs one line. A connection error Main itself reports still holds stuck back, and stuck starts a full timer again once Claude answers. `run/main-state` gets an optional third line, `api_source=probe`, when the check alone made the mark (#2022).
## Threads list

- A thread's row in the Threads list now shows its newest message and its time, even when an older notice from the app (such as a dropped message) was added after it. The row agrees with the bottom of the thread (#1749).
## Schedule detail

- Editing a background job that failed earlier today (a new time, or a new task) now clears that failure, so a one-off you set for later today does run, instead of saying Saved and never starting (#1785).
- A job held for review no longer lists "Next:" times; it says it is paused until you review the change (#1756). A background job no longer says "Still runs if your agent is back", since it does not use the agent.
## Help covers Schedules

- Help now has a Schedules section: how to make a job (tell your agent, fill in a form, or Heartbeat), what "With my live agent" and "In the background" mean, Run now, Pause all and the switch on each job, what "on hold" means and what Review does, and what to do when Talos says it does not manage the scheduler yet. Searching Help for "schedule", "job" or "on hold" finds it (#1754).
## Largest text on a phone

- With Text size set to Largest on a phone, the "Threads keep topics apart" card now scrolls away with the thread list instead of staying pinned and squeezing it to a row and a half, and the bottom tab labels stay on one line (cut with an ellipsis if too long) with the unread badge beside the Threads icon instead of on top of it (#1750).
## Keyboard focus

- Keyboard use is easier to follow (#1767). The sidebar's rows now show a focus ring in the light theme (it was black on the black sidebar and clipped by the scrolling list). The Settings menu in the sidebar closes when focus goes anywhere else, even if it was opened by hover. Closing a sheet such as Library puts a visible ring back on the button that opened it. When you decline or send a card from the keyboard, focus moves to the card's one-line status instead of being lost. A card's menu button now reads "More actions for" and the card's title, so a screen reader can tell cards apart.
## Thread agents on the Mac can ask for your OK

- On the Mac, a thread with its own agent (the SDK) can now show the OK card for a file write or a command. Before, every such call was refused at once with no card, and the agent told you it "was declined".
## Thread header on a narrow window

- The thread name keeps room for a few words in the header while your agent is busy, and the "Busy with another task" line folds to a small hourglass (its full text is the label and tooltip) when the window is not wide.
## Schedules on-hold banner

- The Schedules banner for jobs held after a change outside the app now says how many are held and names as many as fit, ending on whole names ("10 jobs changed outside the app and are on hold: a, b, c and 7 more."), instead of cutting a job name in half.

## Message order

- Messages sent close together now reach your agent in the order you sent them, even when an earlier one takes longer to save on your device. A save that hangs holds the later ones back for at most 10 seconds.
## Schedule review cards

- The review card for a schedule changed outside the app now says "Proposed by: Changed outside the app" instead of "your form" (#1757).
- A bare `Bash` in a schedule's Allowed tools now says why it is refused, on that field: "Bash needs a command prefix, like Bash(echo:*)", and the field gets the focus. Refusals from the scheduler for the tools and catch-up fields also show on their own field instead of only "Some fields need a change." (#1781)
- A schedule that was changed outside the app and only gained allowed tools now shows what was added: the review card lists each new tool with a "+", each dropped one with a "-", and says plainly when a new tool can run commands or change files. Chronos now records the permissions and tools you approve, so the card has something to compare with (#1765). A job approved before this is filled in from what is on disk the first time Chronos looks at it, as long as it has not been edited since. If it was already edited outside the app before then, there is no approved list to compare, so the card says the approved tools are unknown and warns when a tool can run commands or change files. A job moved to a command is also called out as a widening. This needs the Chronos that ships with this version; an older one records no tools, and its cards say unknown.

## Messages a thread can't answer

- Main no longer takes over a thread's message by itself when that thread's own agent does not answer. Your message waits, you get one card ("Have Main take it" or "Keep waiting"), and Main only gets it when you tap.
- While anything is waiting, the thread shows a small line, "2 messages waiting · Have Main take it", so a waiting message is never lost. It goes when nothing is waiting. It needs a relay that lists `main-take/1`; an older relay or app shows no line and the card still works.
- A card the bridge made and a newer card replaced (such as the "can't answer right now" offer) now reads "Replaced by the newer card below" instead of "Expired". The app reads the `superseded` reason the bridge already sends. A card the bridge made (not one your agent drafted) no longer shows "Ask again", since the agent cannot re-issue it.
## Usage readings keep their age across idle syncs and sleep

- After the computer sleeps, an idle Main no longer makes an old usage reading look new. When any limit's figure changes, every limit in that update is dated as new, so a high weekly figure keeps stopping new workers.

## Replies shown twice

- A reply or card no longer arrives a second time, with a second notification, when your Mac sends it again more than 8 days later because it never heard that the server had it. This takes effect once your online relay is updated.
## Relay

- `talos-app relay disconnect` now says so and exits 1 when the connection file cannot be removed (for example a read-only Talos home), instead of reporting success.

## Online relay updates

- Connecting `talos-app relay connect` to a different relay service (another project, environment or service) now forgets what was tried for the old one, so the new relay is updated to the same release too (#567). Before, it inherited the old service's successful update and was skipped.
- `talos-app relay update` and the automatic update no longer redeploy your saved Railway service when this install's relay address is another host than the one that service served: update says to run `talos-app relay connect` again (#572).
- The relay-address check now also covers a connection made from a pasted service ID: `talos-app relay connect` records the relay host it was made for (`relay_host`), a connection that records none is refused until you connect again, a paused automatic update says so once in the thread and in `talos-app relay status`, and `relay connect` names any old attempt file it could not clear and exits 1.
- A relay the Talos app set up now has its relay address recorded in the connection the first time Talos checks it (one log line, no address in it), so automatic updates keep working and the address check then holds; if the file cannot be written, nothing is redeployed that run and the next run tries again. A token connection that records no address still needs `talos-app relay connect` again.
- `talos-app relay status` no longer says automatic updates are paused for a relay the Talos app set up before its address is recorded; it says the address is recorded at the next automatic check. Recording the address now checks for a connection made at the same moment right before it replaces the file, which narrows the window in which one landing at that instant could be overwritten (#1575).
## Relay update notices

- A "your online relay is on X" or "didn't update" line that could not be posted is now kept and posted at a later check, even after the bridge restarts (#570). Before, it was lost.
## Questions from Claude

- A decision card whose second option sat on the red kill button no longer happens: the card tool refuses a kill button that is not worded as a short plain cancel, and Main is told to offer a pick between options as reply choices instead, so your choice always reaches it (#1621).
- The body of a decision card now shows lists and bold properly instead of raw `**` and `-` marks (#1621).

- A typed answer to a question card now reaches Claude exactly as you typed it, with the spaces inside it kept (two spaces in a folder name no longer become one).
## Diagrams in replies

- A Mermaid diagram in your agent's reply now shows as a picture you can tap to enlarge, with a button to see or copy the code. A diagram that cannot be drawn stays as code.

## Terminal

- In the browser and iPhone terminal, select some output and tap "Quote in chat" to put it in that chat's draft as a labelled, removable quote (cut at 16,000 characters, colour codes and control characters removed). It goes out only when you press Send, and it is never saved to disk.
## On a phone

- When Delete on a message that failed to send does not go through, the message now shows "Couldn't delete. Try again." under its buttons, instead of nothing.
- Pressing Back from a setup link to the plain `/enroll` address now brings the "Or type the link or code" field back, instead of leaving "Continue with passkey" on screen for a link that is gone.
- Opening the phone menu, or any other side sheet, no longer logs a blocked inline style in the browser console; the page-scroll lock now uses a stylesheet the app's security policy allows (#852).
- A very long attachment name on a card now wraps inside the card instead of running off the edge, and hovering it shows the full name.
- A very long workspace path in Thread files now wraps inside the screen instead of making the page scroll sideways; the full path is still in its tooltip.
- A long unbroken word in the Home search now wraps inside the screen in the "Nothing here matches" line instead of running off both edges.

## Gmail

- Gmail no longer shows your last inbox message again after the inbox has been quiet for more than a week, and mail that Gmail dates a few hours before it arrives is still picked up. If you already use Gmail with Talos, paste the updated script into your Apps Script project (your connection and settings are kept).

## YouTube transcripts

- The YouTube transcript helper now finds its package in the shared Talos venv even when your Python comes from another venv built on the same Python.

## Apple Notes import

- The Apple Notes importer no longer changes text you typed that looks like an HTML entity: a note saying `&amp;` or `&lt;` now imports as exactly that, not as `&` or `<`.

## Compaction

- When a conversation is compacted, your agent now also keeps recent one-line dated lessons, this project's recent feedback memories and a root learnings file, and says how many older lessons did not fit.
## MCP servers

- `/mcp reconnect <name>` redials one MCP server and `/mcp sign-out <name>` forgets its sign-in, from the phone. A server you switch off with `/mcp disable <name>` now stays off after the session restarts, until you switch it on again with `/mcp enable <name>`.
## Sign in to a tool from your phone

- A tool (MCP server) that needs you to sign in now gets a "Sign in to <name>" card in your main chat on its own, once for each time Main starts, and it shows the address of the tool so you can see where you are signing in. Tap its button: your signed device asks for the sign-in page, and only that reply carries the page address, which opens in a new tab. If the page ends on an error (your phone cannot reach the address on your computer), copy the address and paste it under the button, then tap Done. The pasted address must be the very address the sign-in sends the browser back to, with one code and one state, or it is refused. A thread whose tool needs a sign-in shows a short "Sign in from Main" note instead: sign in from Main, then run `/mcp reconnect <name>` in the thread. `/mcp` now says "sign in needed" next to a tool that needs it. Only your signed device can start or finish a sign-in, the sign-in files are ones the agent cannot read, and nothing you paste is written to a log.

## Add a tool

- The Tools tab of the session panel has an "Add a tool" button. Paste a web address, or the command that starts a tool, give it a name, and your main agent can use it. Talos keeps the list in its own folder and never writes Claude's own settings. You can also pick tools you already set up in Claude (Talos only reads them, and you type any key or token again), remove a tool, and allow an added tool in a thread's tool list.
- A tool added by a local address such as `http://127.0.0.1:8765/mcp` is now named from its address and port (`127-0-0-1-8765`) instead of the bare number "0".
## Put back the last good setup

- On a standard install, “Put back the last good setup” now finds the `talos-app` command the installer put in `~/.local/bin`, even when that folder is not on your shell’s PATH. Before, the restore was skipped with “talos-app not found”. The phone notices about it use the same command.
## Chat on this Mac

- When you use Talos without a server, the chat window now says it is your agent's chat on this Mac, and a "Get the full app" button opens the Join a server box, where you paste an invite link. The note goes away once a server is set up.
## Desktop companion

- The Mac companion no longer sits on top of a dialog's buttons (such as Create thread in New Thread): while a dialog is open he steps to the nearest clear spot and goes back when it closes (#1535).

## Memory notes

- The nightly memory review can now check proposed wording fixes without a model (the old sentence must stay inside the new one, nothing dated or numbered may be lost, the evidence must say it) and, only if you switch it on, apply up to five a night, each backed up and undoable with the usual revert. It is off by default: until you switch it on, every such fix goes to your to-do list and no note is edited. The night job does not propose such fixes yet, so switching it on changes nothing until a later update adds that step. A newer statement that overtakes one line now queues as a line-level stale fact instead of marking the whole note replaced, unless the whole note is replaced.
- The nightly memory review now lists notes past their own review date before it thinks, says honestly whether a weak search was already answered by a note (and drops the claim when it cannot quote the note), and rechecks its own to-do list before adding to it: items already fixed or about a note that is now archived are cleared with a record, repeats are dropped, and an item whose note is gone, archived or no longer says the quoted text is held back, and the digest says why. If you edit the to-do list while the review runs, your edit is kept and the tidy-up waits for the next night. None of this edits a note.
- Memory search: asking about a named person or project ("Orrery Atlas budget") now brings that note without burying the answer under every note that links to it, links from index, README and daily-log files no longer count, and the night review no longer fills its related-note slots with notes that already link to the one it is reading.
- Your agent's memory search now updates faster after you edit a note: only the passages you changed are processed again, not the whole note, and lists that are only links to other notes are no longer searched. The first search-index update after this release re-checks every note once by itself and processes only the passages that differ, so the new rules apply to old notes without you doing anything.
- Memory search dates each note by what it is about (daily-log name, dated name, frontmatter) instead of when the file was last touched, fades the recent-note boost over a 90-day half-life, prints `today:` and each hit's date and origin, and says "likely not recorded" when the best note holds little of what you asked.
- Memory search: a question that names a person or project your wiki has a note for now brings that note first and the notes that link to it, and searches started together take turns instead of fighting over the search index.
- Your agent's wiki notes can now carry a one-line `description:` (the lint asks for one), a `source:`, a `verified:` date, `aliases:` and `superseded_by:` / `supersedes:`, and `wiki/README.md` says how to write each. The note check warns, and does not fail the run, on a missing or YAML-breaking description, a `verified:` that is not a date, a superseded note with nothing pointing at its replacement, and a bare `superseded_by:` or `supersedes:` name that matches no note. A `[[link]]` to a missing note is a broken link and fails the run, as it always did. New notes from the installer start with a description.

- Your agent's wiki can now have an `index.md` in every folder, plus a root map, made from the notes by `scripts/wiki-index.py` (one line per note, from its description). The weekly wiki check tells you when they are out of date, and the lint warns instead of failing. A folder's own hand-written `index.md` is never overwritten, and your `_index.md` is left alone.

## Session controls

- Session controls now stay visible while the Mac is sending fresh updates, even when your device clock is a few minutes ahead. They also expire on time if your clock is behind.
- A skill or plugin command picked from Main's `/` list (or typed with its arguments) now runs when Main is on the SDK, instead of being refused as "changed since the list was loaded" (#1739). A command that really went stale says the list updates by itself and to pick it again, instead of pointing at a Reload that does not exist.
## Voice settings

- If Settings can’t load the voice controls from your Mac, you can now choose “Try again” without leaving the page (#1121).
## Offline search

- When you open a search result offline, Older and Newer now let you read the rest of the conversation saved on this device.
## Voice previews

- In Voice settings, playing a new sample stops the previous one. Leaving the screen also stops the sample.
## Slash command output

- “Behind the curtain” now shows the output of local commands such as `/cost` in SDK threads.
- A skill in the thread's `/` picker now says "Sends as message", the same words Settings uses for it, instead of "Typed into the session".
## Searching your messages

- When you filter search to your own messages, you can still find the note you wrote when sharing a page. Words from the page itself only match when you search all messages.
## Search

- Search now finds words inside text files added to a message after Talos has already indexed it.
## Memory folders

- If a configured notes folder is missing when Talos starts, Memory comes back on the next five-minute check after the folder returns.
## Command results in chat

- Chat now shows command results even when they include a tip to run the same command, such as `/context` again.
## Unanswered messages

- If a thread session posts a card in a sub-thread and stops before answering your message in the parent thread, you now see a notice in the parent thread.
## Schedule history

- Schedule history now shows the ten most recent runs, whether they ran in a session or in the background. Older session runs could hide a newer background run.
## Page updates

- Retrying a page update after a lost acknowledgement no longer posts a second copy of the update in the thread.
## Voice on this Mac

- If you remove your selected voice command, you can now switch back to your downloaded voice in Settings → Voice by choosing “Automatic” or “This Mac only”.
- Choosing Remove while the voice is still setting up now stops the setup at once, instead of starting the next install steps first.

## Undo after a message changes folders

- When a message moves to a subfolder that Git ignores or to a nested repository, Undo now saves and restores the files where the agent worked. Previously, Undo could report success and leave those edits in place (#1076).
## Webhook field mappings

- Clearing a custom title, summary or link field and saving now restores the default for that field on the next webhook.
## Google Calendar changes

- When a meeting moves back to a room or time it used before, Talos now reports that change too. If you already use Google Calendar with Talos, update your Apps Script to get this fix.
## Undo to here

- When Talos removes an older undo point to make room for a new one, the message menu stops offering “Undo to here”.
## Google Calendar

- Moving one meeting in a recurring series beyond the next 14 days no longer triggers a false cancellation. To get the fix, use the updated Apps Script and add the Google Calendar API under **Services** before running `install`.

## Main starts again after a refused start

- On a Mac that runs Main in the background, a first start refused because Claude was not signed in no longer leaves Main down for good. Once you have signed in, your next message starts Main again, without restarting the Mac (#1432). Talos never retries a refused start on its own.
## Shared SDK commands

- Typing `/mcp`, `/mcp disable <name>` or `/mcp enable <name>` for Main, or in a thread Main answers, now works when Main runs in the background (the SDK runtime). Before, every one of them answered "The session isn't running; start it first." and nothing reached Main (#1469). A bare `/mcp` now lists each MCP server and whether it is connected, failed or disabled. Disable and enable really turn the server off or on in the running session and say so, or say the session has no server of that name. This works in thread sessions of their own too. When a command is refused, what you typed stays in the message box.
## Old background helper

- A Mac that once ran an older Talos kit no longer fails a fresh setup with "Talos is taking too long to start". The old kit left its own background helper running, and the new app refused to touch it; now the app stops it, keeps a copy of its old file in the Talos logs folder, says in one line that it replaced it, and starts its own (#1393). If the old helper will not stop, the app says so in one plain line.
## Mascot

- The Talos mascot now shows only in the Mac app. A web browser and the iPhone app no longer draw it, and the sidebar, empty screens and error pages there are just text.
## PDF navigation

- Use the arrow keys or Page Up and Page Down to turn pages in an expanded PDF or a PDF opened in its own tab.
## Message drafts

- If you switch threads as you finish typing, the whole unsent message is there when you return.
## Run in Terminal

- Run now skips untagged code blocks that look like Markdown or HTML. You can still run shell commands with one tap, including commands in blocks marked `console`.
## Terminal pane

- When the Terminal pane accepts a Run, the message gets its second tick right away and the thread no longer shows Queued while you wait.
## Thread header

- Long thread names now end in an ellipsis so the status stays clear of the Library button, even with Terminal open.
## Opening a thread

- Threads open at the latest message and stay there as images, cards and attachments load. Scroll up to read earlier messages without being pulled back down.
## Thread sessions after a plan switch

- On computers running the Linux supervisor, a thread whose saved session was started under your other Claude account no longer freezes on Claude Code's "This session belongs to another account" question (#1288): Talos answers it by itself by keeping the same conversation, never copies the session or exits, and leaves one quiet line in the thread. When it cannot finish, you get a card with that one button (or the thread's line, on an older relay). The Mac app does not handle this screen yet.
## Main's notes on the SDK runtime

- When Main runs on the SDK, a message of yours that names a note of yours (a person, a project) now comes with a pointer to that note, once per conversation, as it already did for a thread and for Main in a terminal. A compaction or a clear starts the pointers again. The `memory-reflex.off` file and the developer setting for note pointers switch it off, as before. Main's own "new message" line is no longer read as if you had typed it, so it can no longer point at a note by accident. Main can also open a pointed note with its own read tool, which asks the way any tool does. A thread that gets its own folder when Talos cannot tell how Main's memory is set up now has Claude's own memory switched off, so it never keeps a private second memory.
## Inbox

- Priority and Other show how many items need attention as soon as the inbox loads. Snoozed items count again when they wake up.
- After you release the mouse outside an Inbox row, clicking the row opens it without accidentally marking it Done or snoozing it.
- If Priority or Other fails to load, you can try again and still read saved items. “Inbox zero” appears only after the tab loads successfully.
- Marking an item Done or snoozing it now shows one Undo button and keeps the Inbox header visible.
- Snoozed items no longer hide older open items in Priority or Other. Each tab shows up to 200 open items, and snoozed items still appear in Up next.
## Offline messages

- If you close a browser tab while a message is waiting to send, another open tab now sends it when you reconnect. You no longer need to reload the page.
## Thread files

- After opening a thread folder from the Thread files list and tapping "All thread files", the browser Back button now goes to the screen you came from instead of showing the folder list a second time.
- On a phone, pressing Back while previewing a file now returns you to the file list in the same thread folder.
## Read aloud

- After you change the voice or speech engine in Settings, tapping Read aloud again on the same message uses your new choice.
## Jira comments

- Jira comment summaries now keep @mentions and separate words across line breaks.
## Permission review

- On your phone, pressing browser Back in a permission review closes the review and leaves you at the pending card in its thread.
## GitHub mentions

- Editing a GitHub issue now alerts you only when the edit adds your @mention. Changing the title or keeping an existing mention in the description no longer repeats the alert.
## Jira notifications

- Jira webhook notifications now say when someone edits or deletes a comment. Deletion notices leave out the deleted text.
## Installing over an earlier agent folder

- When your agent folder already holds something that is not a Talos agent, the installer stops and says so. Quit the Talos app and stop any agent sessions, then run `./install.sh --move-existing-aside` (or add `--move-existing-aside` to the kit installer): your folder is renamed to `<folder>-old-<time>`, nothing in it is deleted, and a fresh agent is installed. A folder that already is a Talos agent is updated, not set aside.
- After you release the mouse outside an Inbox row, clicking the row opens it without accidentally marking it Done or snoozing it.
- If Priority or Other fails to load, you can try again and still read saved items. “Inbox zero” appears only after the tab loads successfully.
- Marking an item Done or snoozing it now shows one Undo button and keeps the Inbox header visible.
- Snoozed items no longer hide older open items in Priority or Other. Each tab shows up to 200 open items, and snoozed items still appear in Up next.
## Offline messages

- If you close a browser tab while a message is waiting to send, another open tab now sends it when you reconnect. You no longer need to reload the page.
## Thread files

- After opening a thread folder from the Thread files list and tapping "All thread files", the browser Back button now goes to the screen you came from instead of showing the folder list a second time.
- On a phone, pressing Back while previewing a file now returns you to the file list in the same thread folder.
## Read aloud

- After you change the voice or speech engine in Settings, tapping Read aloud again on the same message uses your new choice.
## Jira comments

- Jira comment summaries now keep @mentions and separate words across line breaks.
## Permission review

- On your phone, pressing browser Back in a permission review closes the review and leaves you at the pending card in its thread.
## GitHub mentions

- Editing a GitHub issue now alerts you only when the edit adds your @mention. Changing the title or keeping an existing mention in the description no longer repeats the alert.
## Jira notifications

- Jira webhook notifications now say when someone edits or deletes a comment. Deletion notices leave out the deleted text.
## Nyx

- The Nyx copy in this repository catches up with live Nyx: Claude's claude.com sign-in callback is allowed next to claude.ai's, and `NYX_RELAY_CALLBACK` can list several relays separated by commas (#1486). A core deploy from here no longer cuts off a relay or Claude's newer sign-in.
- Taking a relay off `NYX_RELAY_CALLBACK` now cuts off everything its connections were granted, not just page reading: full Nyx access, chart access and their refresh tokens stop at once (#1488). Before, a removed relay that had also been granted full access kept it, and could renew it.
- Nyx code now changes only in this repository's apps/nyx. The separate Nyx repository becomes a mirror that scripts/nyx-mirror.sh updates, and it only ever moves forward.
- The Nyx core's healthcheck is now `/healthz/live`, which answers only when the build has those features. A core built without them fails its healthcheck, so the deploy is refused and the running core keeps serving. Deploy the new core first, then change the healthcheck path (DEPLOY.md).
## Memory search

- Memory search now keeps a quiet list of searches it could not answer well, and of notes your agent flagged as wrong or missing. The nightly dream run looks at that list to decide where to check first (it is never treated as proof). It skips private searches and can be switched off.
- Memory search now ranks a note marked as replaced (`status: superseded` or a `superseded_by:` line) below current notes and labels it, instead of ranking it like any other. Such notes are still found, and links to them are labelled too.
- Memory search now cleans what it prints from your notes: invisible and direction-changing characters are removed, text that looks like a control tag (such as a system reminder or channel tag) is made harmless, and a line that reads like an instruction to the assistant is kept but marked as instruction-like text from the source. Recalled text is treated as information, not as orders.
- Memory search no longer rates a keyword-only match as "high" confidence just because it was re-ranked. Only a note found by both the keyword search and the meaning search counts as confirmed.
## Shared Settings

- When the Talos Mac app is closed, a held agent start now says "waiting for the Talos app to open" instead of "the host seal is not intact", which read like a broken install. Nothing is wrong: the agent starts by itself a few seconds after the app opens. A real seal problem still shows the app's own reason.
- Settings on the web and iPhone now groups everyday choices by task. Open Notifications & voice for quiet hours, or Account & devices to pair a phone. Manual setup and service controls are under Advanced.
- In the new Settings, Set up my agent is on the Agent page, Quiet hours show their time zone with a link to change it, and the thread-name and message-text choices stay visible in the Mac window and iPhone app and say they apply to all your devices. An old Settings bookmark opens the group and panel its section moved to.

## The Mac app says version 0.1.36

- This release is 0.1.36. You can now pin a document in the Library: a Pin in Library button (Unpin once pinned) sits on page, Markdown, text, PDF and HTML cards and on file chips in the chat, and the Library has a Pinned section at the top that opens each one. Pins are the same on every device, up to 200, and at 200 the button says "You have 200 pins. Unpin one first." Your main agent and your background jobs can read the list ("List the documents you pinned") but cannot change it; thread agents cannot see it (#1819).
- When Main runs on the SDK and Claude can't be reached from this computer, Talos now says so within about half a minute instead of after almost two. With a turn open and nothing heard from Claude for 15 seconds, it makes a plain connection to the address Main uses (nothing is sent and no sign-in is used), and two failed tries in a row show "Can't reach Claude right now" in the header and the thread line. The label clears when a try works or Claude's output arrives, and a retry that gets an answer from Claude with an error status also ends it (#1898, #1968). At narrow widths the label also shows as a line under the newest message. If only that check says Claude is unreachable, it does not hide a real stuck notice, and when Claude's output arrives, Talos stops using the check until the background helper restarts (#2022).
- On the SDK, a Main that really stops answering now shows as Needs you on your phone ("not answering") and in the Mac menu bar. When Main itself reports that it can't reach Claude, it does not count as stuck, and once Claude answers again Main gets its full waiting time. If only Talos's own connection check says Claude can't be reached, a real stuck notice still shows on time. A stuck Main no longer holds back a restart (#1786, #2022).
- When the SDK gives up on Main for good (it can't start, or crashes or exits over and over), the Mac app now puts Main back in its terminal pane with the same conversation and tells you once in one line. It stays there until you change the setting; Restart and Quit act on the pane that runs. A sign-in stop is left to the sign-in flow, and an SDK you turned auto-restart off for does not fall back. Switching back to the SDK first checks that the pane's folder matches the folder the SDK would use, and refuses rather than guesses when it cannot tell (#1814).
- Updates no longer count the time your Mac sleeps. A night of sleep used to spend the 2-hour wait, so the first look after the lid opened gave up with "your agent was busy for 2 hours" (#1692). When an update is put off because an agent became busy, the window says so with a plain reason and keeps Update now, instead of a spinner for work that is no longer running (#1873). Claude's idle git helper no longer counts as background work that holds an update or a switch.
- Your own Slack DMs and mentions are no longer lost because channel chatter used up their limit. Channel chatter that Talos filters out used to spend the per-connection limit that a DM or mention needs; now only messages that pass the filter count against it. Events Talos filters out, turns away or has no room to hold now have limits of their own (events signed only by an old signing secret 20 a minute, the rest 600 a minute) instead of none (#1917).
- On the SDK, an idle thread that has a live /loop or a scheduled job its agent set is no longer put to sleep when its idle time runs out. When Talos has to make room under the live-session cap, it puts a thread with no loop to sleep first, and if it has to stop one that has a loop, it says so in that thread (#1665).
- Nyx fixes: "Claude is connected" in set-up now shows only once Claude has finished signing in with full access and that sign-in has not run out (#1938). An import counts only its own pages, and the cleanup of stuck imports leaves one this server is still running (#1913, #1920). Bringing back a version, or a suggestion that changes no words, no longer rewrites the current version's history row (#1943). A malformed or oversized request to Nyx now gets a 400 or 413 answer instead of a server error (#1939), and search paging is stable (#1941). A Nyx agent in a sub-thread is judged by the tool list the thread really launches with, including one it inherits from its parent (#1953).
- Quit and stop is quick again with the SDK. The status refresh froze while the quit was held, so the quit waited out its 15 seconds after Main was long gone. Now the menu and menu bar show one "stopping" state, hide "You stopped your agent." and Start, and disable Restart while it waits (#1865). The window's header does not say stopping yet.
- An archived thread can be deleted from its settings, after a confirm card that names it, to make room under the 40-thread limit. Main, the inbox, the default thread, a live thread, a parent and a thread with a card still waiting can't be deleted, and your files and folders are not touched. The New thread sheet now says how to make room beside the disabled Create button (#1816).
- Two threads can no longer share a name: renaming a thread, or making one, with a name another thread already has is refused under the Name field, and an empty name says "A thread needs a name." (#1867).
- On a Mac with no browser yet, the Browser panel offers "Install browser (about 202 MB)", shows the download and opens by itself (#1870).
- Notes you mark confidential or archived aren't brought up unasked. A note whose status starts with archived or superseded, including forms such as "superseded by [[x]]", is left out too: the morning brief, the weekly check, the deep-dive pick and the memory reflex skip it. The dream cycle skips confidential and archived notes and any status that starts with archived; it still reads a superseded note but leaves it unchanged. A privacy mark is found however it is written: in another capital style, repeated (one yes is enough), nested inside another key, or quoted. Any value that is not clearly no (false, no, off, 0, null or empty) counts as yes, and a block that does not parse counts as private unless every line in it is a plain field. A status that does not start with archived or superseded stays visible, and a status list counts only if an entry in it starts with one of them. A weekly-check row that names a private note by another spelling, its title, an alias or a [[link]] is hidden too. Notes under a personal folder and macOS dot-files are left out of search and the index, and an index built by older code is rebuilt (#2021, #2016, #2047).
- Fewer lost messages and answers. A message you send again after the relay forgot its id (about 8 days) is confirmed from the stored copy instead of answering "Nothing was sent" (#1954). A database error while resending queued messages no longer drops one as unreadable (#1974). A background job whose finish answer was lost is closed once the scheduler says the run is late, instead of finishing it again every tick (#1973). A replayed control result goes out under a new id so the relay does not drop it (#717). A quoted reply no longer comes back after you leave mid-send (#1951), and a typed command after a thread switch, or a failed early draft save, no longer loses your words. A schedule card you approved while the bridge was off is no longer failed when the bridge starts (#1972). When Main answers your message with only a proposal card (a schedule, a setting or a permission mode), your message now counts as answered, so you no longer get a false "may not have been answered" line after a restart and the agent does not repeat the proposal (#1809). A message parked while its thread's session was busy now gets its own nudge to that session, not just the first one per session, and a message parked as "switched off" goes back to normal waiting once its thread is switched back on and can answer it (#1795, #1796). A quarantined owner message no longer drives the day-6 wake push and is reported as not delivered (#1597). A card Main posts settles the queued row that stood for it (#1809).
- Everyday polish. The command palette finds individual settings and opens the control, and Theme, Text size and Code font open as pages with Backspace to go back. Appearance has "Restore this device's defaults" that first lists what will change. Files of 1000 lines or more now draw only the lines near the screen, with real line numbers, so they open quickly; they scroll sideways instead of wrapping. Archiving a thread now archives its sub-threads with it, and restoring a sub-thread restores its parent. Sub-thread settings show what they inherit from the parent. The shortcut recorder refuses a key the Mac app or macOS already uses (such as Hide, Quit, Spotlight or screenshots) and says what uses it; on a Mac, a saved shortcut that clashes with one is dropped. Ctrl+Cmd+F no longer fires Cmd+F, and Shift+punctuation chords work. Another tab's theme, Appearance and pane layout changes are followed instead of overwritten. On the SDK, a bare /model in your main chat names the model running now and the one saved for the next start. In a main chat with no mod, typing /model with a model that is not in your model list now says so instead of switching to it (#1657). The Mac menu no longer closes by itself while you are using it (#1866).
- Smaller fixes. The Nyx helper line now quotes a space in the Talos folder instead of starting the session without Nyx (#2031), and a thread start is refused when a live session's locked MCP server list can't be read (#2038). Secrets such as GitLab, GitHub, Slack and Google API keys and passphrases are cut from logs and output, and Talos's own tools are listed in the Tools tab as a read-only row. A bridge restart no longer posts the same MCP sign-in cards and notes again. A declined pairing no longer ends the session of a device that was already paired, and a paired device can re-pair under a new passkey by proving its device key. A draft is no longer deleted when another tab has a newer one (#849). Search result snippets no longer cut a flag, family or skin-tone emoji in half, and an offline find-in-thread count is exact. An attached Word, Excel or PowerPoint file keeps its own extension when downloaded, a file name the relay shortens past 200 characters keeps its extension, and an attached audio file is labelled as audio, not a voice note. Schedules: a paused one lists no next runs, the name and instructions errors clear once you type a value, and a run reported as not started can't be claimed. Markdown contents lists match the drawn headings and a Mermaid reply hides its code in the same paint that shows the picture. The kit is now 1.2.3-cli, so existing installs get the newer kit, and an update that reports a kit problem now says so in a plain line. Claude Code is found in ~/.local/bin for plugins and the CLI. On the SDK, the Your agent sheet lists Main's own background tasks and subagents, and Stop ends one of them. The turn's Stop no longer ends Main's background tasks; tap "Stop background tasks (N)" in the session panel while Main is idle to stop them all (#1788). Disconnecting an integration keeps its inbox items (#1877). Signing out or removing a device clears the shared items still waiting on it (#1852). Main keeps a narrower permission mode you chose when its session changes (#1838). Two typed commands in a terminal pane no longer mix their output (#575). A Slack bot connection no longer learns its bot from an event that only the old signing secret verifies (#1916). On a database from before Talos recorded which messages came from Main, the check of whether your lead agent has spoken counts every recorded message again, instead of always answering no (#1999). Main's own linked-thread task is no longer counted as another session's words (#1999). A failed consent-card send no longer leaves a pending card or a stuck key, and a failed settle no longer fails an accepted proposal (#1809). Switching Main to Terminal after a refused SDK start moves to the pane straight away, and with no tmux the line says to install tmux 3.2 or newer and restart Talos (#1815). The group watcher now ends a stuck Claude with its own PATH, so a hung network folder cannot stop the kill (#1664). Phone and web: Page Up and Down scroll the conversation while you type, the keyboard layout holds across the first rotation, and the file list refreshes when you return to the tab (#1221). An unsent card edit survives Back and Forward and is forgotten when the session ends (#1225). A card with no details says so (#916), a Markdown card says why it was removed instead of staying on Loading, and pasting over a refused slash command clears its error. A draft of only invisible characters counts as empty (#1817), stronger contrast is used when your device asks for it (#1808), and the app badge waits for the session and first snapshot (#461). Memory folders: another tab's save no longer ticks past the 20-folder limit, and a folder shared by two roots is listed once (#1793). A session keeps listing a tool server it launched with denied after another session turns it on (#1585). Limit tools no longer suggests claude.ai connectors and refuses them in the box (#1712). Slash-command answers keep all their lines in the thread, and the note above the box shows the first line (#1693). A restored attachment older than the relay keeps files comes back as a failed chip that says "No longer on the relay. Attach it again." (#1267). In driving mode, when the spoken version of a reply can't be delivered, the phone reads the text reply aloud at once instead of waiting for it, and the "could not be delivered" notice itself is no longer read aloud (#1971). Read-aloud closes a code block only on a fence at least as long as the opening one (#1969). Integrations: the morning digest sends the current inbox priority (#651), a poll that finishes after Pause stores nothing and keeps its cursor (#649), and a credential read failure counts as a failed poll, not a stuck connection (#647). An SDK thread says so in the thread when a park's wait cuts a long turn (#1862). An expired snoozed card leaves Home's Up next (#1830), and the phone header's unread count leaves out archived threads (#1851). Relevance search reports the real match count, not the 200-row window (#1834), and Show more on a growing log appends the next chunk instead of restarting (#2012).

## The Mac app says version 0.1.35

- This release is 0.1.35. The Mac app now installs an update even when your agents never stop working: when an update is ready and an agent is in the middle of a turn, Talos says so in your main chat and gives the agents 3 minutes, then installs anyway. Your main agent restarts; threads keep working, except a thread in the background helper, whose current turn is cut off; that thread then gets a card to Send again or Dismiss it. Update now skips the wait, and typing in your main chat, or sending a message, still holds it (#1827). After the restart, each thread in the background helper whose turn was cut off gets one line: "Updated to <version>, your agent restarted." (#1827). If an update cannot start because Talos or your main agent is not in a state to restart, Talos says so once and tries again less and less often, up to every 6 hours (#1827). An update no longer rolls back with "the new app did not report healthy" when its background parts already ran the new version (#1871). On a Mac where Main runs in a tmux pane, a restart or update now takes over the pane it left running instead of showing Blocked, and a Blocked card clears itself once nothing holds it (#1827). The Terminal screen no longer says "Main · not started" when Main runs in the background; it shows Main as running with a note instead of a terminal (#1869). The Mac window is no longer thrown away and rebuilt just because its page is busy, such as after a long paste; the old page is now fully shut down when one is replaced (#1868). When Main runs in the background and this computer can't reach Claude, the thread header now says "Can't reach Claude right now · your message will go when it's back" instead of "Busy with another task", for the whole outage, and after a minute you also get one line in your main chat (#1786). A permission card for one of Talos's own tools now reads in plain words ("Change a Talos setting: theme → dark") instead of the tool id and raw JSON, and after you allow it the card says "Answered" rather than "Sent to Claude Code" (#1782). A click in the message box while a thread switch is still playing now puts the cursor in the box, so what you type next is kept (#1790). A bare Bash in a schedule's Allowed tools now says why it is refused, on that field, and the field gets the focus (#1781). A new Chat width setting, with Comfortable, Wide and Full width, is in Settings under Appearance, in a header toggle and in the command palette, and is kept per device (#1820). The working line now names what the agent is doing, such as "Running ...", "Reading ...", "Editing ..." or "Writing the reply" (#1721). The bundled open-source notices can be read from Settings, About (#573). A resolved card says "Saved" after a save button and "Cancelled" after Cancel (#1623). Creating a thread now sends the name exactly as typed in the field, and a typed rename says it is not saved yet (#1625). The Welcome check now says "Needs attention" with the way forward when Claude is found but its version cannot be read, instead of staying on "Checking…" (#1229). The Undo card says when the folder is shared with other threads, and that Talos cannot tell which files are whose (#1694). After a connection drops, the first reconnect try now comes within a fraction of a second, and Retry starts the wait over (#1733). A Run that was refused for waiting over a day is told once and leaves the queue (#1600). A device whose removal could not be saved to disk is now refused on every request, including after a reconnect, and its terminal and browser views end; a message sent just before you delete its thread is no longer refused as an unknown thread after a reconnect (#1643). A peer link code is refused when the outgoing list has no room for the new link (#1026). A scheduled-job alert held for quiet hours now survives a relay restart (#663), and a snooze wake-up is retried until the app has been told (#650). wake_me refuses impossible dates such as Feb 31 instead of moving to the next month (#1592). A background thread's turn that fails with HTTP 429 or an overload now shows as Failed in Behind the curtain (#754). Plus fixes across schedules, snooze, the relay, pairing, the thread list, the chat drop zone, voice driving, Nyx and Main in the background.

## The Mac app says version 0.1.34

- This release is 0.1.34. A thread with its own agent can now ask you to approve a tool on the Mac, as Main already could; before, the call was refused with no card (#1778). When the Mac app opens, it restarts its background helper if the helper is running older code than the installed version, once nothing is busy (#1806). Main in the background now uses the same Claude settings folder as Main in a terminal, so switching from the terminal no longer fails with "No conversation found" on a Mac that keeps a separate folder, and a missing conversation is no longer retried five times (#1811). Changing the Mac's time zone no longer makes the supervisor lose its lock and restart Main (#1776). Run now on a background job passes your Mac account name, so Claude can find its sign-in, and a run that fails for lack of a sign-in says so (#1780). The Schedules on-hold banner says how many jobs are held and names as many as fit, ending "and N more", never cutting a name (#1755). An outside-change review card no longer says "Proposed by: your form" (#1757). Tab now reaches the Mac window's links (#1789), Show more in Search no longer repeats or hides a result (#1646), messages go out in the order you pressed Send (#1652), and an always-allowed revised card now closes the card it replaces instead of leaving it approvable (#1635). Plus fixes across schedules and Chronos, the relay, offline search, keyboard focus, large text on the phone and the kit.

## The Mac app says version 0.1.33

- This release is 0.1.33. Main no longer takes over a thread's message by itself when that thread's agent does not answer: the message waits, and you choose "Have Main take it" or "Keep waiting" on a card, with a "messages waiting" line in the web thread. After "Quit Talos (stops your agent)" and reopening, the agent starts again when "Start my agent when Talos opens" is on (#1655); while you have stopped it, the thread says "Your agent is stopped" with a Start button instead of "Busy with another task", and the Mac menu offers Start. One failed process check no longer makes the background supervisor restart Main (#1747). The Mac menu bar keeps Settings…, Reload, Show Talos and Quick message after you open and close other windows (#1745). Choosing an option on a decision card no longer counts as killing the card (#1621). A schedule approval card no longer calls a restricted job "Read-only": it lists the job's tools and says first when any of them can do more than read (#1761). Your skills can be typed from the / list when Main runs in the background (#1739). Pane Main gets ready on a Mac without tmux 3.2 (#1577), a thread stuck on a refused key no longer blocks updates (#1588), and the supervisor log no longer repeats one line every second (#1586). Plus fixes across pairing, the relay, message delete and the Mac companion.

## The Mac app says version 0.1.32

- This release is 0.1.32. Switching the background Main off and on again in Settings now starts it again, and a plain quit no longer stops it; only "Quit and stop" does (#1555). The Tools tab of the session panel lists Main's tools and your claude.ai connectors, and its "Add a tool" button adds one from a web address or a start command; a tool that needs you to sign in gets a "Sign in" card in your main chat, and `/mcp` reconnect, sign-out, enable and disable work from the phone. Slash commands work in thread sessions too: the / picker lists the built-in commands and your skills, and /model and /effort stick for that thread. The Mac companion stays off the composer's Send and a dialog's Create button. A set-up Mac no longer opens on the Welcome screen, a copy opened from /Applications moves itself to your own Applications folder without asking, the agent always signs in as your own Mac account, even when the app was started by another tool (#1567), and long words and the largest text size stay inside a phone screen. Copy undo keeps hard-linked files linked on a Mac too (#1072). Plus well over a hundred smaller fixes across search, Memory, Library, Chronos, the relay and Windows set-up.

## The Mac app says version 0.1.31

- This release is 0.1.31. While an agent is answering, the Send button turns into Stop (Esc works too): it ends the turn, keeps what was already written, and shows only in the thread that agent is answering (#1544). Quitting Talos on purpose now stays quit instead of reopening, and switching Main from the terminal to the background runtime stops the old terminal Main first, so the switch no longer stalls (#1436, #1441). If the background Main fails to start, Talos now records why. The Mac's local-only chat window says what it is and how to get the full app (#1367), and the menu-bar status no longer claims Main is running when its bridge is down (#1082). A Mac on a release candidate now updates to the next release by itself. When Main runs in the background, typed slash commands show their answer in the thread, /model and /effort stay set after a restart, and the / list shows your skills and custom commands. Attachments are stored so a failed replacement can't lose the old file. Dozens more fixes cover search, the inbox, schedules, cards, pairing and memory notes. Everything in 0.1.30 is here too.

## The Mac app says version 0.1.30

- This release is 0.1.30. 0.1.29 was a release candidate that never reached the update feed, so this one carries everything in it too. Every thread now opens at the very bottom, including one you return to, instead of a few screens up. The Mac mascot walks with his legs moving again instead of sliding in a still pose, and settles back into his breathing nap after the Mac sleeps. When Main runs in the background (the SDK runtime), /context posts its answer in the thread, and the header's context figure matches it (#1531, #1533). Up in an empty message box finds your last prompt even in a long thread (#1534). A burst of identical "message failed its security check" notices shows once, in time order (#1530). The offline copy of the app is smaller. Dozens more fixes cover pairing, schedules, cards, the inbox, menus on small screens, and Start/Stop Main pressed quickly (#701). Search is rebuilt once the first time Talos opens after this update. Messages are searchable again within minutes; text inside attachments can take up to an hour or two on a long history. Everything in 0.1.28 is here too.

## The Mac app says version 0.1.29

- This release is 0.1.29. When Main runs in the background (the SDK runtime), typed slash commands now reach it and its topic threads: /mcp enable and /mcp disable switch a server, a bare /mcp lists them, and /context and /compact work (#1469). Main's header shows its context use, and slash commands no longer reset it to 0 (#1465, #1504). A "Chat / Raw feed" switch on SDK threads shows the SDK's own event stream live, with secrets hidden (#1466). On the Mac, the mascot glides instead of jumping, walks on 16 frames, breathes while he sleeps, and has a thinner outline. Restart in the Mac app starts an agent you stopped (#1487), Quit stops a background Main (#1467), a refused first sign-in no longer leaves Main stuck (#1432), and an update that waits says why (#1484). Threads open at the bottom (#1483), the PDF viewer pages with the arrow keys (#1470), and a fast thread switch keeps every keystroke (#1473). Dozens of smaller fixes cover the inbox, search, schedules, cards, settings and files, and your own search no longer matches files attached to pages you shared (#1527). The company spend meter finds Claude Code in ~/.local/bin (#1472). Everything in 0.1.28 is here too.

## The Mac app says version 0.1.28

- This release is 0.1.28. Updates no longer wait forever behind Claude Code's grey suggested prompt: Talos used to read that faint text in Main's input box as something you had typed, so the update, the restart after it, and the 0.1.27 catch-up never found a quiet moment (#1462). Your own unsent text still holds an update, including coloured text. Macs whose Main runs in the background (the SDK runtime) now update by themselves when Main and the bridge are up, instead of only when you press Update now. With automatic updates off, Check for Updates no longer hides the Finish update button (#1463). With automatic updates on, a catch-up that keeps finding Main busy now keeps trying, more slowly, instead of giving up after three launches, and shows Finish update as a shortcut. **Stranded on 0.1.27 or older with an update that never happens?** Install 0.1.28 by hand, then open Talos once. Everything in 0.1.27 is here too.

## The Mac app says version 0.1.27

- This release is 0.1.27. A Mac that was updated by installing the app by hand, while its agent code folder, background helper and bridge stayed on the old version, now catches up on its own: when Talos opens, it moves its code folder forward to the app's own release, restarts the bridge, the helper and your Main agent onto it, and checks that they came back (#1458). It only moves forward, or across to an older public release it can confirm by its tag; with automatic updates off, it shows a Finish update button instead. In the background runtime, a background task finishing while Main is answering no longer withdraws the approval cards Main is waiting on or ends its turn early (#1454). **Stranded on an older version?** Install 0.1.27 by hand, then open Talos once: it finishes the update itself. Everything in 0.1.26 is here too.

## The Mac app says version 0.1.26

- This release is 0.1.26. A resumed conversation that still shows an old "Login expired" line above a normal input box is no longer taken for a sign-in screen, so Talos stops saying Claude is signed out, and a waiting update goes ahead (#1453). The line counts as old only when newer messages follow it; a sign-in error as the last message, a "Not logged in" line under the input box, or the sign-in screen itself still asks you to sign in. Updating a Mac that runs the agent from a Talos code folder now also fetches the release's own tag, so the log names the release (for example mac-v0.1.26) instead of the previous one plus a commit count. A Mac on 0.1.25 with a stale "Login expired" line keeps the false sign-in flag until it updates to 0.1.26; if updating is blocked by it, install 0.1.26 by hand. Everything in 0.1.25 is here too.

## The Mac app says version 0.1.25

- This release is 0.1.25. Updating a Mac whose agent runs in the background (the SDK runtime) now restarts everything onto the new version: the bridge, the background helper and your Main agent. Before, the update said "Talos updated" while all three kept running the old code until the Mac restarted (#1449). Talos now checks that each one started after the update and runs the new code, and if the background helper cannot be restarted it tells you and goes back to the previous version instead of saying "updated". Restart your agent in the Mac menu now works on the SDK runtime too, whatever terminal setting you have, while your agent is running or stuck starting: it asks first if your agent is in the middle of work, restarts the background helper (so background thread sessions restart too) and says so if Main does not come back (#1419). Known limit: if the update is undone after the restart, the app that comes back is the previous version, which cannot restart the helper again on this first hop, so restart your Mac then. A Mac already on 0.1.24 with the SDK runtime is still running old code: this update restarts it for you, so choose Update now; if you cannot update, restart your Mac, or choose Restart your agent in the menu after installing 0.1.25 by hand. Everything in 0.1.24 is here too.

## The Mac app says version 0.1.24

- This release is 0.1.24. Updates are no longer refused for good after Claude Code writes its generated plugin types folder into the Talos kit on a CLI start: the updater now treats that folder as not a change, and when an update is refused for changes of its own, the message now names the first few files. A Mac that is already stuck does not recover by itself, because the update check that refuses runs from the app you have installed: install 0.1.24 by hand, or delete plugins/talos-app-mod/.claude-plugin/types/.gitignore in the Talos code folder and check for updates right away, before starting a CLI session. On a Mac, Main's "I am using this for local development" button works again, Main answers Claude Code's fullscreen renderer offer with Not now by itself (and keeps any setting you chose yourself), and a permission card that expires on another day shows that day. Everything in 0.1.23 is here too.

## The Mac app says version 0.1.23

- This release is 0.1.23. A new thread agent no longer stops on Claude Code's one-time notices (the fullscreen renderer offer and the auto-compact question): Talos answers them the no-change way, and anything it cannot safely answer becomes a card. Talos's own MCP server is approved in advance only in Talos's own agent folder, never in a project folder. Permission cards now show the day they expire, and a hook's card closes when its wait runs out. Everything in 0.1.22 is here too.

## The Mac app says version 0.1.22

- This release is 0.1.22. The tmux that comes with the Mac app no longer crashes on start on macOS versions before 27, so agents in each thread run again instead of falling back to running directly. Builds now check that tmux starts before they ship. Updates now follow on from the release you have, so moving from 0.1.20 works. Everything in 0.1.21 is here too.

## The Mac app says version 0.1.21

- This release is 0.1.21. Permission questions from your Main agent on a Mac now reach you even when the Mac app has not refreshed its worker list, so sending to a linked peer works again. Everything in 0.1.20 is here too.

## The Mac app says version 0.1.20

- This release is 0.1.20. Your agents can make and show a peer link code when you ask for one, and a command you type in your own Terminal goes through. If an agent makes one because you spoke a moment ago while text from outside had reached another thread, Talos tells you in your thread. Permission questions from your Main agent on a Mac reach you again. Everything in 0.1.19 is here too.

## The Mac app says version 0.1.19

- This release is 0.1.19. If your Mac runs 0.1.18 and Talos says it can't update, download 0.1.19 and install it over the old copy: your agents, settings and conversations are kept. After installing, restart your Mac once so your agent runs the new version. Update now works when your agent runs in the background, and the agent picks up the new version after your Mac restarts. Connect this Mac sees an agent that runs in the background, a changed key or relay address restarts the agent so it uses the new one, and two Talos copies or two agents never run side by side. Return sends a chat message and Shift+Return starts a new line. Everything in 0.1.18 is here too.
- Known issue: on a new install, Restart your agent in the Mac menu is greyed out. To restart, use Restart agent on your phone, or restart your Mac. A fix is coming in the next update.
## Open PDFs from chat

- PDF attachments show a preview in chat. Tap it to page through and zoom, open the Talos PDF viewer in a browser tab, or download the file separately.
## A roomier chat composer

- Tap the empty space in the chat card to start writing. In Safari on iPhone or iPad, **+** opens the system attachment picker. Find **Report a bug** in the header menu, or in Talos’s **+** menu when it’s available. Use **Browse turns** in the chat header to jump to an earlier message.

## Two new starter skills

- Ask “What should I build next?” for ideas ranked from today’s and yesterday’s activity. Ask for a social post or reply to get a draft you can edit and share yourself.
## Memory in agent threads

- Open a thread’s Memory tab to choose whether its agent uses your shared notes and remembers where it left off. Memory starts on for each agent.
## Rewind a chat

- In a chat with its own saved conversation, open the menu on one of your earlier messages and choose **Rewind chat**. You can carry on from that message. Later messages stay visible in grey, and any work the agent already did stays in place.
## Read a video on your computer

- The kit has an optional skill that writes down speech, takes pictures of important moments, and reads words on screen. Ask “What happens in this recording?” and give Talos the file.
## Linked threads

- Choose where a thread can pass tasks in its settings. Each task shows up in both threads with a link between them. The agent answers in the thread that got the task.
## Notes between agents

- Threads show one line when an agent hands another agent a note. Tap it to read the note, and tap again to fold it.
## Pictures in chat from web searches

- When a web search turns up useful pictures, Talos can include up to three with its answer. Tap a picture to see it full size.
## Web research in Nyx

- Ask an agent connected to Nyx to research a question. It saves a page with the answer, its sources and the date it checked them. Say “Refresh this page” to have it check again and update the same page.
## Starting a chat

- The first time you visit Home on the web, Mac or iPhone, a short tip shows you how to start a chat. Choose Got it to close it.
## Start a side chat and review a plan

- Open the thread menu and choose **Start a side chat** to have a separate conversation in the same folder.
- When Claude asks to start its plan in an SDK session, you can read it, start it, or send back changes.
## Sounds and Greek flourishes

- Turn on Chat sounds in Settings → Notifications to hear a clay tap when you send and a lyre pluck when Talos replies in the open thread.
- Pottery figures decorate the loading screen and empty chats. The idle status ring has a Greek-key pattern. The resting mascot holds a pumpkin in October, wears a laurel wreath on October 28, and dresses in a toga for New Year.
## Memory search

- New notes show up sooner when several folders share the search index or the disk rounds file times to seconds. Rebuilding the index now tells you when some notes were left out of search.
- Memory search now ranks a note marked as replaced (`status: superseded` or a `superseded_by:` line, also written as a list) lower and labels it, instead of ranking it like any other. Such notes are demoted, not removed (they can still fall below the top results when many current notes match), and links to them are labelled too. With the reranker on, a replaced note sorts below the current notes the reranker ranked; without it, its score is multiplied by 0.3, so it ranks lower but can still beat a weak current match.
- Memory search no longer rates a keyword-only match as "high" confidence just because it was re-ranked. Only a note found by both the keyword search and the meaning search counts as confirmed.
## Main’s connections

- Doctor now tells you when Main started with only Talos tools and could not load your Claude connectors or the servers you added.
## Text size in Appearance

- Use the arrow keys to choose a text size in Settings → Appearance.
- A text size or light/dark choice made in one browser tab now applies in your other open tabs too; before, the other tab showed the new choice as selected but kept drawing at the old size (#933).
## Pasting an image with a caption

- Paste an image and its caption together, and both appear in your message.
## Creating a thread with Enter

- Pressing Enter again while a new thread is saving creates it only once, with the first name you entered. At 40 threads, the form keeps the limit message and leaves your draft open.
## Spend meter, invites and the schedule form

- The company spend meter now finds `claude` in the installer's own folder (`~/.local/bin`) as Main does, so it is no longer silently off when the bridge has a bare PATH. When no `claude` is found, the bridge log says so once (#1472).
- Invites now tell you when the server needs an update. If the server turns away your computer’s key, Talos explains who can help.
- On a phone, pressing Save on the schedule form with a missing field now scrolls to the first field that needs fixing and puts the cursor there, and a Once date you have not picked looks empty instead of showing a grey date (#1752).
## Card notifications

- In browsers that show notification buttons, choose Approve to review the card or Reply to open its conversation.
## Scheduled jobs

- If you clear the time and press Save, the form now asks you to enter a time.
## Starting a plan

- The approval card explains that Claude gets its previous access back when the plan starts. Each plan needs its own approval.
## Mac app settings

- If a setting in desktop.json is mistyped, the bridge skips it and keeps using the other settings. Run `talos-app doctor` to see which setting to fix.

## The Mac app says version 0.1.18

- This release is 0.1.18. Read aloud no longer goes quiet between pieces: it makes the next pieces ahead and waits to start until playback cannot run dry, and pieces held back after a later one fails still play. Everything in 0.1.17 is here too.

## The Mac app says version 0.1.17

- This release is 0.1.17. The Mac app's background helper comes back by itself after a stray stop signal, and tests can no longer touch the live helper. Agents and threads no longer go quiet when a session's title shows in its input box, and a new install never touches your Downloads folder after the app is moved. The first chat starts without a replay wait, the bridge starts faster, iPhone setup works without copying a link, the welcome tab comes back until setup is started or skipped, a due schedule is retried after a failed first delivery, and a message sent while a file uploads stays unanswered until it is. The mascot's head follows the cursor on the Mac and the web (never on phones), with the Christmas looks.

## First chat with a new relay

- The bridge delivers the first chat message sooner when the relay has no history.

## iPhone setup without a link

- On an iPhone that opened setup from the sign-in screen, with no setup link yet, the Home Screen card no longer asks you to tap a Copy button that isn't there. It says to start pairing on your computer, copy the link it gives you, and tap Paste setup link.

## Mac agent comes back after it is stopped by mistake

- On a Mac, the background helper that runs Main now restarts after any stop you did not ask for, and the app starts it again within a minute if it finds it loaded but not running (and backs off to every 15 minutes if that keeps failing). A stopped Main stays stopped.
- If a restart does not actually start the helper, Talos now says so, in the message and in supervisor.log, instead of reporting success.
- An install or turn-off from another home no longer touches a helper that was loaded from a different LaunchAgents folder, so a test run cannot shut down the real one; your own install can still take it back.
- The restart check now says the Mac's background helper is down, not that the app is.

## Reload keeps a ready attachment

- A draft's ready attachment now comes back with its caption after a reload, instead of the caption returning alone.

## iPhone setup link

- On an iPhone, when the browser will not let Talos copy the setup link, the Home Screen card now says it could not copy and shows the link to press and hold and copy by hand.

## Pairing success screen

- Opening a second setup link while "This device is ready" is showing no longer sends the tab Home; the new link stays open.

## First-run Welcome

- Closing Welcome before pressing Start no longer loses first-run setup: opening Talos in a new tab brings Welcome back until you start or skip it.

## The Mac app says version 0.1.16

- This release is 0.1.16. It carries the first-run work: setup asks for the invite link up front, you can chat with Main on this Mac with no server, setup never writes inside the app itself and a start held by the app's safety check says so, and a helper process that keeps a pipe open no longer crashes the app. It also adds rebinding of keyboard shortcuts, hop-by-hop diagnosis of a first connection that fails, jumping to a conversation turn, and the reviewed fix batches since 0.1.15.
## First-run setup on the Mac app

- Setup no longer writes the `talos-app` command inside the Talos app itself, which broke the app's code signature and left Talos held on first start. The command goes to `~/.local/bin` instead, and an installer folder inside any `.app` is refused with a warning.
- A start held because the app's own safety check fails now says so right away: "Talos is held", why, and what to do (download it again for a broken signature, quit and reopen for an app replaced while open), instead of "taking too long". A leftover note from before the app reopened no longer counts.
- A message you send while a reply's files are still uploading is no longer marked answered by that reply.
- A message you send while a page is publishing or a card's files are uploading is no longer marked answered by that page or card, and every tool that posts must now say which waiting messages it answers.

## Schedule history and delivery

- A message you send while a file is still uploading is no longer marked answered by that file.

## Browser notifications

- If browser push cannot reconnect, Settings shows that notifications are unavailable and lets you retry.

## Account keyboard focus

- Sending a card leaves owner messages that arrive during delivery marked unanswered.

- File triggers detect same-size edits within one second and upgrade saved watches without replaying unchanged files.

- A session retry that finishes without a report leaves the previous attempt’s report attached to that attempt.

- Reusing a deleted schedule’s ID lets the new schedule claim its own first run.

- Prompt history shows and restores revisions saved in the same second.
## App scanning

- HTTP and SSE apps default to asking before display even when their tools need no direct session.

- App reapproval shows when a tool still needs a card, including in strict mode or when Claude Code and the server disagree. Control characters in app names and other scan text are displayed visibly.

- App approvals use the document matching the requested URI and refuse missing or ambiguous replies.

- Rescanning repairs damaged copies of approved HTML before saving the catalog and identifies the app if a repair fails.

- Checking approved apps returns an error when it cannot verify a server, a document, or its saved HTML. The check leaves the catalog and saved HTML alone.
## Thread reply banners

- Marking a thread unread updates its badge without announcing a reply already on the device.
- A burst of replies announces the newest reply eligible for a banner.

## Windows folder sharing

- Sharing a folder that already has a separate mount creates a share Talos can list and remove.
- Long folder names such as “Forecast~2026 final reports” can be shared.

## Markdown attachments

- Windows line endings work in a Markdown attachment’s Contents list. Source keeps the original text.
## Account, onboarding, threads and files

- Account reloads the device list when the browser comes back online and offers Retry if the relay is still unavailable.
- Long folder names wrap beside the Automatic status on the Welcome screen.
- Finishing a thread creation after Cancel keeps a newly opened form and its draft in place.
- In Thread files, Right Arrow opens an unvisited folder under a filter and can retry a failed folder listing.
- The Thread files filter finds accented names typed with either Unicode spelling.
## Thread notifications

- Long Markdown tables can now appear in turn notifications without splitting a character at the preview limit.

- A completed turn keeps its notification when the bridge temporarily cannot queue it.

- When overlapping replies both fail to send, the turn ends without a notification for either reply.
## Conversations, quiet hours and Windows shares

- Adding a Windows share after an fstab comment that ends without a newline now keeps the share available after restart.
- Leaving an empty quiet-hours time restores the saved value.
- Windows folder shares keep a final apostrophe in the folder name, including after a restart.
- Changing quiet hours back while a save is pending keeps the last time you chose.
- Switching threads dismisses the previous thread’s New conversation confirmation.
## Search and files

- Search snippets keep emoji whole at either edge of a result.
- Search restores older messages and attachment text after a restart recreates a lost search table.
- Image previews keep the file extension when a long name is shortened.
- Sent Files matches Greek sigma in either lowercase form when filtering by name.
- Uploading a long filename twice saves both copies, including names with multibyte characters.
## Thread files, images and search

- You can retry a folder image while your Mac is retrieving it or after retrieval fails.

- Folder uploads identify empty files and continue with the other files you chose.

- Back closes a full-screen image and returns you to its message.

- When another tab creates a thread first, your draft stays open so you can retry.

- Thread search can show more matches. If loading a page fails, earlier matches stay visible while you retry.
## First-time setup

- Talos asks for your invite before starting on a new Mac. Opening the link in a browser or on a phone shows how to use it on your Mac.
## Mac chat

- With no server configured, Show Talos opens a chat with Main on this Mac. If local chat is unavailable, the window offers Start Talos and opens Settings to join a server. Adding a server switches the window to it.

## The Mac app says version 0.1.15

- This release is 0.1.15, cut first as a release candidate kept off the update feed for the onboarding dress rehearsal. It carries the onboarding fixes: a new install with no server starts Main on a local-only bridge and makes its own config.json, a Claude that was never signed in reads as "not signed in", a start that fails on the SDK says why within seconds instead of after two minutes, and Linux installs with no server still put talos-app on the PATH.

## Jira assignments at creation

- When a newly created issue is assigned to you, Talos reports the assignment even if the same poll also finds a comment or status change.

## Linear assignment notifications

- Turning off “Issues assigned to you” now filters out updates to your Linear issues.

## Stripe payment amounts

- Stripe now displays 1,500 XOF as 1500 XOF and uses whole units for all of Stripe’s zero-decimal charge currencies.
## Secret storage

- Concurrent first starts can both open a working Linux keyring.

- A first start refuses to save secrets when it cannot remember which store to reopen.

- Reading a saved secret reports an error when its folder is inaccessible.
## Local voice on the Mac

- If Remove fails, Settings explains that you can try again.
- You can browse folders while a voice sample is being made.
- Install repairs missing model files after a restart.
- Download progress stays within the current step when the server omits the file size.
## Calendar cancellations

- Removing a calendar event before it starts now sends a cancellation even during its start minute.

## Calendar invitation tracking

- An invitation that briefly falls outside the 80-event scan returns without a duplicate notification.

## Gmail label forwarding

- Installing the Gmail script keeps previously labelled mail silent even when the scanned conversations contain more than 400 messages.
## RSS polling

- Posts with long identifiers that differ only at the end now arrive separately.
- Removing a post from a long feed no longer sends an older post to the inbox.
- Replacing a feed URL starts watching for new posts without importing its archive.
## Morning summaries and iPhone push status

- Muting a thread overnight also removes its waiting cards from the morning notification.
- After an iPhone registers a replacement token, Settings keeps its latest push status when Apple rejects the old token.
- When two message pushes start in the same millisecond, Settings shows the newer successful push even if Apple answers it first.
## Scheduled jobs

- If one scheduled job fails while being offered, other jobs due at the same time still get their turn.
- Each Run now request keeps its own offer, so a second tap leaves the first run available to start.
- Background jobs recover their saved results and notepad after a temporary write failure.
## Keyboard access to expanded pages

- Tab from Close to enter an expanded published page. After the page content, Tab reaches a second Close control.

## Using Escape in the Library

- Escape closes the page preview or clears the search text. Press Escape in an empty search field to close the Library.

## Entering a thread name

- Pressing Enter to accept an input-method candidate keeps the thread name open for editing.
## Thread context meter

- If the clock moves backward, the meter rechecks the worker’s reported window before using it.
- Restarting the bridge after a pane clear preserves the last reported window for the session shown in the thread.
## Usage limits and sign-in status

- Just after midnight, a usage-limit notice can still show a reset that passed shortly before midnight.
- The app keeps showing the sign-in banner while SDK Main is waiting for an account.
- The Windows tray shows when Main is waiting at a Claude usage limit.
- Usage-limit notices respect a reset time labeled UTC on computers in other time zones.
## Remove the disk-space estimate from the voice removal button

- The Remove button no longer promises to free the disk space required for installation.

## Discard pending samples when Voice Settings closes

- Leaving Voice Settings while the Mac prepares a sample discards the pending playback.

## Show the active read-aloud engine

- Voice Settings shows which engine reads replies aloud, including a configured voice command before a local download.

## Show voice sample errors in Settings

- Settings shows the Mac’s explanation when it cannot make or send a voice sample, even when the voice download is ready.
## Share exports and inbox reconciliation

- An unchanged inbox stays quiet even if it already held more than 300 shares at the first heartbeat.
- When more than 50 shares arrive between heartbeats, later polls pick up the remaining shares.
- If the shared inbox is temporarily unwritable, redelivery files the share without repeating its notification.
- If the export cannot save a recipe, Talos revokes its new share link.
- Each Shortcut export has its own filename, so exporting for another device preserves the first recipe.
## Search filters

- The Agent filter now shows only agent and system messages when searching cached history, just as it does when the bridge is connected.
- Has file now finds older messages that stored a file without an explicit attachment role.
## Conversation turns

- Jump to an earlier prompt from the marks beside a conversation. On a phone, tap Browse turns to pick a prompt by its text and final reply.
## Peer delivery and fleet status

- Finishing the last fleet job for a machine cancels its pending status request.
- Fleet status only announces a refresh when the machine has a job it can ask about and polling budget left.
- Waking after the 24-hour delivery window now ends a queued peer message before another send.
- If the old peer address refuses a queued message after a link changes, Talos tells you to resend it. The replacement link stays usable.
- Approving a held message for a new peer address starts a fresh 24-hour delivery window.
- A linked-agent inbox list that cannot be read for a moment no longer tells you the inbox was removed and then created again.
## Stopping and starting Main on the SDK

- A model change waits for Main’s foreground turn to finish when a background task acknowledges completion.
- Main ignores a cut-turn marker dated too far in the future after a clock change.
- Stop interrupts Main while the SDK is loading a conversation.
- Starting Main delivers messages that arrived while it was stopped.

## The live bridge survives an extra Claude session, and comes back by itself

- With Main on the SDK, only the supervisor's own bridge goes live. A `claude` that Main's tools start in the agent folder used to load its own talos-app server, take the live bridge over and kill it on exit, leaving Talos deaf until a restart. That server now starts headless and logs why. The supervisor also relaunches its bridge if it dies, with one `main_bridge_restarted` audit line, waiting 1 s, 2 s, 4 s and so on up to 60 s between tries and stopping after 8 failures in a row.

## The mascot watches the pointer

- On the Mac and the web, when Talos is idle he turns toward the mouse pointer and turns back after three quiet seconds. Reduce Motion keeps him still. The mascot is not shown on the phone at all.
## Little Talos

- The web mascot lies down to sleep when the Mac is asleep and gets up again. From 1 to 26 December it wears a Santa hat and varies its idle poses. A seasonal look plays only where its art is shipped and never on a phone layout, and the Seasonal looks switch in Appearance appears only where a look can show.

## Add Nyx to agents

- Memory > Nyx can now add Nyx's search and open tools to Main or to a thread's own agent, one box each. Your computer signs in to Nyx once for all of them and hands each approved agent a short-lived key only when that agent asks, so turning a box off stops new keys at once and a running session loses Nyx within about 15 minutes. Each row says what the session really showed (on, waiting, or why it did not work); a thread that shares Main's session says it uses Main. It needs a Mac that lists the new feature, and a thread with no MCP list needs the extra lock on.

## Nyx in the public export and its own CI job

- The public export now includes Nyx, with the same privacy scan on its files. A change under Nyx alone runs one Nyx job (its own installs, typecheck and tests) and skips the Talos jobs, and Nyx's two lock files no longer force the full push gate.
## Nyx read-only connections

- Nyx's `/mcp` now accepts a read-only grant (`pages:read`) and shows it only the two read tools, so an approved agent can search and open pages without any write tool. A full `nyx` grant works as before.
- The Nyx job runs on the Node version Nyx needs (26.13 or newer, through fnm where it is installed) and says so plainly when that Node is missing, instead of failing the install on the runner's default Node.

## Search Nyx from Memory

- With a Nyx address saved, Memory can sign in to Nyx, search it and open pages, with each result marked Mine, your team's name or Company. Your computer keeps the sign-in and makes every call; what Nyx returns is shown and not stored. If Nyx is slow or the sign-in ended, Memory says so and the Open Nyx link stays.

## Nyx sign-in groundwork

- The relay can now pass a Nyx sign-in result back to your computer through one fixed return address, so Memory can later search Nyx without keeping a copy of what it finds. Nothing changes in the app yet.
## Agent requests to start Main

- The Bash guard refuses, best effort, a `supervise start` when the command wraps the start in a pseudo-terminal or clears `CLAUDECODE`. An agent can still request a start directly, with the supervisor checking the owner’s Stop.
## Reviewing iPhone card notifications

- With Show Previews set to Never or When Unlocked, open the card in Talos to read and approve it. Sealed card notifications can still offer Approve when Show Previews is Always.
## Home Screen notifications stay off

- Turning off Home Screen notifications now keeps them off even if Settings is still refreshing the subscription.
## Joining a server after a restart or address change

- A join can recover a lock left by a process whose number has since been reused. Rejoining after changing the relay address keeps the old key associated with its original server. If the saved key cannot be restored, clearing an unfinished change offers to join again.
## Memory search catches missed folder events

- Talos checks up to 2,000 folders for new notes between five-minute scans. It spaces out slow checks and pauses them when the memory browser is off.
## Quoted fields in inbound messages

- When Main or a thread reads waiting messages, quotes inside the text use JSON Unicode escapes so quoted fields stay visibly separate from the message’s verified kind and trust. Reading the JSON still recovers the original text.
## Thread folders and iPhone notifications

- Reopening a dedicated thread checks that its working folder still exists, including a folder it inherits from its parent. Main also checks whether a proposed working folder contains the agent folder.
- Turning on iPhone notifications clears the pending warning once the server confirms removal of the old grant or the phone stores a new grant. An older refresh can no longer bring that warning back.
## Composer

- Text typed while a draft is opening is saved even if you leave the thread before it finishes loading.
- Pressing Enter to confirm composed text in Safari leaves the highlighted slash command alone.
- Removing a failed upload while sending text keeps it removed if the send fails.
- Selecting another quote while sending a reply keeps the new quote for your next message.
- A refused send returns its words to the thread where you wrote them.
## Search

- After a successful attachment download retry, search picks up the recovered file’s text.

- Searching a file’s contents finds every message that attached it.

- File-name search results show the attachment whose name was highlighted.
## Worker usage recovers after clock skew

- When a worker’s usage file is dated ahead of the clock, the bridge picks up its reading once the clock catches up. If the clock moves back, the app hides the reading until its time is valid again.

## Usage warnings show the blocking window’s reset

- When several limits prevent a thread agent from starting, the app shows the last of their reset times. In trust mode, a warning alone does not delay that time. If a blocking limit has no reset time, the app leaves the time open.

## Idle reconnects preserve the age of usage readings

- When Main reconnects with the same idle usage figures, workers keep running if the previous reading has expired.
## Messages keep their order on reconnect

- A message sent while Talos reconnects now goes out after messages already waiting in the offline queue.
## Memory search

- Search reports a dirty index after a failed refresh until indexing succeeds.
- Edited notes stop matching removed words even when the search index is full.
- Changing the per-note size limit updates which text is searchable in existing notes.
- Notes with a blank title use their first heading in search results.
## iPhone notifications stay off after Turn off

- Turning off notifications while the iPhone app is refreshing its push token now keeps the phone unregistered at the relay.
## First connection

- Setup shows where the connection stopped, what to try, and buttons to retry or copy diagnostic facts. If your device cannot reach the server, the computer connection is marked unknown.

## install.sh no longer needs tmux

- A missing or old tmux is now a note in `./install.sh`, not a reason to stop. On the Mac app path, without tmux threads and the agent's screen are off; a Main on the CLI runtime runs in the app's own window and stops when the app quits, and a Main on the SDK keeps running. With Homebrew the note says `brew install tmux`; without it the installer prints the no-admin route and goes on. On a terminal install (`--no-app`) tmux is not needed; CLI Main, CLI threads and the agent's screen need it. `--no-tmux` still skips the check. The SDK Main never reaches first-start, the development-channels flag, launch approval or auto-confirm; those stay for a CLI Main.

## Keyboard shortcuts on this device

- Select a shortcut in Settings to record a replacement. Custom shortcuts appear in the command palette and Help. The row menu restores the default.

## Linux and WSL need no tmux when Main runs on the SDK

- `talos-app supervise` now starts on a Linux or WSL box with no usable tmux when Main's runtime is the SDK. It says once that CLI threads and the agent's screen are off until tmux is installed, and a thread that needs a pane fails with that reason. A CLI Main still refuses without tmux. The WSL restart no longer reads an SDK Main as already stopped just because it has no tmux session. With no tmux, an "open the terminal" request no longer moves Main or an SDK thread to the CLI. tmux is looked for only when the supervisor starts, so restart it after installing tmux.

## A new Linux or WSL install starts Main on the SDK

- On a new Linux or WSL install, `talos-app init` now writes `sdk_default: true` into the new `config.json`, so Main and threads start on the SDK. An install that already has a `config.json` or a `supervisor.json` is left as it is: it keeps its runtime, and a file with no key still starts on the CLI. Linux and WSL have no Settings switch for this yet; to go back to the CLI, remove `sdk_default` from `config.json` (Main and threads) or set `"main": {"runtime": "cli"}` in `supervisor.json` (Main only), then restart Talos.

## The Mac app says version 0.1.14

- This release is 0.1.14, so a Mac on 0.1.13 sees it as newer and updates. It carries the fixes from moving the owner's Main onto the SDK: the Mac's background helper no longer runs or writes the pane threads, Main's start waits up to 15 minutes for a long conversation, Main's new session id reaches the app, a thread that failed to start for a missing kit retries by itself, and install and update set up the sealed kit.

## Main's new session id reaches the Mac app (bridge half)

- On the Mac app's own home, when Main's SDK path gets a new session id or marks a conversation seen, the supervisor now leaves `desktop-session-handoff.json` in the Talos home for the app to adopt, besides writing `supervisor.json`. The app's side is still to build; until then nothing reads the file. See `docs/desktop-settings-handoff.md`.
## A thread that could not start tries again

- A thread that couldn't start tries again by itself when the cause can clear on its own, such as a missing kit, a launch that failed or a session that did not come up. It waits 30 seconds, then 2 minutes, then 10 minutes, then 30 minutes between tries, and gives up after eight. A message, Stop or park ends the wait. A refusal by policy, a crash loop or the wrong account is never retried.
## The installer sets up the sealed kit for an agent that already exists

- `./install.sh` now makes sure the sealed kit release under `~/.local/share/talos/kit` exists and is active, also for an agent folder that was installed before or lost its `current` link. Without it, agent threads could not start. A kit already active is left alone, a `current` on another release (a rollback) is not moved, `--dry-run` writes nothing, and if the step fails the install says why and prints the command to retry.
## SDK session guards

- Shell commands run from the Talos home can use literal braces in JSON, jq filters and Git log formats.

- SDK sessions keep worker proofs and login data private and protect worker records from edits. Main and threads refuse to start when loaded settings could select a different billing provider or when Talos cannot check those settings.

## The Mac app says version 0.1.13

- This release is 0.1.13, so a Mac on 0.1.12 sees it as newer and updates.
## Quick checks per push, nightly lanes, a full run per release (off until two variables are set)

- CI can now run a quick check on each push (`CI_PUSH_MODE=quick`: typecheck, lint, the changed unit tests, the mod plugin's typecheck, the personal-data scan and the size budget, posted as `local-ci/quick`) and split the nightly into lanes on Titan and one Mac (`CI_NIGHTLY_LANES=on`). With both variables unset nothing changes. A red quick check marks main red; a passing one never moves `green`. A lane whose runner is offline is posted as "not tested", and the 07:00 check names it. A release needs a full run first: `gh workflow run ci-runner.yml -f ref=<sha> -f run_anyway=true`. See `docs/CI-MACHINES.md`, "Nightly lanes (2026-12-07)".
## The corepack-install tests set up corepack themselves on a runner without it

- `scripts/corepack-install-tests.sh` (`pnpm test:corepack-install`) now installs a pinned corepack into `~/.cache/talos-app/corepack-<version>` (or `TALOS_COREPACK_DIR`) when `corepack` is not on PATH, using the npm next to node, and reuses it next time. It is put on PATH for the test run only. A failed install is still a failure that says why. Macs with corepack are unchanged.

## Permission refusals and phone restarts

- When a risky edit is too large to show on a permission card, the refusal includes the instruction to make smaller edits.
- If the bridge is interrupted while sending a phone restart request to the Mac, a replay reports that Talos could not confirm delivery and leaves the original request alone.

## Keychain access-list tests are opt-in

- Tests that change a keychain access list or partition list now run only with `TALOS_KEYCHAIN_ACL_TESTS=1`, because one such change once left an unclearable password dialog on a Mac. `apps/desktop/scripts/keychain-acl-check.sh` (part of the guards) refuses a new one that lacks the opt-in.
## SDK thread Stop

- Stop waits for tracked background jobs to exit. If one is still present after the wait, the bridge retains its identity for the next cleanup attempt.

## Bridge connection

- The bridge can connect to the relay when its build version is longer than 40 characters.

## Phone control of Main

- With the supervised SDK bridge, a paired phone can stop Main and start it again on the same connection.
- An independently hosted bridge compares Start with a standing Stop using the request’s receipt time. After a restart, it tells the phone when it cannot confirm a pending request.
## Welcome

- Start opens setup when you return to the welcome screen in a new tab.
## SDK thread permissions

- Running SDK threads can show permission cards while their child process ID is recorded.

## One readiness screen on the phone, not two

- The phone's first-run card no longer has its own Claude, computer and folder rows: the welcome screen before setup shows them (with a working Start), so the card's copy and the health beat's `claude` facts that fed it are removed.
## Switching Main to the pane

- If SDK Main stops before acknowledging a message, the pane delivers it when you switch back.

## A thread that was mid-turn at a sign-in restarts afterwards

- After you sign in to Claude again, a thread that was in the middle of a turn is no longer left on the old login: it restarts once its turn ends, with no new message or card. If it stays busy for ten minutes it is left alone.
## SDK thread messages

- Pending messages recover when a turn fails or only a subagent responds. Stop cancels the steered turn and keeps later messages for delivery. Messages sent during compaction wait until it finishes.
## Relay webhooks

- Direct webhook deliveries and claims use the sender’s socket address for per-client limits.

## Reboot test

- The reboot check reports a final failure immediately. Its systemd unit preserves literal dollar signs in environment values and rejects multiline settings.

## Local relay

- Installation preserves the relay key file when it cannot read it.
- Local relay status and installation warn when the published relay is public through Funnel.
- Local relay installation refuses to publish on port 443 while Tailscale Funnel makes it public.
- A fresh Tailscale installation can publish its first local relay.
## SDK approvals and questions

- When a risky edit is too long for a permission card, the refusal includes the suggestion to split it into smaller edits.

- Behind the curtain keeps your place while earlier activity loads and lets you retry when activity is unavailable.

- Restarted sessions clear stale streaming text, and overlapping messages settle independently in the activity sheet.

- If a question card cannot be delivered, the SDK turn resumes and any choices already tapped show that delivery failed.

- Resume dialogs offer only the choices Claude Code accepts. Tapping a shortened label sends its full value.

- Permission cards check relative file paths in the session’s working directory and pass refusal details back to Claude Code.
## Usage totals

- SDK usage totals count each turn when its result arrives with an empty UUID.

## Session controls

- Stopping a dedicated SDK thread keeps Main’s missed-turn watch active.

## Fleet status

- Removing the fleet mark stops queued status reports. Expired reports no longer notify the owner.

## Linked agents

- When a peer revokes its inbox, queued messages stop after the first revocation notice.
## Starting SDK Main

- When Main refuses to start, its status and notice show the reason.

- After a supervisor restart, Main cleans up its previous session before starting and rechecks a busy channel every minute for half an hour.
## Main’s activity

- Behind the curtain opens at Main’s latest activity and follows new events while earlier history is available.

## SDK thread controls

- Resuming or restarting an SDK thread, including after sign-in, leaves it idle when no message is waiting.
- Stopping a thread while it waits for a session slot cancels that start. Its waiting message is kept for the next start.
## Thread folder trust

- Choosing a thread folder keeps the existing permissions on your Claude Code config file, even with a restrictive umask.
## Bridge runtime

- The bridge recognizes Bun installed through npm as `bun.exe` and protects its executable when the extra lock is on.
## First device setup

- The first paired device shows Claude’s sign-in, subscription and version readiness before you start setup. The welcome screen also shows how to pair a phone and which folder Talos uses.
## Main supervisor

- Settings → Agent offers Stop Main and Start Main when the bridge runs independently of Main and the TypeScript supervisor is online. A standard MCP install keeps those controls hidden because stopping Main disconnects its bridge. No shipped install runs the bridge that way yet, so for now the controls are hidden everywhere. Main stays stopped across reboots until you start it again.
## Switching thread runtimes

- Threads that use the SDK by default appear in Behind the curtain and Remote Terminal, including while parked.
- Stop, Compact, and slash commands follow the session that answers a sub-thread.
- Switching a pane to the SDK resumes its current conversation, including after `/clear` or `/resume`.
- Messages stay with their thread during a runtime switch. Main also keeps queued messages if a switch interrupts delivery to its terminal.
## Main runtime

- A supervisor with a separate bridge folder now reads its SDK default from that folder’s config.json.

## Main SDK permissions

- Main honors the permission mode in its enabled Claude settings when no launch flag overrides it.
## Doctor

- `talos-app doctor` now checks Claude Code and your subscription sign-in, and reports Main’s runtime, the installed Claude Agent SDK version, and optional tmux availability.
## SDK Main

- The phone can stop Main’s current SDK turn or compact its conversation while idle.

- Main contributes its SDK plan readings and turn tokens to usage totals.

- Owner messages reach Main’s inbox during a running turn. Background tool output leaves an idle Main available.
## Main on the Mac

- A switch to the terminal waits while the supervisor is starting SDK Main.
- Signed-out SDK Main retries when a fresh sign-in token arrives.
- SDK threads in a separate fleet home use that home’s launch settings.

## SDK sessions

- After a bridge restart, messages reach their saved conversation while other sessions are still starting.
- Stopping an SDK thread finishes even if its query stops responding or the bridge shuts down during the stop.
- The hub checks which process opened each worker connection. Pane hooks started in a separate session can still ask for approval. SDK threads send approval requests through the supervisor.
- Main can still ask for approval when another worker’s registry entry is unreadable.
- Main and worker SDK permission requests on Mac require a readable settings record. Pane hooks can still ask when the Mac launcher omits that record.
- The hub reports the supervisor as unavailable when its worker registry is missing or unreadable.
- Main and dedicated SDK threads only open approval cards during a turn. Cards from a background turn close when it finishes.
- Main can recover unread messages after a bridge restart. Each read includes new arrivals even when a previous batch is awaiting acknowledgement.
- On Mac, SDK threads count active terminal sessions toward the dedicated session limit before starting.
- On Mac, an SDK thread refuses to start if the host seal breaks during launch.
- Signing in again from the Windows tray restarts a signed-out SDK Main with the new token.
- Main keeps the current turn running when the SDK repeats an earlier result.
- Main defers a model change while a turn started by the SDK is still running.
- A delayed Stop can distinguish two consecutive SDK turns even when both start in the same millisecond.
- Slash commands show the busy reply when a turn begins during command lookup.
- Declining another tool after an SDK thread reads a message no longer reports an inbox refusal.
- Parking a busy SDK thread now has a deadline. If the turn hangs, Talos withdraws its open requests and closes the session.
- SDK threads refuse busy Fresh requests, count restarts across runtimes, and wait for a busy turn before restarting.
- Switching a thread back to CLI preserves its conversation and waiting message across a supervisor restart.
- After a supervisor delay, SDK threads discard expired session controls and report the stale request.
- Main checks the age of a cut turn after a delayed automatic restart before sending a continuation.
- Restarting a thread clears a deferred Park that belonged to the previous SDK child.
- SDK threads name a model refusal when the SDK returns it in a completed result.
- If a saved SDK session fails to start during bridge recovery, its thread can still switch to the terminal.
- Stopping an SDK thread keeps later unread messages without replaying one already picked up by the stopped turn.

## Stopping an SDK turn

- Main now uses the same durable database writes as bridge history when recording that a stopped turn has already been reported.

- If Stop times out after the turn ends, the next turn can keep running.

## Install Claude from one action

- `talos-app claude install` installs Claude Code with the official installer and then checks it, as one action the Mac app, the Windows tray and the Linux setup can call; your agent may run it for you too. It does nothing when Claude is already installed and recent enough. The installer is fetched over HTTPS only (the installer itself checks the download against the release's checksum), one install runs at a time, and it stops after ten minutes. The installer's own output stays in a private log; the status says only what step it is on and, if it failed, why in a sentence. Your phone shows "Installing Claude on your computer…" in Settings -> Health while it runs, and the reason if it fails. `talos-app ready --json` carries the same status as `claude.install`.

## Plan label and plain refusals

- Settings -> Health shows which Claude plan Main runs on ("Claude Max Subscription", "Claude Pro Subscription"). Talos runs only on a Pro or Max subscription: when the computer's Claude uses an API key, another provider or endpoint, a free plan or an unknown login, Talos now says in one plain sentence why it won't start and what to do, in Main's notice, in the thread, and in `talos-app ready --json` (`account.problem`).

## Claude sign-in needs no terminal

- On the SDK runtime, whether Claude is signed in is read from the account check that sends no prompt, not from a terminal screen. A signed-out Claude brings one sign-in card to your phone, and the card clears once you are signed in.
- When your sign-in runs out in the middle of a turn, you read "Claude could not authenticate." once, however many threads were running, and a sign-in card follows (if none can, the line tells you to sign in on the computer). That report is never overruled by the account check: the sign-in ends when the login itself finishes well. Those threads restart after you sign in.

- If another session loses access just after you sign in, it tells you how to sign in again.
- After three unanswered sign-in cards, Talos waits for activity from you before offering another.
- If Claude rejects the pasted code with an HTTP 400 error, the card offers a retry even if another session updated the credentials.

## Check Claude Code before setup

- Run `talos-app ready --json` to see the installed Claude Code version, sign-in state and plan, Main runtime, and whether tmux is installed. It uses the installed Claude Code and sends no prompt.

## A stop an agent gives Main can be undone by an agent

- `talos-app supervise stop` run by an agent (inside Claude Code, or with a thread session's variables) now records that an agent stopped Main, and an agent's `supervise start` clears it. Any other stop (your terminal, ssh, a script) is your own Stop as before: an agent's start still refuses it, an agent's stop never turns it into one an agent can undo, and a stop file left from before this change counts as yours.
## Choose how often Claude asks during setup

- Mac setup offers Auto, Ask me and Bypass all. Main and new SDK threads use the selected mode even when Claude’s user or project settings specify another default. The picker starts on Auto.
## Fleet jobs wait for the lead to connect

- A fleet lead that reconnects can pick up waiting jobs once. If a job stays unread for 30 minutes, the receiving bridge sends a BLOCK so the sending machine can close it. Jobs claimed by older leads stay open for their answer. If a reconnected lead stops before answering a job it picked up, its bridge sends the other machine a BLOCK.

## SDK approvals and fleet task limits

- Fleet tasks carry the sending session’s observed permission mode, capped by local settings. A receiving lead declines a task when its mode is unknown or too wide.
- Running SDK threads can now show owner approval cards when their child process is recorded.
## SDK session cleanup

- Talos tells you when it cannot stop a background process from an ended session or confirm that it stopped.

## Dedicated SDK threads follow launch settings

- Moving a thread starts a fresh conversation in the new folder after its current turn. Changes to its model or MCP list resume the conversation with the updated settings.
- Resuming a dedicated thread after an interrupted request picks up at the last usable message.

## Searches respect the supervisor's protected files

- Sessions can still search checkout files for supervisor file names. The guard checks which folders the search can reach and refuses ambiguous paths, file output and external helpers for those searches. An explicit ripgrep preprocessor is blocked in every folder.

## An SDK thread's questions, resume prompt and MCP forms reach you as cards

- When an SDK thread's agent asks you a question, you get the same question card a pane thread gets (a button per choice and "Other" for your own words), and your answer goes back to the agent. A question nobody answers in ten minutes tells the agent so; nothing is answered for you.
- The "resume this old session?" prompt and an MCP server's consent form also come as cards. A form that needs typed values, a web step, or any other prompt kind is cancelled with a line in the log instead of being guessed.
- A stop, a finished turn or a cancelled request takes these cards down on every device, as it does for a tool request.

## A tool request on an SDK thread reaches you as a card

- When an SDK thread's session needs your say before it runs a tool, you now get the same permission card a pane thread gets: Allow, Deny, and "for this session" where the request offers a plain rule. The card says in words what "for this session" would change, with a caution for shell rules, protected folders and mode changes. Nothing runs without your tap; a stop, a finished turn or a cancelled request takes the card down on every device.
- The step shows in "Behind the curtain" as waiting, then as your answer.
- A request Claude Code marks as one to look at closely gets a note saying so, shows Deny first, is not approved from a notification, and is never offered "for this session".
- If you tap Allow after the request was already withdrawn, the card says it is no longer waiting instead of reading as sent.

## A Linux or WSL machine can be tested through a restart, and Windows holds its distro up

- A supervisor that finds Main already running now reads its screen before it shows green: Main sitting at Claude Code's sign-in screen reads as signing in, never running, and an adopted Main's screens are only read, never answered.
- Parking a thread session now keeps the conversation its pane runs at that moment, so the next start resumes it even after an owner's /clear or /resume in the pane.
- New `talos-app reboot-test before|after|unit`: arms a restart check, then after the restart checks lingering, the supervisor, the local relay, that Main is up and not at a sign-in screen, and that a TASK sent during the restart was answered, and writes a JSON report. It never restarts the machine.
- New `apps\windows\keepalive-task.ps1` keeps a WSL distro you set up yourself running from logon on, and `talos-app doctor` has a `WSL keep-alive` row that warns when nothing on Windows holds the distro.

## A Linux or WSL machine can run its own relay, published over Tailscale

- New `talos-app relay-local install` runs the relay as a systemd user service on this machine (loopback only) and publishes it to your own tailnet with `tailscale serve`, then prints the `https://<machine>.<tailnet>.ts.net` name for peer links. `unit` prints the service file, `status` shows the service, `/healthz` and whether it is published. It makes its keys once and never replaces them, and refuses in one plain sentence when Tailscale is stopped, signed out, has HTTPS certificates off, or will not let this user change its settings.
## "Behind the curtain" shows what an SDK thread's session did, live

- A thread that runs on the SDK has a new "Behind the curtain" sheet: its thread menu on a computer, the "Your agent" drawer on a phone. It lists the session's steps oldest first (your messages, the agent's messages, each tool it used with whether you allowed it, the result, errors, interrupted messages) and opens at the newest.
- Scroll up, or tap "Load earlier", for older steps. While the sheet is open, new steps and the text the agent is still writing appear on their own every couple of seconds; it stops asking when you close the sheet or leave the tab.
- It needs both your computer and the Talos relay to run this version; if either is older, the entry does not show.
## Resumed SDK threads wait for their tools

- When a thread resumes, Claude waits for its MCP servers before sending the first request unless you explicitly enabled nonblocking connections.
## Fleet status polling

- The eight daily status requests per machine are shared across successive jobs, even when none stays open between them.

## SDK thread recovery

- Switching from CLI to SDK preserves the conversation if the session registry temporarily cannot be written.
- A repeated SDK result leaves the next turn running and reports its predecessor’s usage only once.
- A delayed SDK launch respects runtime changes and bridge shutdown while it waits for a slot.
- Restarting the bridge during crash backoff preserves the one-retry limit for an interrupted turn.
- A malformed SDK initialization message leaves the saved conversation ID intact.
- An invalid stream item no longer interrupts the current turn.

- A message waiting for a session slot survives a bridge restart.
## The Mac app's own switches can be changed from the phone and by the agent

- The phone, and the agent when you ask, can now set the Mac app's "new threads use the SDK runtime", "update by itself", "unstick Main" and "keep the Mac awake on power" switches. The Mac app applies the change to its own settings file. On a computer without the Mac app, the change is refused with a plain sentence.
## Main’s SDK trace and terminal on Linux

Open **Behind the curtain** in the default thread’s Overview to read Main’s trace. Opening Main’s terminal waits for the current turn, then opens the same conversation in a pane. Closing the last view returns Main to the SDK when the pane is idle. A narrower live permission mode stays with the conversation across restarts and terminal switches, even if Main stops before confirming the change. Main tells the owner when that happens. When a restart restores a stricter configured mode, Main tells the owner. Main reports a stalled stream or failed turn, applies permission changes to the live session, and picks up a changed model after the turn ends.

## Choose the default runtime for thread sessions

- Set `sdk_default` at the computer to move dedicated threads to the SDK after their current turn. Turning it off returns them to the CLI with the same conversation. A thread’s own runtime takes precedence, and fleet leads keep using the CLI by default.
## Main can use the Claude Agent SDK on Linux

Set `main.runtime` in `supervisor.json` to `sdk` to use the SDK, or `cli` for the terminal. Main waits for an idle session before switching and keeps the same conversation.
## Main comes back after the app is re-signed by the same developer

- When the Mac app is signed by a new certificate of the same developer team (for example Apple Development to Developer ID), the confirmed launch now carries over: the app makes a new key in the login keychain, re-seals the unchanged launch, and Main restarts without a confirm at the Mac. It needs the earlier key's item to carry the team's mark, the launch to be exactly the confirmed one, and it writes `signer_reseal` to the audit log.
- Before, the restart check said only "unknown". Now a launch that cannot be carried over says `signing_changed`: confirm it once at the Mac.
- Known limit: a program already running as you can make the app re-seal a launch of its choosing once after a re-sign. Such a program can already start its own agent with any flags, so this adds little.

## A checks-only run with a useless base writes no READY stamp

- `scripts/gate.sh --checks-only --base <ref>` now writes the READY stamp only when the base is a commit strictly behind HEAD. With `--base HEAD`, the same commit by sha, or a commit on another branch, the checks still run but no stamp is made, and one line says why. The default base and `--base origin/main` stamp as before.

## Small fixes to the fleet fence and the push checks

- A fleet home spelled in another letter case than the live Talos home (for example `~/.config/TALOS/app/fleet-x`) is now refused on a Mac or Windows, where the folder is the same one. Linux stays case-sensitive.
- The push hook no longer refuses a stamp sent after its branch just because a `pushInsteadOf` rewrite spells the push address differently; a rewrite to another repository is still refused.
- The land-broker notes now say the checks-only stamp is honor-system, what `--base HEAD` does to it, and the current rules for who may push a stamp and which gate version it must carry.
## Decided cards stay in order when older messages load

- The thread uses the decision time for a card whether its history came from the relay or the agent's computer. Pending cards keep their place for the Needs You shortcut.

## A thread can set up the fleet

- A thread's own session (a lead or a worker) can now run `talos-app relay-local`, `reboot-test`, `peer` and `relay` with any subcommand, and `supervise unit` and `supervise status`, against a dedicated fleet home: `TALOS_APP_HOME` set to a folder named `fleet-...` that is not the live Talos home or a link to it. Against the live home they stay refused, so a thread cannot stop or replace your live relay. Before, `relay-local install` from a thread was always refused with "Ask the owner". "Lock Talos settings" and the terminal-only words (`relay connect`) still apply, and a thread still cannot run the supervisor or the owner's Stop and Start.
## The Mac app says version 0.1.12

- This release is 0.1.12, so a Mac on 0.1.11 sees it as newer and updates.
## A setup check for each build machine

- `bash scripts/check-fleet-setup.sh` checks a build machine's Claude setup (no banned model name in the instruction and settings files, the builder and reviewer agents present and on the right models) and prints its context cap; its output goes into the machine's status file.
## Downloading a text file keeps its own extension

- A text attachment such as `run.log`, `main.ts` or `data.yaml` now downloads and shares under its own name instead of being renamed to `.txt`. Only a list of harmless text extensions is kept; a text file named `.html`, `.svg`, `.js` or `.sh` still gets `.txt`, so it cannot open or run by a double-click.
## The extra lock on protected files moved to Settings > Account

- The experimental "Extra lock on protected files" switch is now in Settings > Account, next to Trust mode and "Lock Talos settings", instead of under Developer. It works the same: off by default, with the same list of what it does not stop.

## The sidebar's bottom group folds into the Settings row

- On a tablet or computer, Inbox, Schedules, Nyx, Thread files, Terminal, Report a bug and Settings are now one menu that opens above the Settings row when you hover it, tab to it, or tap it (on a touch screen the first tap opens the menu instead of going to Settings). Settings is the last item in the menu. Escape, moving the pointer away, or picking an item closes it. The Settings row is lit while you are on any screen the menu leads to.
- The thread list now has the whole height of the sidebar. Before, the bottom group was a tall box, so the list was shorter (it still scrolled).
- Schedules has a new hourglass icon on the same tile as the others, in the sidebar menu and on the phone's bottom bar and left menu.
- When Inbox has unread replies or Schedules needs a look, a dot shows on the Settings row, named for screen readers ("Inbox needs you").
- The phone keeps its bottom bar and left menu; only the Schedules icon changed there.
## A call or Siri during playback no longer files a problem report

- An audio interruption (a phone call, Siri, an alarm) is now one console line; a Problem is filed only if the interruption has not ended after ten minutes, and not at all when it ends (resumed or not) or the owner plays, pauses or stops it first.

## Each thread has an Overview page, and its settings moved there

- The "..." menu, a thread's row and the manage list now open the thread's own page (header with icon, name and one summary line, then Overview, Instructions, Tools, Schedules, Memory, Activity and Settings tabs) instead of a settings sheet. Overview shows what the thread is doing (its waiting cards, with their buttons), recent activity, its context use, session cost and last scheduled run, and the next scheduled job. New thread is still a sheet.
## An agent folder from an older Talos is repaired, not left half set up

- On a folder from an old Agent Kit, the installer used to print "Plan only" and exit 0, so the Mac app took it for done while no Talos server was in `.mcp.json` and the agent never started. It now exits 10 with one plain line ("needs your OK"), and `--apply --yes` does the repair itself, with or without a terminal.
- New `talos-app repair-agent-folder <dir> [--json] [--yes]`: points the Talos server in `.mcp.json` and `start-talos.sh` at this install, clears leftover process files of programs that are gone, adds missing kit hooks, and then checks that the server really launches. It keeps a copy of every file it changes, removes only hooks Talos itself wrote that can no longer run (and lists the others without touching them), never writes through a link into the Talos home or the Claude config folder, and a second run changes nothing.
- `talos-app start` (and `start-talos.sh`) now refuse while the Talos Mac app is running the agent in that folder, because a second start stopped the app's agent. They go on when the app is not running, and `--even-with-app` (or `TALOS_EVEN_WITH_APP=1`) starts anyway.
- `talos-app doctor` names that command when the agent folder has no Talos server.
## Join a server with the invite link someone sent you

- On the Mac, a beta tester can now paste the invite link the server's owner sent and the Mac connects itself to that server: no Terminal, and the owner redeploys nothing. In first setup it is a third choice next to the phone choices ("Join a server", with "Paste the invite link someone sent you."), and in Mac settings, Advanced, it is a "Join a server..." button under the Talos server address.
- The screen takes the link as it arrives from Notes or Messages (with or without `https://`, in smart quotes, with a full stop after it), or a server address and a code separated by a space, and asks "Join <server>?" before it does anything. A refusal shows the server's own plain sentence and Try again; a slow or garbled answer shows one plain sentence and Copy details, which never holds the invite code. If this Mac already works with another server, it asks before switching, and "Go back to <server>" (after a yes) returns while the earlier server is still kept.
- The invite code is taken out of everything the app shows, copies or writes to its log.
## Text files in a reply open in the chat like Markdown files do

- A .txt, .log, .csv, .json, .yaml, .toml, .sh, .py, .ts, .js, .swift, .diff or .eml attachment (or any text file) now shows as a card with its first 200 lines, Copy all, Download and Expand for the whole file; a .csv shows as a small table. The text is never run as markup.

## A page the agent publishes looks like an HTML file it sends, and its links open outside it

- A published page in the chat now shows the page inline, with Open in new tab, Download and Expand, the same card an HTML file in a reply already had. The old Open button is gone.
- A link inside either kind of page, including one a page opens with a script, now opens in a new tab (or your browser, in the Mac app) when you click it, instead of trying to load inside the frame.
- A page's new-tab link is its own page that frames it, and Download saves the current version as a .html file.

## The CI Mac's image job starts the Docker VM it actually uses

- The image job started colima's default profile, while the CI Mac's docker context points at the `talos-ci` profile, so Docker stayed down and the job failed with "docker is not running". It now starts the profile named by the docker context, and a cancelled run stops that same profile.
## Agents building Talos get a security check as they write code

- Rules for the official security-guidance plugin, which each builder machine turns on at user scope (with its reviews on Sonnet): it points things out and blocks nothing. The project's own settings stay plugin-free, since a thread folder's settings may not bring plugins or their hooks.
- Two project rules: a real `/Users/<name>` home path in code, and approval code, which is reminded that an approval binds exactly what was shown and that a digest is checked by recomputing it.

## On the Mac, a thread in its own folder is told where its state file is, and a lead keeps its state in BOARD.md

- A thread session on the Mac that works outside the agent folder is now given the full path of the state file Talos made for it, not a path that means nothing from its folder. A lead (a thread whose folder `lead init` made) cannot edit files in the agent folder, so it now uses the BOARD.md in its own folder as its state: its instructions name it, it is put back in front of the lead after a restart or compaction, and no state file is made for it. Threads in the agent folder see no change.
- Whether a thread is a lead, and where its BOARD.md is, is now decided in one place for the instructions, the state file, the hook and the rules. A marker in a folder that is the agent folder or inside it (spelled through a link, a `..` or another letter case) makes no lead: that thread keeps its state file, and no BOARD.md is ever named inside the agent folder. The app also refuses to start a thread whose hook names a different BOARD.md than the one it found in the thread's folder.

## A lead on a Talos distro starts and keeps its BOARD.md as its state

- On a Talos distro, a lead's session now starts with its BOARD.md put back in front of it after a restart or compaction, the same as a lead on other machines. Before, a lead there would have been refused at start once both changes were in. Its permissions are not widened.
## The reviewer eval can compare the full checklist with the selected rows

- `reviewer-eval.ts run --select` swaps the prompt's checklist for the rows the reliability selector picks for each past change, and both ways now carry the same pinned failure classes, so the two runs differ only in the checklist. The run summary adds turns and cost per case and the four held-out cases apart, and a case that could not be reviewed (a staging error, a timeout, a max-turns exit, an unreadable answer) is shown as incomplete instead of counting as a miss. A comparison of two runs now counts only the cases complete in both, lists the rest apart, shows spend (with unknown spend named), and warns when the two runs were built from another HEAD or other standards. No paid run is started by this change.

## The reliability selector prints the checks a change needs

- `node scripts/reliability-select.ts <base> <head>` (or a patch on stdin) lists which rows of docs/RELIABILITY.md apply to a change, each once, with the rule of each matching class. It reads the added and removed lines only, counts both names of a rename, and tells a clean "no rows matched" (exit 0) from a bad catalog or a failed diff (nonzero). Input that is not a diff, or empty input without `--allow-empty`, is an error too. Nothing runs it automatically yet.

## A reliability checklist for reviews

- Added docs/RELIABILITY.md: a table of 42 checks that past reviews kept finding, each tied to a failure class, a trigger that can be read off a diff, and the incident behind it. Approval, card, authentication, enrollment, signing, key and permission paths always select the Wrong identity and Trust rows. Nothing reads it yet; the selector comes next.

## Plain Search and New thread icons, bigger sidebar icons, and the Talos mascot back

- Search and New thread in the sidebar and the phone menu are now a plain magnifying glass and a plain plus on the same tile.
- Needs you and the icons at the bottom of the sidebar (Nyx, Thread files, Terminal, Browser, Report a bug, Settings) are
  about 15% bigger.
- The Talos mark at the top of the sidebar is the animated mascot again, at rest too.
## The Mac menu's Needs you count is threads, not cards

- A thread with two cards waiting used to count twice in the companion's Needs you number, so with twelve such threads the menu said "+16 more" when four were left. It now counts each thread once, and a thread with a card that is also flagged counts once.

## A reply after reloading Talos on the Mac is no longer hidden

- After you reload the Talos page on the Mac (Command-R), the first reply in another thread now shows as before. The page used to number it from 1 again, so the Mac dropped it as already shown while the page held its own notice back. If the browser cannot keep that number, the page shows its own notice.

## A repainting status line no longer keeps an idle thread open

- On Linux, a thread session that was idle but whose status line redrew every second counted as busy for ever and was never closed for being idle. Output that only redraws the footer no longer counts, so the idle thread now parks on time; a running turn still counts as busy.

## A thread with an unsent draft is no longer closed for being idle

- On Linux, a thread session with text you had typed but not sent is no longer parked when it has been idle past its limit; the session stays open until the draft is sent or cleared.

## Thread sessions on a Talos distro get their live state back after a restart or a compaction

- A thread session on a Talos distro already had its state file made; now its state is put back in front of it at every start and compaction, from the kit release root installed, as on other machines. Its permissions are not widened: it gets no new allow rule, and any other hook is still refused.
## A lead keeps its state in BOARD.md, which it can edit

- A lead's privacy fence stops it from editing files in the agent folder, which is where a thread's live state file is kept, so a lead could never keep that file current. A lead now uses the BOARD.md in its own folder as its state: its instructions name it, it is put back in front of the lead after a restart or compaction, and no state file is made for it. The fence is unchanged.
## A thread working in its own folder is told where its state file really is

- A thread session that works outside the agent folder was told to keep `threads/<id>.state.md` current, a path that means nothing from its folder. It is now given the full path of the file Talos made for it. Threads in the agent folder see no change.
## A thread working outside the agent folder is shown its notes again after a compaction

- When a thread session works in a folder of its own and its conversation is compacted or cleared, the notes your agent already pointed at in that thread can now be pointed at again. Before, they stayed hidden for up to six hours.
## Finished cards show when you scroll back on a new device

- On a device that has not loaded a thread before, a card you or your agent already finished now shows in its place when you scroll back through the history, instead of being skipped.
## One refused notification tap gives one notice

- When your Mac refuses a tap on a notification and the connection drops before the relay hears it was received, you now get one "did not go through" notice and one alert for that tap, not one more each time the Mac reconnects.
## A reply typed in a notification stays in your history on a new device

- A reply you send from an iPhone notification now shows in the thread on a device that has not loaded it before, even while your Mac is off. Before, the new device left it out.
## A new device shows Seen on messages you sent from a short thread

- When a device opens a short thread it has not loaded before and the Mac answers the history request, your already-seen messages now show their Seen check mark instead of none.
## The unread badge no longer jumps after a reconnect

- A system notice that is not silent now counts as unread in the app the moment it arrives, as the relay already counted it, so the badge no longer changes by itself when the app reconnects.
## A reply with ten files and spoken audio is no longer refused

- When a reply already carries ten files and also has spoken audio, the audio now follows as its own message instead of making an eleventh attachment that got the whole reply refused. Sending more than ten files is still refused up front.
## Extra lock turns off path edit rules from Always allow

- While the extra lock is on, an Always allow rule for Edit, Write, MultiEdit or NotebookEdit that names a path is no longer given to a session (it would open that path to the sandbox), and Talos tells you once. Those sessions ask instead. With the lock off nothing changes.

## Extra lock tells you when your --settings turns it off for Main

- If Main's launch arguments include `--settings` while the extra lock is on, Main starts without the lock, and Talos now says so in the app (once per run) and what to remove, instead of only writing it to the log.

## Extra lock refuses loader variables that point where a session can write

- With the extra lock on, Talos refuses to start when your Claude settings `env` sets NODE_OPTIONS, PYTHONPATH, BASH_ENV or a similar variable to a relative path or a folder a session can write. An absolute path elsewhere is fine. Nothing changes with the lock off.

## Extra lock checks the checkout a .git file points at

- With the extra lock on, a folder whose `.git` file leads to another checkout is now checked against that checkout's settings too (a setting that opens the sandbox, or a hook). Nothing changes with the lock off.

## Driving mode Exit keeps trying to turn driving off, and tells you

- If Exit could not turn driving off while the phone is still connected (for example a server error), it now tries again 3 times, after about 5, 15 and 45 seconds, and stops as soon as one works. A notice says "Couldn't turn driving off on your Mac. Trying again.", then "Driving is still on at your Mac." with a Try again button when the tries run out.
## A pairing code can be shown on a card, once, and is kept nowhere

- A card from your agent that makes a one-time pairing code for another Talos (`peer link`, on its own on the card) now works when you
  approve it in the app: the code appears at once in a sheet with Copy and Dismiss, only on the device you tapped on. The card and the
  thread say only "Pairing code created". The code is not saved on the Mac, the relay or in the app, is left out of a bug report's
  picture, and is not read aloud by itself. With an older relay or app the card runs nothing and says the app or relay needs updating.
## Thread agents in their own folders write the shared notes without a card

- A thread agent working in a folder of its own can now edit the agent folder's wiki notes, learnings and daily logs without asking you each time. The state file, the dream-cycle output and personal notes still ask you first.
## Thread agents share the main agent's memory

- Every thread agent now uses the same Claude Code memory folder the main agent uses (its index and rules included), and is told where the agent folder is, to search it with its recall script, to change shared files only with Edit, and never to write the state file or personal notes. When the main agent has Claude Code's own memory off (the kit default), thread agents have it off too. They are also told to read the agent folder's CLAUDE.md and rules. If the folder cannot be found, the thread agent keeps Claude Code's own default and one line is logged.
## Listen in pieces no longer re-takes the audio route between pieces

- On the iPhone app, Listen on a long message now goes from one piece to the next without asking the phone for the audio route again or telling the lock screen it stopped, and fetches the next piece while one plays. This is the likely cause of the Resume taps between pieces; it is not yet confirmed on a phone.
## Every Settings section can be reached on a short phone

- On a short phone screen the list of Settings sections now scrolls, so Developer, About and Help are no longer cut off below the screen.

## A second tab follows a theme picked in the first

- When you pick a theme in one browser tab, other open tabs now repaint to it as well, instead of keeping the old colours while the picker shows the new one.

## Notifications say On only once the server has accepted them

- If the server refuses to register this device for notifications, Settings keeps showing Off with the Turn on button, next to the error, instead of reading On.

## Answer buttons stay under a spoken question

- When a question is also read aloud, its tap-to-answer buttons now stay until you answer; the spoken copy no longer hides them.
## Voice on this Mac (free, private)

- Settings, Voice has a new section: download a voice made on your Mac (Kokoro-82M, about 600 MB) with one button, pick one of six voices, play a sample, or remove it. No account or key needed; speech is made on the Mac, and the finished audio still travels to your phone through your server like any reply.
- Read aloud and driving mode never fail for lack of a voice on a Mac: with no voice command set, or when a voice fails or is slow, the built-in macOS voice reads instead. Your own voice command (for example an OpenAI one) is still used first unless you choose "This Mac only".
- Mac Settings, General has a "Voice on this Mac" row that opens the same pane.
## The jar comes alive when you step away (Amphora look)

- After three minutes with no key, mouse, touch or hand-scroll on Home or an open thread, the screen shrinks onto the gift panel of the jar. Two painted figures pass a cup, then the view pulls back for a slow turn of the whole jar. Any key, movement, click, touch or scroll of yours brings your screen back at once. A reply streaming in, the page scrolling by itself and reading do not count as you being there; a new message in the open thread, a new card, or a dialog opening bring the screen back too.
- In a thread, the first letter you type while the jar is up goes into the message box (once); shortcuts such as Cmd+K work as usual. A tap that only dismisses the jar is not passed on to whatever was under it.
- Replies that arrive while the jar covers a thread are not marked read until the thread is showing again.
- It never plays in the Plain look, with Reduce Motion on, or while the page is hidden. It aims for 24 frames a second and lowers the picture's detail if the device cannot keep up, and it draws no frames while it is only waiting. The art is a 149 KB download, fetched the first time the jar is about to play.

## Chronos restores the Mac scheduler after an interrupted update

- If the installer stalls or the update is interrupted, Chronos gives the installer time to reload the previous scheduler before stopping any remaining installer processes. The refresh then lifts its hold so scheduled jobs can start again.
## Repair notices, thread stop notices, and folder entry

- A missing scheduled job has to be absent from two separate scheduler reads before Talos treats its repair as finished.
- A reply ending with a code block no longer shows as a question.
- Enter can confirm an input-method choice in the folder field without saving the path.
## talos-app update works on the live Mac clone

- On the clone the Mac's bridge runs from (the one marked live), `talos-app update` fetches origin/main, moves the clone to its newest commit, moves the live marker with it and installs packages, instead of refusing or being undone by the guard. If a step fails it says which and what to run again; the code can be updated while packages are not, and it then tells you to run `talos-app update` again before starting Talos.
- A file of yours that git ignores and the new version also tracks is named and left alone. Two updates at once, a clone that moved while it ran and an unfinished checkout are refused.
## You are told when background runs pause, and when Main is signed out

- When scheduled background runs are paused after a job could not start, Talos posts one plain line to your own thread saying
  what is paused, since when and what to do. If that send fails (for example while Main restarts), it is tried again on later
  ticks until it goes out once, and never twice.
- A job that stalls because your Claude plan's usage limit was reached no longer pauses every background run. It rests until the
  window that was hit resets (never longer than 6 hours for the 5-hour window or 8 days for the weekly one; an hour when no reset
  time is known), you can still press Run now, and you are told in words that are true for that job: a job still inside its
  catch-up window runs again by itself, any other (including a one-time job) says it will not and that Run now is the way. With no
  sign of a limit, a stall pauses runs as before.
- The pause notice is sent once per pause, even when several jobs stall together or a Retry fails. If the notify command is not set
  or its settings cannot be read, that is logged as not told, not as sent.
- When Main sits at Claude's sign-in screen for a couple of minutes (also after the app was relaunched, or after you typed /login
  into a running Main), the Mac app sends one line to your phone, once per spell, saying what to do. A failed send is tried again.
  The spell ends only when Main is really signed in. Nothing is typed into the screen.
## A thread session's message waits for Main when Main is slow to answer

- When Main is away (a restart takes about 100 seconds), a message, file, page or voice reply from a thread session is held, in order, for up to 3 minutes and goes once Main answers, instead of failing with "Talos isn't running". The agent is told while it waits, and the result says how long the call waited.
- If Main does not answer in time, or nothing says it is on its way, the session says its main session isn't answering, not that Talos isn't running. After one wait that ran out, the next sends fail at once until Main answers again.
- A call that is cancelled or times out while waiting sends nothing.
## Scheduled jobs tell you about more misses

- A missed scheduled job on a thread whose session was parked for being idle is now reported. Only a session you stopped yourself, or a job you paused, keeps a miss quiet.
- A scheduled job that failed on a second try the same day is told as a failure, even when its first try of the day had finished fine.
- A background job whose thread is archived is paused even if the scheduler refuses the first time: it is tried again, and you are told of the failure once.
- A background job whose thread is archived is paused even if the scheduler refuses the first time: it is tried again after a growing wait (not at all when the refusal is final), and you are told of the failure once.
- When the app connection is down, a thread session's status update now says it was not sent, instead of reporting success.
## A thread's context meter shows its real window

- A thread with its own agent showed a 200k context window even when the session had 1M, so its meter read up to five times too
  full. It now shows the window Claude Code reports for that session; until the first report it shows the old estimate.
## Your own words are not lost

- A message you send from another device, with a shared page, a reply or memory notes attached, now shows all of it after the app catches up, the same as when it arrives live.
- "Send as a text file" keeps your words until the message is sent: a reload, removing the file or a failed send gives them back, once. A second long message becomes a second file (message-2.txt).
- The last thing you typed is saved when you reload or leave the page right after typing.
- A message holds at most 10 files. Picking, pasting or dropping more adds up to 10 and says how many were left out; Send says how many to remove if there are too many.
- A screenshot from the Mac app is not accepted when the thread already has 10 files.
- If your long message cannot be saved aside, it stays in the box and the app says "Couldn't save your message. Try again."
## Black-figure icons in the menu and for threads

- The menu and sidebar (Needs you, Search, New thread, Nyx, Thread files, Terminal, Report a bug, Settings) and the resting
  Talos mark now use black-figure icons.
- Settings > Appearance > Icon tiles switches them between Terracotta and Cream, on this device only.
- A thread can wear one of eighteen figures: pick it under Icon in the thread's settings. Threads without one look as before.
## Undo checks ignored files by content, not by modification time

- When a message is undone, Talos decides whether an ignored file (an env file, say) is still as it was by comparing its content with a keyed fingerprint taken when the message started, so a file rewritten within the same clock tick, or given its old time back, is no longer taken for unchanged.
- The fingerprint is not the content and not a plain hash: it needs a random key kept in a private file in the undo store, so a copy of the history database alone reveals nothing about an ignored file.
- A file too big to read (over 1 MiB, or past 32 MiB in all) is checked by its inode, size and change time instead, so a big cache or database no longer switches off deletion offers; a rewrite that puts the old modification time back is still seen.
- A point from an earlier version, or one whose key was lost or made again, is not guessed at: nothing is offered for deletion, and the card says Talos has no full record. A damaged key file is replaced and the log says so.
## After a long offline gap, your agent hears things in the order you did them

- When your Mac came back after a long time away, a card decision (such as Ask for changes) you made before later messages reached your agent after those messages. Messages next to each other are still gathered into one note, but never across a decision between them.

## A card tap your Mac refuses is no longer lost with the connection

- If your Mac refused a card tap (for example its clock was a few minutes off) and the connection dropped before it could say so, the card stayed pending on the Mac while the server said it was already decided, so you could not tap again. The Mac now holds the refusal until the server has it, and the card opens again in the app.

## A late voice message no longer hides a newer unanswered message

- If your agent's spoken follow-up finished after you had sent another message, that newer message was counted as answered, so a restart reported nothing about it. Only what the text reply answered is cleared now.
## The Browser panel's keys and clicks reach the page as you made them

- A key the page takes (Cmd+K, for one) no longer also runs Talos's own shortcut for it.
- Cmd-click and Shift-click in the page keep their modifier, so Cmd-click opens a link in a new tab, as in a browser. (Until your Mac and your relay have both updated, the page still sends a plain click.)
- Shift+Escape, a click outside the page, switching windows, closing the panel or leaving it no longer leaves a key (Shift, Cmd) held down in the agent's browser.
- A picture the app cannot draw no longer changes the address, the title or where your clicks land: they stay with the last picture you can see, and the app tries that picture again every second until it shows or a newer one replaces it. If your Mac sends several pictures in a row that cannot be shown at all, the view closes and says so, instead of freezing.
## The company spend limit shows beside your agent

- If your Claude seat is on a company Team or Enterprise plan (or your gateway reports a spend limit), the usage chip and the Session panel show it instead of the weekly figure: "$412 of $500 this month", or "Company limit: 41% used" when only a percent is known, and "over by $12" past the limit.
- The panel always says how old the figure is ("as of 3 min ago"); a figure is never invented, and a personal plan keeps the weekly ring.
- It is refreshed about every 30 minutes (a scroll-back or reconnect can refresh it sooner, never within 5 minutes), only while your phone can reach the Mac, and a month's figure is dropped when the next month starts. Only `TALOS_APP_NO_SPEND_METER=1` on the Mac turns it off.

## Notification settings no longer flicker or hide a failure

- After Turn off, a message-text revoke your server has not confirmed stays on the Notifications row until it succeeds.
- A slow status check can no longer overwrite what you just tapped (Turn on, Turn off, Show message text).
- If the phone cannot wipe its notification keys on sign-out or Turn off, that is logged and reported; sign-out is never held up.
- An answered startup card (trust, MCP, bypass, development channels) says "your agent is starting" only when you did not choose Exit or No; cards for a tool or question on a running session no longer say it.
## Sign-in and needs-you fixes

- A sign-in status check that times out or crashes is now "unknown" and no longer counts as signed out, and a login that died
  while the status is unknown is started again (up to three starts) instead of showing its dead link for 15 minutes.
- An Enter on a start-up question that timed out is reported as unconfirmed, no longer as pressed.
- Main's needs-you card and result use their own files, so a question from Main and one from a thread session no longer
  overwrite each other.
## Slash commands work from every screen

- Typing `/comp` in the message box now lists only the commands whose name holds it (`/compact`, `/autocompact`), best match first. Tab fills the highlighted one in; Enter runs it. The words in a command's description no longer match.
- Every built-in command runs from the web, your phone and the Mac, with no more "Run this at the Mac" or "Needs the Talos mod". When the Talos mod is not connected, or the command is one it does not run, the Mac types the command into your agent's session and posts what it printed as one line in the thread. A menu such as `/config` opens in the session's terminal, with a button to open it.
- A command waits for the session: if a turn is running, nothing is typed over it, and you are told to send it again when the turn ends. If the session is not running, you are told to start it first.
## Bring your Chrome logins into the browser panel

- Ask your agent to import your Chrome logins (it has a tool for this). A card in the thread lists your Chrome profiles; tap the one to copy from, or "Not now". Talos then signs the panel's browser in to the same sites, so you don't have to log in to each one again.
- macOS asks you once to let Talos read the "Chrome Safe Storage" key from your keychain. Press Allow.
- When it finishes, the card says how many logins were imported and how many were skipped, and why.
- Needs the Mac app on this version.

## The Mac app says version 0.1.11

- This release is 0.1.11. Every published release now gets its own number, so a Mac on an earlier 0.1.10 build sees it as
  newer and updates.
## The Browser panel feels like a browser

- Hovering works: menus and tooltips open as the mouse moves over the page.
- Every key reaches the page as a real key press, so Space scrolls, single-key shortcuts work and Escape goes to the page. Press Shift+Escape, or click outside the page, to leave it.
- A fast scroll no longer ends the view, two quick Backs go back twice, and a click after a tab switch no longer lands on the tab you left.
- The address bar opens `localhost` and `127.0.0.1` over http, and searches for text that is not an address.
- The panel waits for the connection before opening, and opens again by itself after a drop while it was still opening. It no longer says "needs an update" when your Mac gains the browser after the app connected.
- The browser's input is no longer held back by the app's general speed limit, and no longer written to the Mac's database one input at a time.

## A job you switch off stays quiet

- Switching a scheduled job off in Schedules now also stops the "was missed" notes for it, and the same goes for Pause all.
- A job whose thread's session is resting (parked for being idle, or by you) no longer posts "was missed" for a run it was
  never asked to do. After a crash or a restart, or when it was asked and never started the run, you still hear about it.
- `chronos list` on the Mac shows a switched-off job as `paused`, not `on`.

## Screenshot straight into a thread (Mac app)

- Press ⌃⌥⌘S in any app, drag over part of the screen, and the picture is waiting in your last thread's message box. Add a line and send it, or remove it: nothing is sent for you. Space picks a whole window; Esc cancels.
- The first time, macOS asks to let Talos record the screen. If macOS offers Quit & Reopen, say yes.
- Change the keys in Talos Settings → General → Screenshot.
- Needs the Mac app on this version.

## The Browser panel: watch your agent's browser, and use it yourself

- On a computer, open **Browser** beside a thread; on a phone, **Browser** is in the menu. You see the page your Mac's browser is showing, live, and can click, type, scroll, switch tabs and enter an address. Sign in to a site there and it stays signed in for you and your agent.
- Needs the new relay and Mac app. If the browser on your Mac cannot run, the panel says why.

## The Mac runs the browser for the panel

- The Mac now keeps one browser running (Chrome for Testing, out of sight) that the browser panel shows and drives, and that your agent can share, so a site you sign in to stays signed in.
- The agent's browser tools have to connect to this browser instead of starting their own on the same profile. Until they are set to, whichever starts first keeps the profile and the other cannot use it.

## The wire frames for a browser panel

- Talos now has the frames the app and the Mac use to show the agent's browser and take your clicks and keys.

## Approve any card straight from its iPhone notification

- Press Approve on a card's notification and it is approved: every kind and risk, high-risk and send cards included. The phone asks to be unlocked, and Talos stays closed.
- The notification shows the card's words, cut if they do not fit. Your tap approves the whole card.
- The first time, open Talos once so the phone can set up its key. Nothing expires; revoking the device turns it off. Message text must be on, and Talos opened within the last 30 days.
- Still answered in the app: menu cards, screen-access consent, a permission-mode change, cards that run Talos commands, an offer to send a turn again, a session error, a peer address, a Slack reply as the bot, a permission prompt with a repeated request id (it has no Allow anywhere), and a card with words the notification hides because they may be a link code.
- Needs the new relay, Mac app and iPhone app.
## An HTML report the agent sends now opens

- Some HTML files sent in a reply would not open (one that starts with a comment or its title, for example). They now show as a page card you can open. A report already sent opens too, while your Mac still has the file. Needs the relay on this version.
- The agent can publish a page straight from a file.
- In the Mac app, a published page's Open button now shows the page. Needs the Mac app on this version.

## An agent session can no longer write the log that says a thread's turn ended

- On Linux and WSL, Talos keeps a small log of when a thread's turn ends or its session exits, and uses it to tell you why an agent stopped. A session could add a made-up line to it, which could delay those notes and notifications. Sessions can now read that log but not change it. Talos also ignores a line numbered far ahead of the clock, and only opens a transcript named in the log when it is inside Claude Code's projects folder.
## A busy Mac no longer says it could not make a card it then made

- On a loaded Mac, a thread could be told Talos could not put a waiting prompt on a card, and the card then showed up a moment later. The Mac now says that only once it is not going to make a card for what is on the screen.
## Answer more of a Linux thread's prompts from your phone (Linux and WSL)

- When a thread session on Linux asks to use a tool, asks you a question or hits its usage limit, you now get a card instead of only a line telling you to attach to the computer. A tool request offers Allow once and Deny. A question offers its choices. A usage limit offers Stop and wait. Each tap presses one key, and only if the screen is still exactly the one the card showed.
- Still done at the computer: typing your own answer to a question, switching model at a usage limit, several questions at once, standing permissions, Main's prompts, and Windows. A screen Talos cannot read exactly keeps the old line.
## Two Mac installs can no longer run over each other

- If an earlier install had been stopped and left its lock behind, two installs or rollbacks started at the same moment could both clear it and both go ahead. Now only one does, and the other says another one is running. If a run is killed while clearing such a lock, the next run after 30 seconds tidies up and asks you to run it again.

## The Mac app's update log no longer garbles one reason for waiting

- When the Mac app could not read the process list for your thread agents, its log said "thread background workt could not be read". It now says "thread background work: the process list could not be read". The update waits the same way as before.
## Sign a thread in to Claude from your phone, on the Mac too

- When a thread's agent on your Mac is signed out of Claude, your phone now gets the sign-in card: the link, a box for the code and Send. It is the same card Linux and WSL already had, and the waiting session starts again once the code works. It needs the relay and the Mac app on this version.
- While your phone can take the code, this card replaces the "Open on the Mac" sign-in card, so you get one card, not two. Signing in at the Mac still works, and a login you start there takes over from the phone's.
- The sign-in Talos starts for your phone does not open a browser tab on the Mac.

## The Mac app keeps its reasons for waiting to update in one list

- No change you can see. Why an update waits or is put off, and the words the update window says for it, are now written in one place.

## A paired phone no longer opens on "Set up Talos on this device"

- Sometimes the app opened on the pairing screen although the phone was already paired, and closing and reopening it fixed it. The browser can answer "nothing" for a saved device key it could not read at that moment, and Talos took that to mean the phone had no key. Talos now reads it again, waits until the app is in front, and opens by itself. If the key still cannot be read, it says so, with Try again and Pair this device again. The pairing screen also leaves by itself once it sees the device is paired after all. A device that really has no key still shows the pairing screen.

## A remote shell that exits takes its background jobs with it

- Typing `exit` or pressing Ctrl+D in a shell opened from your phone left its background jobs (`nohup something &`) running on your Mac, past the shell's time limit. They are now ended with the shell, the same as when you close it

## The "gone quiet" notice speaks again after a thread's agent moves on

- Once Talos had said why a thread's agent stopped, it stayed silent about every message read before that, even if the agent recovered, worked on and went quiet without answering. It now stays silent only while the agent is still at that same stop. A stop line that could not be posted no longer counts, and a message you asked in another thread the agent serves gets its own notice.

## Sign a thread in to Claude from your phone (Linux and WSL)

- When a thread session needs a Claude sign-in, you now get a card, "Claude needs you to sign in on <thread>", with the sign-in link, a box for the code and Send. Send is signed like any card answer, the code goes only to Claude on your computer, and the waiting session starts again. A wrong code brings a new card with a new link.
- This works once the relay and the computer both run this version. Until then nothing changes: the thread line tells you to sign in on the computer. The Mac app keeps its own sign-in.
- If a card ends before your code went in, you get one replacement for the same link. A code that Claude never answers restarts the sign-in with a new link. Everything that is signed out by the time the code works is started again.
- With nobody around, Talos tries three sign-ins and then waits for a message from you, so cards do not repeat all night. The thread line mentions the card only once it has been sent, and no longer includes the sign-in link.
- With the OS sandbox on, a sandboxed command cannot read or change the sign-in files, with or without the guards.
- Only Claude Code's own sign-in pages can appear as a card's link. The guards keep agent sessions away from the sign-in files, and the relay removes your code from its stored copy of the tap once the computer has taken it.
## A menu Talos does not know can be answered from your phone
## A few known harmless menus can be answered from your phone
## Every numbered menu can be answered from your phone

- When your agent's screen stops on a numbered menu that no other card covers, you get a card with the menu's words and one button per choice, so it no longer waits at the Mac. Your tap presses that one number, and only after your Mac has read the same menu again. There is no Mac popup for it.
- Risky menus are marked with a warning saying why, one line for each reason: it gives the agent more access, can change what you spend, can delete or lose work, sends or publishes something, or changes your account or sign-in. Money is said first. A menu Talos does not know says "Talos doesn't know this menu. Read it before you pick." The warning comes from a list of Claude Code's menus and, for others, from the words on the screen, so read the menu itself too.
- Marked menus are answered in the app only, never from a notification's button. Only a menu listed as harmless, word for word, is an ordinary card.
- A few menus still wait at the Mac, because one number cannot safely answer them: one with a place to type, checkboxes or tabs, one with a line of explanation under a choice, one cut off or only partly drawn, and one with more than six choices. With Claude Code 2.1.332 that includes several of its own menus. The folder trust, server, sign-in, tool permission, question and usage-limit screens work as before.
- There is no card while you are typing in that session or when your Mac cannot tell whether you are, and none for the main session when it runs without tmux.
- It takes a newer Mac app and relay. With an older one you get the same line in the thread as before.

## Several questions from your agent are one card

- When your agent asks two to four questions at once, you now get one card on your phone with every question, its choices and an "Other" box. Answer them all and send once: your Mac fills in each question and submits. It checks the screen before every key, and submits only when Claude Code's own review lists exactly your answers. If anything differs, it stops, submits nothing and the card says so.
- To read the other questions, your Mac steps through them once with the arrow keys, which choose nothing, and never onto the page that submits. It does this only when a card can actually be made, and never while you have a terminal attached to that session or a remote terminal that can type is open on it. Nor on your main agent when it runs in Talos's own terminal instead of tmux. If it has to stop part way, it puts the screen back where it was when it safely can.
- Nothing is typed or picked if the cursor has moved from where your Mac last saw it. An "Other" answer that reads like one of the choices, or is too long for the Mac's screen, is refused on the card before you can send it.
- These still have to be answered at the Mac: questions where you can tick several boxes, a terminal too narrow to show the full question names, two choices that differ only in spacing, very long questions that do not fit one card, and questions somebody has already started answering.

## A thread whose agent shows "/rc" can be typed into again

- Claude Code 2.1.332 marks a session connected through Remote Control with `/rc` at the right edge of its status row, drawn as a link. Talos read the link's hidden address as text under the input box, found a row it did not know and refused to type into that thread, once a second, with nothing said. It now reads the link as the text you see, and `/rc` counts as one of Claude Code's own status parts when it is the last thing on the row (anywhere else it is still refused).
- A message waiting for a thread that Talos keeps refusing to type into now raises Needs you and one plain line in that thread after about 45 seconds, even when the screen checks disagree with the typing check. Before, that took ten minutes and could never happen at all.

## Approve on a high-risk card's notification approves it

- On the iPhone, tapping Approve on a high-risk card's notification now approves it as soon as the app opens: no second tap. The card reads "Sending…" until your Mac says yes, and only then says "Approved" and its title; if the Mac says no, or the card was denied elsewhere, it never says "Approved". The one-tap approval happens only when the card is still exactly what the notification showed; a card that changed, was already answered or is gone just opens. Cards that are answered in the app (settings, commands and the like) still open with their button ready. If the phone can't sign right then (offline, or not yet confirmed by your Mac), the card opens with its button ready and a line saying so.

## The Mac app says version 0.1.10

- The app's version (About, the self-test, the update check) now matches the release tag: 0.1.10. This release brings your agent's terminal to your phone or a browser (watch it, type into it, or open a shell on your Mac, with the shell's files closed to every agent command); a thread line that says why its agent stopped; a stall or refused restart that is told on your phone even while another message is sending; the relay keeping messages it could not send yet; the web app no longer skipping messages after a reconnect; files still in use no longer removed; an approval card's edit changing only the field you edited; the Amphora look's clay jar when you switch threads; and Nyx in place of the Memory section.

## Safer self-update and Run now

- The updater now also refuses a checkout whose git settings name a submodule's own git folder, the same as it already refuses one with submodules.

## iPhone: audio plays on after a call

- In the iPhone app, a voice note or reply that a phone call, Siri or an alarm paused now plays on by itself from the same spot when the interruption is over, as long as iOS says to resume and you have not touched the player meanwhile. You no longer have to open the app to start it again. A clip you paused yourself stays paused, and so does one paused by unplugging headphones. If iOS refuses the restart, the message's player says so, and Play on the lock screen still works.

## Notifications can say how a turn ended

- The relay can now word a reply notification by how the agent's turn ended: "Done in General", "Needs you in General" or "Failed in General" on the lock screen, and, on a phone with message text on, "Done:" (or Needs you, Failed) followed by the reply's first line, at most 120 characters, with keys and passwords hidden. A browser notification with message text on starts with the same word. A thread set to "Needs you only" also gets a reply whose turn ended waiting on you. Nothing changes yet: the Mac starts sending how a turn ended in a later update, and until then every reply still reads "New reply in ...". Keys that start with `sk-ant-` are now hidden wherever Talos hides secrets, even short ones.
- The relay can also send a thread's one notification at the end of its agent's turn, after replies that went out without one, worded the same way and following the same quiet hours and thread alert settings. It is used only by a Mac that asks for it, so nothing changes until the Mac's own update.
- A thread with its own session now notifies you once when its agent's turn ends, not once per message: "Done in Trip", "Needs you in Trip" or "Failed in Trip", with the turn's last reply as the text when message text is on. Its replies still appear in the thread as they come and count as unread, without a notification each, and the line that says why it stopped no longer adds a second notification. When a card is waiting on you at the turn's end, the card's own notification is the only one. If the session crashes or is stopped before its turn ends, you still get one notification, in today's words. If the relay is rolled back to an older version while a turn is under way, you get one "New replies in this thread." notification for it at once. General and shared threads are unchanged: a notification per reply. With a relay that has not been updated, every reply still notifies as before.
- When the supervisor recorded the turn's start, an approval card from that turn covers the notification even if the card came before the first reply.

## Always allow on Claude Code's permission cards

- When Claude Code offers to remember a rule for a call (the "Allow ... for the rest of this session" button), the card now also has **Always allow**, in plain words: "Always allow: run `git status` in General" (or "in the main agent"), in a look of its own. One tap allows the call, allows that rule for the rest of the running session, and keeps it for that thread (or the main agent). Talos never lets a call through itself: the kept rule goes into the settings Talos writes for that session when it starts, and Claude Code applies it with its own checks (a command chained onto an allowed one still asks, and your own ask rules and the guards still win). It applies from that session's next start. Your agent can never add one.
- A rule that is far broader than it looks (an interpreter or shell such as Python, Node or `bash`; a `**` folder rule at your home folder or above) is still offered, with a plain warning on the button: "Always allow lets the agent run ANY Python command".
- Settings → Account → **Always allowed** lists these rules with their thread, each with Remove (Remove all covers them too), says they apply from the session's next start, and marks the broad ones. A changed config.json that adds or changes a rule outside the app raises the usual notice in the Inbox.

## A thread says why its agent stopped

- When a thread's own session stops to ask you something, or gets stuck (the same step with the same result over and over, one step with no result for over 30 minutes while nothing was waiting on you, or a reply cut off partway), the thread now gets one plain line saying so within about 10 seconds, with an Open terminal button. A refusal or an error still gets its card, now as fast. Each stop is told once, and the "quiet for 5 minutes" notice no longer repeats a stop you were already told about.
- That line now comes within a few seconds of the session's turn ending or its process exiting, read from the supervisor's own record of those moments, instead of waiting for the next look; a restart of the bridge never repeats an old one.

## Listen starts within seconds on long messages

- Tapping Listen on a long agent message now starts speaking after the first sentence is made, usually in about 2 to 3 seconds, instead of after the whole message (half a minute for a 300-word answer). The rest is made while you listen and plays straight after, in the same player, with any voice command. Pause, the lock screen and the saved spot cover the whole message; you can jump back within what has played, and a jump past what is made so far waits at its end. An app that has not updated yet still gets the whole message as one file.
- With the kit's Kokoro voice, setting `TALOS_APP_TTS_SERVE=1` in `bridge.env` keeps the voice model loaded between pieces, so each one is made faster.

## The web app no longer skips messages after a reconnect

- Opening one thread's latest messages right after the connection came back could move the app's place in your history past messages from your other threads, which were then never delivered. A device that has caught up before now keeps its place until the relay's catch-up has filled the gap; only a brand-new device still takes its place from the first page it loads.
- Opening the web app in two tabs on a fresh install no longer creates two device identities that switch on reload: the first tab's key wins and the other tab uses it.
- A file your phone asked the Mac to send again is no longer forgotten when the connection drops at that very moment: it is asked for again as soon as the connection is back, and never after you signed out.
- A Done or Snooze made while offline is no longer lost on tab close when the browser refused to save it once: it is kept and saved again on your next change and every few seconds until it works.
- After your relay was restored from a backup (so it holds fewer messages than this device), the web app now starts catching up from the relay's own position, not from its old, higher one, so messages that arrived in between are no longer skipped.
- In a Heartbeat's test sheet, when the test has not passed (not run, failed, or run for other settings) you can now turn the job on anyway: **Turn on anyway** sits under the warning, which stays, and one tap turns it on. After a passing test it is still **Turn on**, and **Run test** stays the first button.

## The phone no longer has a command palette

- The command palette ("Type a thread, a command or a search") is gone from the phone and from any touch screen with no mouse or trackpad. The pull-down from the top of Home or the thread list is removed, and so are the chords there (an iPad or iPhone with a hardware keyboard too). Everything it listed is in the phone's menu and bottom bar: Needs you, All threads and every thread, Schedules, Nyx, Settings, Report a bug, and the + for a new thread.
- On a computer the palette opens only from Cmd+K (Ctrl+K), and Cmd+J for the Needs-you list. Esc closes it (with text in the box the first Esc clears the text), a click outside closes it, and there is now a visible Close button.

## Scheduled jobs, updates and heartbeats: fixes

- When Main tries to rerun a failed scheduled job and the start breaks, the day's one rerun is no longer used up: Main is told it is still unused and can try again.
- A scheduled job that Main fixed and that fails again the next day now wakes Main for a new repair, even within two hours of the fix. Before, the old repair still counted as open until its two hours were up, so the owner got the alert straight away. A second failure on the same day still goes to the owner: one repair a day, as before.
- `talos-app update` and `talos-app rollback` now work in an ordinary git checkout: a worktree, a shallow clone, or one with settings such as `pull.rebase` or `commit.gpgsign`. They still refuse a checkout whose git config names a program to run, another config file to read, or another way onto the network, and git is only let use https, ssh or a local folder.
- Turning on a heartbeat, or using Run now on one that is off, no longer fails when its settings have not been tested in the last 24 hours. It goes ahead, and you get a plain line saying it hasn't been tested yet and how to test it (Schedules, Heartbeat, Test). A tested heartbeat shows no such line.

## Approval cards: an edit can only change the field you edited

- A card that shows the same field twice, once read-only and once for you to edit, no longer lets your edit change the read-only copy too. Your edit now reaches only the field you can edit, so what the agent gets matches what you approved. New cards that name a field twice are refused, and the agent is told why.

## Relay fixes

- A setup code that is used up, burned or runs out while your passkey is being registered is now refused ("code_invalid"), and no passkey is saved. Before, a code checked just before the passkey check could still be taken after it had stopped being valid.
- A setup code that is used up, burned or runs out while your passkey is being registered, or while a device is being paired with it, is now refused ("code_invalid"), and no passkey or device is saved. Before, a code checked just before those checks could still be taken after it had stopped being valid.
- An app page whose saved security policy can no longer be read now opens with no script at all, and the relay logs it. Before, it fell back to the looser policy for ordinary agent pages, which lets inline script run.
- ntfy alerts now reach your phone when your agent's name uses letters outside Western European ones or an emoji (say "Ζεύς 🛠"). Before, every ntfy alert for such a name failed; the name is now sent in the encoded form ntfy reads.
- Your own "Report a problem" now reaches your Mac with the error lines and log you sent (and the messages you chose to attach), under the same size caps and secret scrubbing as any report. Before, only the words and the screenshot arrived. This needs Talos on your Mac to be up to date; an older one still gets the report without them.
- Health no longer says nobody can be alerted when your iPhone gets native notifications (APNs) and there is no browser push or ntfy, and **Send test alert** now tries that iPhone instead of refusing.
- An app page whose saved security policy can no longer be read now opens with no script at all, and the relay logs it. Before, it fell back to the looser policy for ordinary agent pages, which lets inline script run.
- ntfy alerts now reach your phone when your agent's name uses letters outside Western European ones or an emoji (say "Ζεύς 🛠"). Before, every ntfy alert for such a name failed; the name is now sent in the encoded form ntfy reads.
- Your own "Report a problem" now reaches your Mac with the error lines and log you sent (and the messages you chose to attach), under the same size caps and secret scrubbing as any report. Before, only the words and the screenshot arrived. This needs Talos on your Mac to be up to date; an older one still gets the report without them.
- Health no longer says nobody can be alerted when your iPhone gets native notifications (APNs) and there is no browser push or ntfy, and **Send test alert** now tries that iPhone instead of refusing.

## Files still in use are no longer removed by mistake

- Attachment cleanup no longer removes an attachment that is still in use when Talos cannot read what is in use (a failed read of the outbox, the cards, the thread routes or a file's record). That hour's cleanup removes nothing, says so once in the log, and the next one tries again.
- Talos no longer sets your message history aside as damaged when the computer is short of memory or another error says nothing about the file. Only a file SQLite reports as corrupt or not a database, or that fails its check, is set aside. A damaged search index is still rebuilt from your messages, which are all kept. For any other error the history is left as it is, Talos does not start, and the reason names the error. It checks again at the next start.
- An app result that is still waiting to be shown is no longer removed when the saved results pass their 64 MB limit. Older results that are not in use go first; if only results in use are left, nothing more is removed and the log says so.

## Permission cards and peer links: fixes

- "Allow for this session" now keeps working when Talos could not get a plain explanation of a command because the explainer failed on its own (it took too long, stopped with an error or could not start). Before, such a card was marked "Doesn't match", and the next command of the same kind asked again. A command too long to explain, or one whose explanation came back in the wrong form, still reads "Doesn't match".
- A one-paste link that cannot finish on the side that showed the code now says why. A full list of linked agents says so, with the limit of 8. A key store that refused the key says so and is tried again on the next polls while the code is watched; only if that keeps failing does the link close, with words that say the key store failed. Before, both read "Link to <name> was taken by another install", which only a real second use of the code now says.
- When two linked agents have written to your agent since you last spoke to it, a message to either one is still held back (so one's words can't be passed to the other), and it now says so plainly: "Two linked agents have written since you last spoke, so I can't tell whose message this answers. Reply here first (anything), then send again."

## The relay no longer loses messages it could not send yet

- When more items arrive during the quiet window than one morning digest can hold (over 200, or too much text), the ones left out now come in the next digest instead of being counted as delivered and dropped when your Mac confirmed the first one. The "+N more" line now says they come in the next digest.
- One damaged message waiting for your Mac no longer stops the relay from resending the others: it is set aside and logged once, and the rest still go out. The resend loop also keeps running after any other error in one pass, instead of stopping until the relay restarts.

## The jar switch plays every time on a phone, and slower

- On a phone the jar used to play once and then every later switch was the short fade. The first frames of a switch (while the phone is still getting the jar ready) no longer count as "slow", and only two slow switches in a row switch it off for the session. The jar is also now got ready once, quietly, after the page opens, and kept, so each switch only has to paint its two panels. It is let go when the app goes to the background and built again when you are back.
- The switch takes about 1.6 seconds (it was 1.2), so you can follow it.
- To see on your own device which way each switch went and why, open the app once with `?lookdebug=1` added to the address. A small line appears in the bottom-left corner after every switch, and "Report a problem" carries the last three. `?lookdebug=0` turns it off.

## Switching threads turns a clay jar (Amphora look)

- Tap a thread and the screen you were on shrinks into a dark panel on an Attic jar, the jar turns and tilts to the new thread's panel, and the new thread's screen grows out of it to fill the screen. About a second in all. Each thread always lives on the same one of 12 panels, and the panel shows the thread's name while the jar moves, never half-drawn text.
- The jar's panels are the screens themselves: the one you leave and the one you arrive at are drawn from how the app really laid them out (same font, colours and line breaks), so the hand-off from the jar to the live screen does not jump. Every other panel shows only its thread's name. Nothing is saved. As the screen grows out of its panel, the thread's name appears large and centred for a moment.
- **Settings, Appearance, Look** has **Amphora** (the default) and **Plain** (the screen just changes, as before). It is a choice for this device only.
- It plays only for a tap that opens a thread, not for a notification, the back button or the first screen. With Reduce Motion on, or if this device cannot draw the jar quickly, it is a short fade instead. The jar is not kept in memory between switches, and the part that draws it is only fetched once the app has been quiet for a moment.

## Problem reports, thread changes and archiving a thread with its sub-threads

- A problem that comes back after you closed it now moves back to the open list with its count and history, instead of leaving a second copy in the closed list; `talos-app errors show` and `errors close` work on it again rather than saying the id "matches more than one problem". Closing a problem at the moment a new report reopens it no longer deletes it. A copy already left in both lists is read as the newer one and merged into one the next time it is closed or reported, counting each report once and keeping its screenshot.
- A new thread the agent proposed with its own session, a parent thread or a colour, approved just before Talos restarted, now reads as **Saved** after the restart instead of failing with "Check Settings". This also holds when another line of the same card changed one of its settings. A thread that does not hold what the card asked for still says so.
- Archiving a thread with its sub-threads now fits on one card however many sub-threads it has; before, a thread with more than five sub-threads (fewer when they had sessions of their own) could not be archived at all. A proposal still holds at most 6 changes, and the thread with its sub-threads counts as one; a proposal over 80 lines in all is refused in words that say so.

## The iPhone app no longer cries wolf when your Mac is slow to answer

- A single missed Mac check, a Wi-Fi to cellular handoff, coming back from the background, or a relay restart of up to a minute now show nothing, however long ago your Mac last answered. The app checks again quietly (after 2, 5, 10, 20 and 30 seconds) and sharing and the camera stay on while it does. The banner appears only once your Mac has been silent for 2 minutes, counted from the first missed check, and at least 3 checks in a row have missed; then the app tries once a minute. Going to the background does not restart that count. A wrong key, a bad signature or a changed key still stops everything at once, and the 24-hour block is unchanged.
- After you come back to the app or the network changes, the check waits until the phone has a network again, then one second.
- The banner now says "Can't reach your Mac right now. Sharing is paused until it answers." with **Retry** and **Details** (for a Mac that gave no answer; a key change you have not accepted, an old Mac and the like keep their own words). Details shows the reason, the server address and when your Mac last answered, and holds **Remove this Talos server**, which asks "Remove this Talos server?" first.

## The relay's Railway settings are set in the dashboard

- The repository no longer has a `railway.json`: Railway was not reading it, and new services cannot use one at all. The relay's Railway settings (Dockerfile path, watch paths, healthcheck, restart policy, one replica, sleep off) are now a table in `docs/deploy-railway.md`, and the setup guides say to set them by hand in the service's Settings. A running relay is not affected.

## Watch your agent's terminal from your phone or a browser

- A new **Terminal** screen in the web app and the iPhone app shows your agent's terminal live, read-only: Main's, or the terminal of a thread that has its own session. Tap **Watch** on the card ("Watch your agent's terminal", "Read-only. Nothing you do here types into it.") and pick which terminal. The header says whose terminal it is, "Watching · read-only", and the time left; **Close** ends it. Nothing you do on that screen types into the terminal, and no keyboard opens on a phone.
- It needs your Mac and its Talos to be up to date, and works with only the Mac's Talos running (the Mac app is not needed). If your Mac is away or too old the card says so. A view closes after 10 minutes with nobody looking at it, after an hour in all, when you close it, when the connection drops, or when the agent's terminal ends; the screen says which. Watching again is a new tap.
- Your Mac keeps a record of each view (which device, when it opened and closed, why, and how much was sent), and never what the terminal showed. There is no indicator on the Mac yet that a view is open.

## Type into your agent's terminal from your phone or a browser

- The Terminal screen has a second card, **Type into your agent's terminal** ("Your keys go to the agent's session."), with an **Open** button. It is its own tap: a view you are only watching is never turned into a typing one. In a browser you click the terminal and type. On a phone there is a keys bar (Esc, Tab, Ctrl, ^C, Enter and the arrows) above a text line with **Send** and "Press Enter after the text"; **Hide typing** makes the line a real password field (a browser may offer to save it: that was chosen over the phone keyboard learning a sudo password; decline the offer). The header says "Typing from this phone", has **Watch only** (which closes it and opens a read-only view) and **Close**, and an amber bar marks a typing view.
- Your keys go to that pane only while the view is open, and never twice. A key that never left your phone or browser shows as **Not sent** (how many keys, never what they were) and is never sent later; type it again. If the connection drops or the view closes while one batch of keys was on its way, it says **May have reached the pane: check before typing it again**, because it may already have been typed (your Mac accepts a key for up to 2 minutes, and a slow connection can hold one that long). A paste loses its control characters, and one send over 4 KiB is refused. Nothing you type is stored on your Mac's disk, the relay, or in the page, apart from a count in the record of the view.
- Your Mac's Talos needs to be up to date; with only its Talos running (the Mac app is not needed) it works. Typing counts as you being at the keyboard for the agent's automatic keys and restarts for the next two minutes.

## Open a shell on your Mac from your phone or a browser

- The Terminal screen has a third card, **Open a shell on your Mac** ("Runs as you; sudo asks for your password. Your Mac shows it is open; closes after 10 min idle."), with an **Open shell** button. It shows only when your Mac's Talos is up to date, and a shell opens only from a tap on that card: no link or notification opens one. The shell is a normal login shell run by the Talos Mac app (open the app first: otherwise the screen says "Open the Talos Mac app to use a shell."). A red bar marks it, and **Hide typing** starts on.
- Your Mac shows that a shell is open, with a Close button; the other devices get a notice and Main gets one line, "A shell on your Mac was opened from {device}." (not the device that opened it, and quiet hours do not hold it). It closes after 10 minutes without typing, after an hour, when you close it, when the connection drops, when the device is removed, or when Talos restarts. Only one shell can be open at a time.
- Nothing you type or the shell prints is stored: not on your Mac's disk, in a log, the relay, a notification or the page. Typing a sudo password in the page has the same limit chat has: a relay that turned hostile serves the page. A native entry for it on the iPhone is a later step.

## The Memory section is now Nyx, and it links out

- The memory service is called **Nyx**; "Clio" is retired. The Memory section of the app now reads **Nyx**. Type the https address of your Nyx, press **Connect**, and Nyx's own sign-in opens in a new tab. After that the screen says "Connected to" and the address, with **Open Nyx** and **Change address**. Talos keeps only the address and never holds your Nyx sign-in.
- Viewing your memory (the page tree and the 3D graph) now happens in Nyx. The notes browser, the Clio graph and "Ask" on a note are gone from the app. Settings, Memory folders still picks which folders your Mac shares as notes.
- Each thread's folder on your Mac, which used to sit under Memory, is now **Thread files**: in the sidebar, in the phone menu, and as a button in each thread's settings. Look through a thread's folder and add files to it as before. Old links to a folder under Memory open it there.
- **Add Nyx to agents** lists Main and each thread's agent with a box each. The boxes are switched off for now and say it is coming soon.

## A reply with a spoken version always comes with audio, and a decode error tries once more

- When your agent gives a reply a spoken version, the audio is now always made and attached when a text-to-speech command is set up, whatever the "Spoken replies" setting says; that setting now only decides whether replies without a spoken version are read aloud too. If no audio can be made (no text-to-speech command, the command failed, or the audio could not be uploaded), the agent is told why, so it can send an audio file instead, and the text reply still goes out. A slow speech command no longer holds the text back: after 20 seconds the text is sent and the audio follows as its own message. The Spoken replies setting's help text now says a reply with a spoken version still comes with audio on Never.
- An audio file that stops with a decode error (in any browser, and in the iPhone app) is now loaded again once at the spot it reached, and keeps playing if you were listening. If it fails a second time, the message shows the usual line, as before.

## Long replies stay smooth, and a screen reader hears what you did

- A very long reply from your agent is now drawn a screenful at a time, so it scrolls and opens smoothly on a phone. It looks the same as before: a code block, table or list is never split, a reply that is still growing only redraws its last part, and a single code block too large to draw is shown as plain text.
- A screen reader now says what an action did when nothing else on screen tells it: Copy ("Copied"), Send ("Sent", or "Saved. It sends when you're back online." when you are offline), answering a card ("Answered:" and the button you pressed, or "Revision sent"), Stop and its Undo, Done and Snooze with Undo, and "<thread> needs you" when a card arrives for a thread you are not looking at. One announcer speaks all of these, so nothing is read twice.

## The relay's logs keep no addresses, and "Sign out everywhere" ends a pairing in progress

- The relay's logs no longer carry IP addresses, user agents, URLs, paths or device details (names, models, system versions, push tokens). Where two clients must be told apart, a short keyed hash stands in for the address.
- "Sign out everywhere" now also cancels a pairing that is under way: a setup code that was shown but not used stops working, and a device that did its half and waits for the Mac's answer is revoked, so a later yes pairs nothing. Devices already paired stay paired.

## Your phone still gets replies while the Mac app is open, and browser pushes say what was said

- Notifications in the iPhone app now show the words by default: one tap on "Turn on notifications" gives message text and the Reply and Approve buttons on a new phone. Apple still sees only a fixed phrase; the words travel sealed and only the phone opens them. A phone that had message text off keeps it off and is asked once whether to turn it on. If the words cannot be turned on, the row says so and offers Try again. On a shared phone, set Show Previews to Never for Talos in iPhone Settings, Notifications. The Mac's browser switch now says iPhone notifications have their own switch, also on by default.
- A reply now pushes to your phone even when Talos is open on your Mac. Before, any open, recently used Talos window anywhere silenced reply pushes everywhere. Now only the screen that is actually showing that thread stays quiet, and it decides that itself (the iPhone app and the web app already did).
- Push notifications in the Home Screen app and in Mac Safari now show the thread name and a short preview of the reply (up to 80 characters) instead of "New reply in General". The words travel encrypted to your browser, passwords, keys and link codes in them are hidden, and they are never written to the relay's logs. This is on by default. Settings, Notifications has a new switch, "Show message text in browser notifications": off, and a notification says only "New reply in" the thread. "Show thread names" still decides the thread's name. Approvals, sign-in alerts and the other alerts keep their fixed text, and the iPhone app's push to Apple is unchanged. An older web app shows the new words too; an older relay still sends the fixed text, which every web app still shows.
- If the Mac app and a browser are both set up for push on one Mac, a reply can show in both. That is a known limit for now.
- Schedule alerts still wait while a screen is in use.

## An agent folder with a space in its path starts with the extra lock on

- With "Extra lock on protected files" on, an agent or lead folder whose path has a space in it (for example `My Agent`) is no longer refused as running something that is not the kit's own. The check now keeps the folder's path as one word when a hook is written the way the kit writes it (`"$CLAUDE_PROJECT_DIR"/.claude/hooks/x.sh`), in the Mac app and in the bridge, and a server in a kit release whose own path has a space is read as one file. Any other line is still cut at the spaces like the shell cuts it, and a command that runs anything outside the kit's links is still refused. The bridge side now also refuses a hook that names a variable or a file that does not exist yet, as the Mac app already did.

## Voice messages play again after a pause

- On the iPhone, a voice message that was paused no longer ignores Play until the app is restarted. When a start does not take, the player now tries a pause and play, then loads the clip again at the same spot, and if that does not help it stops and the message says "Couldn't start playing". A clip that is waiting for data shows "Loading audio…". Read aloud and the Files sheet show the same two lines, and a pause that arrives from the system (a call), or a phone that slept while a start was pending, is never played over.
- In the iPhone app, Play on a voice message paused in the middle should no longer get an unasked pause at the same spot: the app now takes the audio route first and starts the sound once the phone has answered (or a quarter of a second has passed), and a pause that the system caused (a call, Siri) no longer asks the phone for anything.

## An upgrade's check passes inside the agent folder

- Upgrading an agent folder from kit 1.x no longer stops at the installer's own check: the kit's install test now runs inside an agent folder as well as in the repository, and the kit installer decides whose Chronos it is before it looks for a bundled one.
- Chronos's installer and uninstaller never load or unload agents in your real login session when HOME is not your own home folder.

## A scheduler problem no longer fails a new install

- If the background scheduler (Chronos) cannot be set up while Talos creates a new agent, the agent is still finished and the install says in one line that the scheduler was not added, why, and how to add it. Running the installer again finishes it. Nothing half-loaded is left behind.
- Chronos's notify command is now stored in a form that works when your home folder has a space or a quote in its name.

## Retrying an iPhone share sends it once

- If the reply to a share from the iPhone share sheet is lost and you tap Send again, Talos no longer files it twice: the app sends the same share number on a retry and the relay answers the repeat without storing it again. If you change the note between tries, it counts as a new share. An older relay still works but may keep both copies.

## A busy thread agent gets longer

- A busy thread agent now gets ten minutes to pick up your message before your main agent answers it for it (three minutes when its session has to be started first). Meanwhile the thread says why it waits (busy, waiting for you, or not taking messages), and when the main agent does answer it says so in one line.
- If a thread's session stops while your message waits, the main agent answers at once instead of after the wait, except that a session that crashed after being handed your message is started once more first; a session you stopped yourself is not.
- The extra "your message has probably gone to the main session" notices for a draft, a scrolled-back pane and the like are gone; the thread line and the one answer line replace them.

## Safety guards hold when their answer is lost

- Three of an agent's safety checks (the append-only, vault and timeline guards) now still block a risky action when their answer cannot be delivered, instead of letting it through.

## Memory lookup and saved thread state

- An agent's memory lookup now answers only your own messages, and a thread's saved state is no longer cut off when it is long.
- The memory lookup also finds a person by initial and surname, reversed, or with a small typo, shows how old each note is, and offers notes again after a compaction or a clear.

## An extra lock on protected files

- An experimental, off-by-default OS sandbox (Settings > Developer > "Extra lock on protected files (experimental)") makes Talos's protected settings files much harder for an agent to change from a shell command, however the command is written. It does not stop everything: a thread folder that contains the Talos code folder, MCP servers added with "claude mcp add" (kept in ~/.claude.json), some newer Claude Code command settings and plugins, and a hook written in a project's own settings.
- On a Mac the app now starts Main and every thread session inside the same lock when it is on, and refuses the start, with one plain line, when a protected file has a second name.

## The installer's dry run stays clean

- The installer's dry run no longer downloads a second pnpm when the one installed is a different version.

## Fleet roll call

- Leads can list which machines in the fleet are reachable, with each one's latest status line (`/rollcall`).

## One place for what is true

- `talos-app facts` prints what is true right now: versions, relay, cards, links and update settings, in one place.

## Protected settings files stay protected

- Agents can no longer overwrite Talos's protected settings files with a short file name from inside the Talos folder.

## Secret files stay private

- Agents can no longer read the secret files Talos keeps when a computer has no keyring.

## The Mac app says version 0.1.9

- The app's version (About, the self-test, the update check) now matches the release tag: 0.1.9. This release brings a redesigned Settings window in plain words (Your agent, Phone & Mac, Privacy & access, General, and Advanced for the technical parts) and a plain-words menu bar menu; Check for Updates always answers; Update now explains what it is waiting for, waits at most 5 minutes for busy thread agents, keeps a copy of your unsent text and offers Send again for a cut-off thread turn; links to other sites open in your browser; See and remove your devices from Phone & Mac; and each release now publishes an image for your Talos server.

## A second Talos keeps its linked agents

- A second Talos on the same Mac keeps its linked agents after an update.

## Releases publish a relay image

- Each Talos release publishes a relay image, so an online relay can follow releases.

## The Mac app says version 0.1.8

- The app's version (About, the self-test, the update check) now matches the release tag: 0.1.8. This release brings a readable Allow updates window and a Talos About window with Check for Updates, plain words in place of engineer terms, Allow once / Deny and question cards answered from your phone, links kept per Talos home with a plain "needs re-linking" line in peer list and doctor, a Talos settings skill for your agent, a Downloads tidy-up that waits for setup to finish, and first-run fixes (moving the app into Applications, a disk-space check before the Apple tools download, the Apple dialog no longer hidden behind Talos).

## Your online relay can update itself

- Your online relay can update itself: run talos-app relay connect once, and it moves to each new release.

## Doctor says how far behind your relay is

- talos-app doctor says how many releases behind your online relay is.

## The agent's launch command always carries the Talos channel

- The Session launch box, the Copy Terminal command and the rollback command now include `--dangerously-load-development-channels server:talos-app`, the flag that lets your phone's messages reach the agent. Talos adds it when you import or edit a command, when you pick a permission mode, and at a start that finds it missing. If your command already names that flag with a channel of your own, your channel stays and Talos adds its own beside it, so a custom channel can no longer leave the agent unable to hear you.
- Your agent can now set up thread agents: their own session, folder, model and instructions, and thread agents can do the same for their own sub-threads.
- Linking works from any Talos home on a computer, and the peer name is no longer case-sensitive.

## The Mac app says version 0.1.7

- The app's version (About, the self-test, the update check) now matches the release tag: 0.1.7, the release with Check for Updates in the Talos menu (it shows what the update is doing, and Update now waits for your agent to finish its turn), signing in to Claude again in a Talos window, a check for new releases about every hour, and Main following your folder rules exactly.
- Linking two Talos agents is now one code: run talos-app peer link on one, paste the code to the other.

## The Mac app says version 0.1.6

- The app's version (About, the self-test, the update check) now matches the release tag: 0.1.6, the release where a thread's own folder is trusted for you (no terminal prompt), a sub-thread keeps its own folder under a parent with none, and a turn that ends on an empty reply sends your message again once (signing in to Claude in a Talos window came in 0.1.7, not this release).

## The Mac app says version 0.1.5

- The app's version (About, the self-test, the update check) now matches the release tag: 0.1.5, the release that sets itself up with no Terminal (it fetches its own Talos copy, pairs this Mac with the four words in a window of its own, and presses Esc for you once when Main's model request looks stuck).
- Your agent can now link another Talos and manage approved devices itself, unless Lock Talos settings is on.

## Pick how your agent asks permission

- Mac settings, Session, now starts with one plain choice: Permission mode, Auto (recommended), Ask me or Bypass all. Picking one changes the flag in your saved launch command (never two) and restarts the agent for you, a cold start where you confirm the startup dialog once; if the agent is in the middle of a turn it asks first. Under Bypass all, no permission cards reach your phone. A launch command you imported shows the right choice, and an unusual combination shows "Custom (from your launch command)" and is left alone until you choose. Whenever the saved launch command is not the one the agent is running with, the Session tab says so and offers one button, Restart to apply.

## Your agent can change its own permission mode when you ask

- Tell your agent "switch to Ask me" (or Auto, or Bypass all) and it can now do it: the Talos app on the Mac saves the setting and restarts the agent, which then waits for you to confirm its startup dialog once (at the Mac or on the phone card); it does not run in the new mode until you do. Ask me happens straight away. Auto and Bypass all happen straight away only when you asked in that conversation and nothing from outside (an email, a web page, another agent) has reached the agent in any conversation since; otherwise you get a card, "Allow the agent to switch to Bypass all?", and only your Allow in the app changes anything. The phone is told "The agent asked to switch..." each time. If you keep Lock Talos settings on, the agent cannot change it at all. When it switches itself to Bypass all, your phone gets a plain line saying so and how to change it back, and the startup dialog on the Mac reads "Start with Bypass all?".

## Report a bug during a call

- During a call on a phone, Report a bug is now in the call bar, a small icon beside Mute. On the narrowest phones the little mascot shrinks, and in hold-to-talk mode the Hands-free button shows just its icon, so End and the talk area keep their size.

## State banners take one line

- The notices at the top of a conversation (offline, can't reach the server, your Mac is away, waiting to confirm this device, sign in, health) now sit in one compact line with a small icon, so the conversation keeps the room. Retry and Health stay on the line; tap More (with a count when there are several) to read every notice in full, and Less to fold them again.

## The needs-you count sits in the header

- In a conversation, the "needs you" count moved from a row above the message box into the thread's header, as a small chip with the number. Tap it to go to the first card that needs you; the conversation gets the row's space back.

## The Mac app tells you when Main's model request looks stuck

- When Main has been told your message, has made no tool call, and the model has not answered the newest turn in its transcript, with its working line and screen unchanged, for 3 minutes (5 while it says it is thinking, or its only reply so far is a thinking block; never while it runs a tool or a sub-agent), the Mac app now says so once, with the time of your message and what to do (press Esc in its pane, then send again). Once told, the line stays until the model answers or the message is taken in. Before, the working line's ticking timer made a stuck request look like activity. Nothing is pressed or re-sent for you. The bridge log also now records when its relay socket opens and when the relay accepts it, not only when it closes.

## Report a bug sits in the message box

- On a phone, inside a conversation, the Report a bug button now sits in the message box's buttons, beside +, so the conversation gets the space it used to keep for it.

## Installing the Mac app from a public clone no longer stops at the relay check

- `install.sh` waits until your relay serves this build or a newer one. From a clone of the public repo it always stopped with "this build's commit is not in the clone it was built from", because the app and the relay name commits of the private repo. It now finds them through the public snapshots, which name the commit each was made from. A relay on a commit no snapshot was made from can't be ordered, so the install says so and goes ahead.

## The talos-app command stays with the user who installed it

- The installer no longer puts the `talos-app` command in a folder every user of the Mac shares (such as /opt/homebrew/bin next to a Homebrew bun). It uses a folder in your own home (~/.local/bin or ~/.bun/bin), so a second person on the same Mac with their own Talos keeps their own command. The command remembers who installed it: if another user runs it, it hands over to that user's own `talos-app` if they have one, otherwise it says it belongs to another user's Talos and how to install their own. After installing, if a different `talos-app` earlier on your PATH would still run instead, the installer names that file and how to fix it (it never deletes or edits it). If you already have an older `talos-app` of your own in a shared folder, installing again locks that one to you as well (nothing else in it changes), so other users of the Mac stop running your copy through it.

## The working indicator takes no room

- While the agent is working, a thin line now runs along the top of the message box instead of a row above it, so it never pushes or covers a message. Stop sits among the message box's buttons. The jump-to-latest and report-a-bug buttons keep exactly as much room under the newest message as they need.

## Thread sessions in the Mac app keep their own live state file

- A dedicated thread's session in the Mac app now gets `threads/<id>.state.md` in the agent folder (made at its start if it is missing, never overwritten), and its own hook puts that file back in front of it at every start, resume, clear, fork and after a compaction. A thread's compaction no longer overwrites the main session's carry, and the thread is no longer handed the main session's state. The session may edit exactly that one file without a prompt. This is the same behaviour the Linux supervisor gained, and it takes effect once the app is rebuilt: the hook files ship inside the app, so an update restarts running thread sessions to pick it up.

## Two of your Talos agents can message each other

- Two of your Talos agents can now message each other (set up on each Mac with `talos-app peer create` and `peer add`).

## Signing in to Claude in the Mac app takes a long code

- When you paste the sign-in code in the Mac app's first-run setup, Talos now types the code and then presses Return on its own a moment later. Claude Code treats a long burst of typing as a paste and could drop a Return sent with it, so a real code (longer than 64 characters) could leave the sign-in waiting.

## The Mac app says version 0.1.4

- The app's version (About, the self-test, the update check) now matches the release tag: 0.1.4, the release with Run in Terminal and the relay attestation the iPhone app needs.

## A message the relay sent twice is answered once

- A message the relay sent twice is no longer answered by both the main session and a thread session.

## A permission prompt shows one card on a slow connection

- A permission prompt on a slow connection no longer shows two cards on your phone.

## HTML pages in a thread show at once, with Open in new tab on the card

- An HTML page the agent sends now shows in its card straight away in every browser. Chrome, Edge and Android no longer ask you to tap "Run page" first. The page still runs in the same locked-down sandbox.
- Every HTML page card has "Open in new tab" beside Expand; before, it was only in the full-screen view.
- In Chrome-based browsers a page can try to pull your typing into itself; Talos hands it back and hides a page that keeps trying, but a few keys can reach the page first (docs/SECURITY.md, "A page taking the keyboard").
- The relay no longer leaves a status or card-expiry timer running after it stops while a Mac's last frames are still arriving.
- After the relay is stopped and started again within one process, a schedule alert held through quiet hours is sent once the window ends.
- A message for a thread session that the bridge was handing to the main session when it restarted is no longer lost.

## Your agent can no longer use the Mac's lock screen

- When your Mac is locked or the screen saver is on, the agent's screen tools now answer "The Mac is locked; Talos does nothing until the owner unlocks it" and do nothing. Before, a key press while the lock screen was in front asked you to allow "loginwindow".
- The lock screen, the screen saver and the system's password prompts can never be put on the allowed list, and Talos never asks you about them.

## The iPhone "Add your relay" scanner shows the camera picture

- The camera picture on the scan screen was never drawn (a grey box, with the camera running and the scan working), because it was sized before the screen had laid itself out. The picture is now the box's own layer, so it always fills the box. Checked by layout tests on the iPhone simulator, which has no camera; not checked on a real iPhone.

## Run a script in your terminal pane with one tap

- In the Talos Mac app, tapping Run on a shell block can now run it in that thread's Terminal pane (your own shell), instead of handing it to the agent. The script is sent as one paste then Enter, so a multi-line block runs as one piece.
- It runs only if you really clicked in the Talos window a moment before (within 2 seconds) and the window is in front. A tap from your phone, or from a script on the page with no click of yours, is refused with a line in the thread saying why; it is never run by the agent instead. If a program is already running in the shell, nothing is typed into it.
- Not covered: a hostile page could run a script of its own right after a click of yours that was about something else. Tried with real shells in tests; not yet with a real tap from the web page, which needs the web side of this change.

## The iPhone app checks that your Mac answers behind the relay

- When you add a relay, the iPhone app now asks your Mac for a fresh signature and checks it against the key in the setup code. If your Mac does not answer, or the key is not the one in the code, nothing is saved and the setup code is not sent.
- After that, the app checks again when it opens, when you come back to it, when the network changes and every 10 minutes. If your Mac does not answer, a banner says so with the time it was last confirmed, and the page's camera and microphone access, sharing and the app's native features are off. The page stays readable, with Retry and Remove on the banner.
- After 24 hours without a confirmed check, the app stops showing the relay and offers Retry and Remove. If the relay answers with a different key, a red screen offers only Remove and pair again. If your Mac's key changed through `talos-app rotate`, the app asks you to confirm every time, and names the address. Notification buttons (Reply, Approve) stop working the same way: for a pairing that failed its check, or was last confirmed 24 hours ago or more.
- Not covered: this proves your Mac is reachable through that address, not who runs the server there. Tried with a stand-in relay on the iPhone simulator, not on a real iPhone.

## The iPhone app connects to the relay you scan, and keeps each relay's login apart

- The iPhone app now loads the relay you added by scanning its setup code, not an address fixed when the app was built. With no relay added, a release build shows "Connect your Mac" and loads no page; its button opens the scan sheet. After you add a relay and tap Done, the app switches to it.
- The first screen now says what to do on the Mac: open Terminal, run `talos-app enroll --label phone`, scan the QR it prints. After you add a relay, the app opens that relay's setup page with the code you scanned, so pairing carries on.
- Sharing from the iPhone share sheet and the Reply and Approve buttons on notifications now go to the relay you scanned. Switching relays clears the saved share link, so the new relay's page sets it again.
- Each relay's notification keys are now kept apart on the phone. A notification from a relay you are no longer on shows its words but offers no Reply or Approve, and a button press is refused unless the notification really came through the Talos notification extension for the relay you are on. A relay you remove or replace loses its keys, and the phone lets go of its push registration when you switch. After this update, open Settings and tap Show message text once more: the old keys, which were shared by every relay, are deleted rather than reused.
- Each relay gets its own storage on the phone, so logins and saved data never mix between relays, and a removed or replaced relay's storage is deleted.

## View > Reload in the Mac app

- The Talos Mac app has a View menu with Reload (Cmd-R). It loads the current page of the Talos window again, so a new web build or relay shows without quitting the app, and no session stops. Your agent can press it with the screen key tool as "cmd+r". With no Talos window in front it is dimmed and does nothing.

## Your agent can click through a see-through window that floats over the screen

- A tool that keeps a see-through status window on top of the screen (a dictation tool's, for example) no longer makes your agent's clicks in that part of the screen refuse with "the menu bar or a system overlay". Talos asks macOS which window really takes the click there: if that is the window below, the click goes on to the allowed-list check; if it is the floating window, the menu bar, Control Center or Notification Center, or Talos cannot tell, it is refused as before.

## A click is attributed to the window that is really on top

- When your agent clicked a spot covered by a window of another app (the Dock, a floating panel), Talos could treat the click as landing on the allowed app underneath and then click the other app. It now asks macOS which window takes the click and checks that app against the allowed list, so such a click is refused.

## An "Allow once" tap on a just-posted card goes through at once

- An 'Allow once' tap on a just-posted ask-first card now goes through at once instead of sometimes leaving the action waiting until it timed out.
- Allowing or denying a permission card on your phone now reaches the waiting session at once, even while the card is still being delivered.

## Typed text goes in as key presses, and your agent is told whether it landed

- `screen_type` now types each character as a key press (the same way `screen_key` does), which apps like Terminal need. Its reply says "verified", "could not verify (this app's text isn't readable)" or "did not land"; it no longer says "Typed N characters" when nothing arrived.

## Your agent can use Talos itself, but never approve for you

- Talos.app can now go on the Mac's list of apps your agent may control, with the same card and the same signature check as any app, so your agent can open a thread, type and send in Talos. Nothing your agent clicks or types ever answers an approval card or a permission prompt (Approve, Deny, Always allow, dialog options, the needs-you popup, sheets); those stay yours, and the agent is told when one was ignored. Terminals in Talos (your agent's pane, your own shell, the sign-in pane) never take your agent's clicks or keys, and the sign-in window with the setup link is kept out of your agent's screenshots.

## The Mac app says version 0.1.3

- The app's version (About, the self-test, the update check) now matches the release tag: 0.1.3, the release with the bridge stop and park message-loss fixes.
- Bug reports and logs now hide more secrets: quoted cookies, passwords in Redis-style URLs, dotted setting names like db.password (however long the name), passwords with a ? or # in a URL, unclosed quotes, and a few bot tokens that slipped through. A card no longer fails when an emoji falls at the point where its title is cut.

## Threads can change your Claude agents, skills and commands once you allow it

- With the thread fence off, a thread can now change your Claude agents, skills and commands after you allow it on a card; the card warns you when the change would let the agent approve its own actions, use other tools or switch models. Settings files and hooks stay closed to threads.

## A bug report from your own device is not lost on its way to your Mac

- The relay now keeps a report until your Mac has filed it, not only until the Mac has taken it, and sends it again if filing failed. If the screenshot cannot be fetched, the Mac asks again (five tries) before it files the report without it, and says why. A report whose queue entry expired while the Mac was away is queued again, and `talos-app errors requeue-bug-report <id>` sends one report again.

## The Mac app says version 0.1.2

- The app's version (About, the self-test, the update check) now matches the release tag: 0.1.2. Earlier releases still said 0.1.0.

## The iPhone app has UI tests for the attach menu

- `bash apps/mobile/scripts/ui-test.sh` runs the real iPhone shell on a simulator and checks the + menu, the photo picker, the file picker and dismissing them. It takes about three minutes and is run by hand before each TestFlight upload (docs/ios.md, "UI tests").

## Archiving a thread keeps its saved file copies

- Archiving a thread no longer deletes its saved copies of your files; they age out as usual. When you ask your agent to archive a thread, it now tells you it's done instead of pointing at a card.

## A public snapshot no longer needs a landing freeze

- `scripts/publish-public.sh` now also accepts a checkout of the green branch, when that commit is on main and has all six CI passes, so a snapshot can be made while other machines keep landing.

## Approving a settings card leaves a line in the thread

- When you approve a settings card, the thread now keeps a line saying what changed and how to undo it. Asking your agent to turn the thread fence off now does it directly.

## Wrong pairing codes no longer cancel your pending links

- A stranger can no longer cancel your pending pairing links by guessing codes; repeated wrong tries now only lock out that network for ten minutes.

## Sign-out hangs up a live call, and uploads are checked against what you sent

- Signing out, or having this device revoked, now ends a voice call in progress: the microphone and the call connection close.
- A file you send is checked after it uploads: if the server reports a different hash or size than the file you chose, the send fails with a clear message instead of going out.

## The downloadable app no longer carries the builder's user name

- A release build used to hold about 1,400 build paths (`/Users/<name>/...`) in its binary. Release builds now map the checkout and home folder to neutral names and leave out the linker's debug map, and `release-app.sh` refuses to notarize any app whose Mach-O files still hold a home-folder or checkout path (`scripts/path-leak-check.sh`; test: `scripts/path-leak-test.sh`).

## A thread can sit under another thread that works in the same folder

- You can now put a thread under another one even when both work in the same folder (or the thread has no folder of its own): drag it, or pick it under "Under" in its settings. Before, this was refused with "a sub-thread's folder must be inside its parent's folder". The thread now runs in its parent's folder and follows it when it moves. You see one warning, "this thread and its parent work in the same folder; they can edit the same files". It needs the Talos app on your Mac updated (or the Linux supervisor); on an older one the old refusal stays.
- The parent and its sub-threads that share its folder may run side by side, which no other two threads in one folder may. The sub-thread uses its parent's instructions, so its own Instructions editor is off.

## Passwords in always-allowed commands are no longer kept

- The record of always-allowed commands (and the line in your thread) now hides a password or key a command carries: `curl -u user:pass`, `?api_key=...` or `?token=...` in a link, `--password`, a `X-Api-Key` header. The same cleanup now covers bug reports and logs.
- With the thread fence off, a thread's own session can read bug reports (`talos-app errors list` / `show`) in full, as the main session does.

## Always-allowed actions no longer buzz your phone

- A git push to main is now its own kind, "pushing code", no longer lumped in with deploys. An "Always allow deploys" you already set still covers pushes; allowing pushing code on its own does not cover deploys.
- Anything you always allow still shows in the thread, but quietly: no notification. Passes within 10 minutes in one thread fold into one line with a count ("Also always allowed in the last 10 minutes: 2 pushes and 1 deploy"). The first one in each stretch still gets its own quiet line, the counted line names what ran, and every pass is still recorded one by one on your Mac. Cards you had to approve before are still cards.

## A thread with its own folder can sit under another thread

- You can now put a thread that has its own session and its own folder under another thread, even when its folder is outside the parent's folder (your Talos code thread under the agent thread, say). Talos tells you once that it keeps its own folder, so it does not get the parent's instructions; the parent's privacy rules (files it may not read or send) still apply to it. The folder has to exist already; a missing one is refused, and so is the parent's own folder. A thread's own session now also lists its sub-threads when it looks at the thread list.

## The live bridge checkout stays on its deployed commit

- The clone the Mac's bridge runs from can be marked live (`scripts/live-checkout.sh mark`). In that clone a checkout or pull that moves HEAD off the marked commit is put straight back and refused with a plain line (`.githooks/live-guard.sh`, run by post-checkout and post-merge). `scripts/live-checkout.sh deploy <sha>` is the one way to move it: detached, dependencies installed, marker updated. Worktrees never carry the marker. `git reset` runs no hook and is not covered. Test: `scripts/live-guard-test.sh`.

## Fewer "disconnected" flashes

- Your server now restarts only when a change touches the server or the app it serves. Before, every change to Talos restarted it, more than 80 times a day, and each restart showed the app as disconnected for a moment. The server now also notes in its log when it stops, so each restart's real gap can be measured.
- When the server does restart, the app and your computer reconnect within about a second instead of waiting out a growing delay.

## No more flashing "offline" on short drops

- A short drop of the connection (to your server, or your Mac going away for a moment) no longer flashes a banner. Talos says so only once the connection has been down for 30 seconds. Messages you send meanwhile wait and go out when it is back, as before.

## Run: one tap for any plain script, and Run again

- **Run** on a script your agent posts now takes one tap for any plain script, however long. A script with look-alike or other unusual characters still asks twice.
- Once a Run has gone, the button says **Run again**: a fresh tap runs the same script again. A tap that is resent or replayed still runs only once.

## A new install also fetches the reranker model

- A new install now downloads the reranker model (about 571 MB) along with semantic memory search, so `--rerank` is ready when you want it. A computer with under 3 GiB of memory skips it with one line saying how to add it later. `--no-reranker` skips it. Searches still rerank only when asked. If the download fails the install still finishes, and `talos-app doctor` shows the memory search row as a warning with the command to try again.

## A thread's own session is pointed at the notes you mention

- When your message to a thread names a person, project or company you have a note about, that thread's own session is given a pointer to the note (its title, one line and the start of it) and can read it before answering, within the folders Memory already shows and nothing else. Settings, Developer, "Notes that may matter" turns it off.

## The weekly wiki check and the weekly snapshot cost nothing, and are on from the start

- The weekly wiki check and the weekly snapshot are now plain commands instead of Claude runs, so they use none of your plan. A new agent with the scheduler has both on from the start. The morning brief, the state sweep and the nightly memory run still use Claude, so they stay off until you turn them on. Jobs you already have are left as they are.

## Clio, and the Clio graph

- Talos's memory system is called **Clio**. The Memory screen now reads "Clio, your agent's memory"; the tab is still Memory.
- **Graph** on Clio opens your notes in 3D, each a dot coloured by its folder and sized by how linked it is, with the links between them. Drag to turn it, scroll to zoom, choose a note to see what it links to and open it. Find a note narrows it to the matches and their neighbours; the folder buttons hide a folder. It turns slowly on its own (not with reduced motion). With a very large memory it shows the most recently changed 2,000 notes and says so.

## Talos needs Bun 1.4.4 or newer

- `./install.sh`, `apps/bridge/scripts/install.sh` and `talos-app doctor` now ask for Bun 1.4.4 or newer (it was 1.3.11),
  and say how to upgrade: `bun upgrade` on macOS or Linux, or download the newest Talos Setup and open it on Windows.
- `talos-app update` stops before you restart the agent if the new code needs a newer Bun than yours. A bridge started on an
  older Bun keeps running, files a problem report and says how to upgrade.

## Background jobs run on Linux and the Windows PC

- With Chronos's background timer running (its Linux installer now starts it), jobs that run by themselves, and command jobs like the memory index refresh, run on Linux and on the Windows PC too, each card saying it runs unattended with full permissions. A job limited to the tools it lists still runs only on a Mac for now. Schedules says which jobs can't run on this computer and why.

## Pick Memory's folders in Settings

- **Settings, Memory folders** lists the folders in your agent folder, with how many notes each holds. Tick the ones Notes in Memory should show and tap Save; Memory turns on with them. Before, this was only possible in a terminal at the Mac. Untick them all to turn Notes off. If your Mac is offline, it says nothing was saved.

## Library: your pages and files in one place

- **Library** replaces Files and Pages: one list, newest first, of the pages your agent published and the files sent in Talos, in every thread. It opens on what your agent sent; the switch at the top shows what you sent. Pages are marked and open full screen. Filters: All, Pages or Files (with Docs, Audio and Images under Files).
- With your Mac offline, the pages still list; the files come back when it is online.

## A new agent's memory is searchable by meaning, and browsable from the phone, from the start

- A new install now sets up semantic memory search by itself, so the agent finds a note that says the same thing in other words. On a computer with less than 15 GB of memory it uses the smaller model. `--no-memory-search` skips it. If the setup fails (no internet, no Python 3.10), search still works by words, and `talos-app doctor` (on Windows, **Check Talos**) says so with the one command that sets it up.
- The phone's memory browser is set up at install too: your memory and wiki folders, with no questions. An agent you already have is not changed, and a memory browser you set up yourself is never replaced.

## Your agent can set itself a wake-up

- An agent that has to wait (for a build, a reply, a time of day) can now set a one-shot wake-up with a note to itself, then rest. Its thread's session can be parked meanwhile and use nothing; at the time it starts again and picks up where the note says.
- The wake-ups waiting for a session show in its Session panel, with the time, the note and a Cancel button.
- The note is your agent's own words, never yours: it approves nothing.

## Files: what your agent sent, and what you sent, one tap apart

- **Files** opens on the files your agent sent you. A switch at the top shows the files you sent instead. The old From menu is gone. Filters stay as they are when you switch.

## The thread follows new text, and the keyboard goes down after Send on a phone

- When a reply comes in or grows as it streams, the thread follows it to the newest line, on the phone, the iPhone app and a computer. Scrolled up to read? You stay put, and the down arrow counts what came. Your own message always takes you to the bottom.
- On a phone, the keyboard goes down after you tap Send, so you see the whole thread while the reply comes in.

## The prebuilt Mac app installs on a clean Mac with no questions

- `install.sh --from-release` no longer needs Node on a Mac that has no relay set yet, and never fails an install because Node is missing.
- After every one of its checks passes (the sha256 you gave, notarized by Apple, signed by the team you gave), it removes the download flag from the installed Talos, so macOS opens it from Applications without asking and without running it from a temporary copy. It says in one line what it checked.
- A Talos that is running from such a temporary copy anyway does not try to update, and says once how to fix it: move it to Applications and reopen it.

## A thread's session is no longer put to sleep while its background work runs

- A thread with its own session is no longer parked for being idle while something it started is still running in the background (a long command, a wait it set for itself). It parks once that work ends. When the session limit forces one to stop anyway, Talos stops one with nothing running first; if every session has work running, the thread that loses it gets one line saying how many tasks were running and the first one's command.
- Every time a thread's session is parked, the Mac app's log says why, how long it had been idle and how much background work was running.
- A message another agent sends with Claude Code's own messaging does not wake a parked thread session; a Talos hand-off does. To wait a long time, a thread session should use a Talos schedule, not a timer of its own.

## Report a bug opens at once, and you can add your own picture

- **Report a bug** now opens the moment you tap it, with "Getting the screen…" while the picture of the screen is taken behind it. It used to wait two or three seconds first. Taps while it opens do nothing more.
- **Add a picture**: choose a screenshot from your photo library or a file, or paste one, if the picture of the screen is missing or you want a different one. You can mark it up the same way.

## A thread's agent comes back after you sign in

## A Developer switch for the thread fence

- A new developer setting, **Thread fence**. On (the default), a thread's own agent and its helpers can't read the Talos home. Turn it off and they get the same access your main agent has, from each thread's next start: ask your agent and tap the card it shows you; a Developer page in Settings follows. You get one line in your main thread whenever it changes. A lead thread still can't read your personal vault or your keys.
- You can ask your agent to change how long a thread's own session stays idle before it is parked (5 to 720 minutes).

## Files: what your agent sent, and what you sent, one tap apart

- A thread whose own agent started before you signed in to Claude, and stopped at the sign-in screen, now starts again with your next message once you have signed in. It used to stay stopped until it was restarted by hand.

## `talos-app errors` reads more plainly

- A bug report from someone else's install now says `from another install` instead of `(external)`, and `errors list` and `errors show` give your local time beside the UTC time.

## Your main agent and thread agents can hand off more work

- Your main agent and a thread's own agent can now hand each other up to 20 short tasks or results a day each way, up from 5. Each thread still has at most 3 tasks open at once.

## Fewer "no" answers from your agent's settings changes

- Your agent no longer refuses to make a 21st thread, or a seventh settings change in an hour. It goes ahead and is told to check with you that you want it. The limit of 40 threads in all still holds.

## A thread's own agent can check on Talos

- A thread with its own agent can now run `talos-app status`, `doctor` and `logs` to see how things are running. `logs` shows it only the lines about its own thread.

## Your agent can't approve its own "ask me first" actions

- When one of your "ask me first" rules stops your agent (a push to main, a deploy, a publish, a message sent through a connected account), it can now ask you on your phone: an "Allow once" card shows the exact command, and only your tap lets that one command through, once. It no longer counts your words in chat, and nothing your agent writes or runs can approve it for you. Deploys, publishing and sends offer "Always allow" too, the same as on your agent's own cards.

## Bug reports wait for your computer to catch up

- A bug report sent to you while Talos on your computer is too old to take it is no longer deleted after a week: it waits up to 30 days, with its screenshot. After 5 days you get one line in your main thread saying reports are waiting for a newer Talos.

## Saving on the iPhone app survives a trip to the background

- When the iPhone app goes to the background just as it saves something (a draft being cleared after a send, a message waiting to go), the save now waits and finishes when you come back, instead of failing with "Attempt to delete range from database without an in-progress transaction". A newer save made meanwhile always wins over the one that waited.

## Bug reports from beta users can reach the Talos team

- A relay set up for a beta user can send her bug reports, with the marked-up screenshot, to the Talos team's relay, which files each one on the team's Mac. `talos-app errors list` shows them as `install:<name> (external)`, apart from your own problems. It is off unless both relays are set up for it; nothing changes for anyone else.

## The bug reporter says truthfully where a report goes

- The "Goes to" line in Report a bug, on a computer and now on a phone too, says what your relay really does with a report: it stays on your relay, or your relay passes it on to the Talos team or to the webhook address you set. It used to name an inbox that did not exist.

## Report a bug from any screen

- **Report a bug** is now one tap from every screen: a slot in the phone's bottom bar, a row at the foot of the computer's sidebar, and in a thread on a phone a small button in the corner above the message box. It never sits over a message or a control. One tap opens the reporter with a picture of the screen behind (the button itself is left out of it).

## No more Face ID approvals, and "Always allow" on cards

- Nothing asks for Face ID or your passkey any more except signing in. A tap approves every card and setting, risky ones included; a risky card is still approved in the app, not from a notification: Approve on a notification opens the card with its button ready. Revoking a device still asks you to confirm first. You stay signed in for up to 90 days of not using the app.
- A card that sends something outside (an email, a message, a deploy, publishing, a purchase) now offers three buttons: the action itself ("Send"), "Always allow emails" (or deploys, and so on), and Deny. Once a kind is always allowed, your agent does it without a card and puts one line in the thread saying what it did, with a notification even in quiet hours that opens that thread.
- Settings → Account → **Always allowed** lists what is always allowed, with the day you added each, Remove and Remove all. You can also tell your agent "always allow emails" or "stop always allowing emails".

## An open app picks up a new version by itself

- The app now notices a new version within about a minute while it stays open, also in the iPhone app (it used to need a relaunch), and reloads by itself at a quiet moment: after half a minute without a touch, and never while you are typing, recording or dictating a voice note, in a dialog, on a call or in Settings. Until then it shows "A new version of Talos is ready" with a Reload button.

## Ask your agent to change a setting, and it's done

- Your agent can also run the Talos commands you ask it to that used to need you at a terminal: updating, rolling back or restoring the agent kit (signed releases only), stopping and starting Main, connecting a folder, and scanning for MCP apps. These stay yours at a terminal: approving a device, listing or revoking devices, replacing the bridge key, turning trust mode on, and removing the guards (your agent can install them, never remove them). If you stopped Main yourself, your agent starts it again only when you ask it to.
- Ask your agent to change a Talos setting, in your own words, and it makes the change and tells you right away what changed and how to undo it. No card to approve. This covers your agent's name and voices, threads, notifications, quiet hours, the theme, how long attachments are kept, the memory browser, the work section's wording and thread sessions. It also covers starting a thread's session fresh or parking it, resetting the theme, and setting up memory or a thread lead. Who you are and what is connected (devices, keys, trust mode, the work systems themselves) stay yours to change in Settings.
- Your words count for two hours in the thread you said them in, unless something was shared into that thread since. A change that affects which alerts reach you (notifications, quiet hours, a thread's alerts) is pushed to you even in quiet hours.
- **Lock Talos settings** in Settings stops all of this: with it on, your agent only proposes, and you approve each change on a card. Your agent can turn the lock on when you ask; only you can turn it off.

## Scheduled jobs on Linux and the Windows PC

- Chronos, the scheduler, now installs on Linux, and on the Windows PC Setup installs it and sets it up for Talos. Jobs that run in a Talos thread can be scheduled there. Jobs that run by themselves in the background need a timer that isn't on Linux or the Windows PC yet, so Talos asks you to run them in a thread instead.
- On Linux and the Windows PC, the scheduler's health now warns about a job that is set to run by itself in the background, which can't run there yet, and names it. Setting it to run in a Talos thread with full permissions fixes it.

## On a phone the message box has a row of its own

- On a phone (or any narrow column) the box you type in now spans the whole width, with the plus, voice and send buttons in a row beneath it, so a long message is easier to read and edit. A wide window keeps the one row.

## A Mac can install a prebuilt Talos instead of building it

- `apps/desktop/scripts/install.sh --from-release <address> --sha256 <sha256> --team <team id>` installs a Talos that was built, signed and notarized elsewhere: no Swift, no build and no signing certificate on that Mac. It installs nothing unless the file's sha256, its signature, Apple's notarization and the publisher's team all check out, and says which one failed.
- Installing a Talos signed by someone else than the one installed now stops and explains why: macOS would keep Screen Recording and Accessibility on the old signature. `--new-identity` installs it and says how to grant them again.
- A prebuilt Talos asks you once, on a card, before it runs scripts from the clone the installer recorded, and refuses a recorded clone inside your agent, thread or temp folders.
- After Talos's signer changes, the development-channel card is answered once instead of at every start.
- Setup → Permissions: when you pressed Grant for Screen Recording and macOS still says no after Talos reopened, it now tells you how to remove the old Talos entry in System Settings and grant again.
- Building the Mac app with no signing certificate now stops and says how to make one, instead of quietly building an app that macOS forgets after every rebuild.

## On the Windows PC, a session that needs you opens from the tray

- Where Talos used to say a thread's session can't be opened on a Windows PC yet, it now tells you how: click the Talos icon by the clock, choose Open a thread's session..., and pick the thread.

## The rest of Talos's sentences follow your computer too

- Sentences Talos missed the first time now say "your computer" on Linux too: "Apps are turned off", a reset message history, the relay connection lost and back, a version mismatch, attachments that could not be saved, undo, search, settings cards and the checks a heartbeat runs. On a Mac they read as before.
- On the Windows PC every sentence says "your PC" or "this PC", as the app does.
- `talos-app update` on Linux ends by telling you to restart the supervisor so it runs the new code, instead of building a Mac app.

## The app speaks of your PC or your computer, not your Mac, when Talos runs elsewhere

- On a Windows PC or a Linux computer, the phone and web app now name your PC or your computer instead of "your Mac" on the screens you meet first: pairing and sign-in, Health and its offline banners, the agents list, upload errors, approval and dialog cards, schedule cards and the Schedules tab, and thread-session status. Where a step names a command or a menu, it gives that computer's own (the Talos icon by the clock on a PC; `talos-app` commands on Linux), and where there is no way yet it says so. On a Mac every sentence reads as before.
- The enroll page now tells a Mac owner the Mac's real way to pair a phone, `talos-app enroll` in Terminal; it used to point at a menu item the Mac does not have.

## Talos on Linux and on a Windows PC speaks of your computer, not a Mac

- On a Linux computer or the Windows PC, Talos no longer tells you to do things "at the Mac". Approval and dialog cards, a thread's status, the Restart and fresh-conversation buttons, file and message errors, clock warnings and read-aloud now say "your computer", and on Linux they name the command to run there. On a Mac every sentence is the same as before.
- On the Windows PC, which has no terminal, Talos never tells you to run a command. It points at the Talos icon by the clock (for example "Sign in to Claude…" or "Open the log folder"), or says plainly that something can't be done on a Windows PC yet, such as opening a thread's session or setting up MCP apps.
- With no scheduler installed, Linux and the Windows PC say "Scheduled jobs aren't available on Linux yet" (or "on a Windows PC") instead of offering a Mac-only install.
- When a session hits its usage limit, the step under "waiting on" now says where to press Esc on your own computer.
- The first time you open a session on tmux 3.4 (Ubuntu 24.04, and the Windows PC), you now see the session and its question, not a screen of tmux errors that swallowed what you typed.

## An approval with no summary says so

- When Claude asks to run something without describing it, the approval card now says "No description given" under Claude's summary instead of an empty heading.

## Logging out of an app removes every leftover piece of its sign-in

- `talos-app apps logout` (and deleting a stored value) now looks through the Keychain for every piece of that sign-in, not only the ones the current index names. Pieces left by an earlier failed save, a failed delete, or two writers at once are removed too, and only pieces of that one sign-in. It only looks in your default keychain and gives up after 10 seconds. If the Keychain cannot be listed in time or a piece cannot be removed, logout says so and files a problem report.
- A failed save now files one problem report, not several. A save where the Mac's `security` tool reported an error but the value was stored anyway counts as saved and files nothing.

## The Mac checks that a phone restart is yours

- The phone's Restart agent now reaches the Mac with your own signature on it, and the Mac checks it against your paired
  phones before restarting as you asked. A restart request without one (a session's `restart_main`, or anything else that
  writes the request file) is checked first: the Mac restarts only if Main would come back by itself, and tells your phone
  why when it does not. A request that claims to be yours and does not verify is refused, and your phone is told.
- Until the bridge restarts after this update, your phone's Restart is treated like a session's: if the Mac would not
  restart Main by itself, your phone says why and asks you to restart Main from the Mac's menu once.

## Add files to a thread's folder

- The Files pane has an Upload button: the file goes into the folder of the file you are looking at, or the thread's folder. On a wide
  screen you can also drop a file on a folder in the tree. The phone's Files sheet has Upload too.
- Nothing on your Mac is overwritten: if the name is taken, the new file gets "name (2)" and the pane says so. Hidden files and the
  instruction files (AGENTS.md, CLAUDE.md) can't be uploaded; instructions are edited in thread settings. Up to 50 MB a file.

## A thread's instructions in its settings

- A thread with its own session and folder has an Instructions section in its settings: Edit AGENTS.md opens the file from that
  folder, and Save writes it back. The thread's next session reads it, beside CLAUDE.md.
- If the file changed on your Mac since you opened it (the agent may keep its own instructions), Save says so and Reload shows the
  new text, so nothing is lost. A change made outside Settings shows as a diff against your last save, and the next session start
  says so once, as a quiet line in the thread.
- The shared agent folder is not editable here: a thread needs a folder of its own to have instructions of its own.

## Mac: your own shell in the Terminal pane

- The Mac app can lay your own login shell over the Terminal pane beside a thread. It starts in the folder of a thread that has
  its own session, and in the agent folder for every other thread, with your environment and nothing left over from a Claude
  Code or Talos session. `+` opens another tab. Hiding the pane keeps the shell running; closing the pane, or signing out in
  the Mac app, ends it.
- This is your shell, not the agent's terminal: it runs on its own pty, never in the agent's tmux session. The web app only
  tells the Mac app where the pane's slot is and which thread it belongs to. Nothing in the web app, the relay or the bridge
  can type into the shell or read it. The pane appears once the web app's pane column ships; until then nothing changes on
  screen. [`docs/TERMINAL-PANE.md`](docs/TERMINAL-PANE.md) has the contract.

## CI: each job skips on its own last pass

- A job is skipped when none of its own inputs changed since that job last passed, whatever the rest of main shows. Before, one
  red job anywhere on main made every job run on the next push. A skipped job posts `skipped: no <job> inputs changed since
  <sha>`, naming the commit where it last passed; `ci-runner.sh verdict` still counts those (never for `check`) as no failure and
  lists them apart. A job that failed, or is still running, on the nearest commit with a result for it runs. A test that passed
  only on its retry counts as a pass here too. `--full` (every manual run and the nightly) still skips nothing.

## Mac: thread sessions held to what the main session really has, and to their settings as they are now

- A thread can no longer list an MCP server you switched off for the agent folder (`/mcp`), or one from the agent folder's own
  `.mcp.json` that you never approved. Those are not servers the main session can use, so they are over a thread's ceiling.
- Only the global config file Claude Code itself reads counts: `.claude.json` in `CLAUDE_CONFIG_DIR`, else `~/.claude.json`. A
  leftover `~/.claude/.claude.json` no longer defines or approves a server.
- When a thread's MCP list is taken away, its next start removes the generated config file from the earlier starts, which held
  the listed servers' credentials. A thread that no longer has its own session loses that file too.
- A thread session's shell is told not to run `talos-app post` (a best-effort rule: it matches the command's text).
- A `session_opts` value that cannot be read (a folder that is not a path, a whole value that is not an object) no longer
  restarts a running session into the agent folder, where its conversation is not. If a restart is due anyway (the MCP list was
  narrowed), the start fails naming the field, and the conversation is kept for when the config is fixed.
- A session started by an older build is restarted when its folder changes, as newer ones are.
- One entry in `config.threads` that is not a thread no longer makes the Mac ignore the whole file and keep every session on the
  last list it could read. The entry is left out, the rest is read, and the default thread gets one line naming the entry by its
  position. If the entry was a thread with its own session, that session is parked; its conversation is kept until the file reads
  whole again.
- A running sub-thread whose parent was archived or removed, or whose folder is no longer inside its parent's after the parent
  moved, is parked after its turn (after the same 30 seconds a settings change waits). Its next start is refused with the reason.
  A parent folder that cannot be found for a moment stops nothing.
- No thread session starts while the main session runs in a mode that narrows it and that a thread session cannot be held to:
  restricted mode (`--restricted`, `CLAUDE_CODE_RESTRICTED`), `CLAUDE_CODE_RESTRICT_PERSONAL_CONFIG`, safe mode (`--safe-mode`,
  `CLAUDE_CODE_SAFE_MODE`) or bare mode (`--bare`, `CLAUDE_CODE_SIMPLE`), set in the main session's arguments or in
  `desktop.json`'s `env`. The thread gets one line naming the mode and saying how to get its own session back. A thread session
  that is already running when the main session goes into one of these modes is parked after its turn. After the Mac app is
  reopened onto a main session that was started with other settings than `desktop.json` has now, and whose environment macOS
  will not show, thread sessions wait until the main session is restarted: the Mac cannot tell which mode it runs in.

## Mac: thread sessions' prompts, dialog cards, stops and scrolled-back panes, hardened

- The line a thread gets when its session (or the main session) stops at a prompt no longer quotes the question from the screen. It
  names the kind of prompt only ("a 'Bash command' prompt"). The question is text an agent or a file in a repository can write, and
  the line is read as Talos speaking. You read the question itself in Terminals.
- A tap on a dialog card is never pressed onto a dialog that replaced the one the card showed. Once the Mac has seen the screen
  change under a card, a tap or a popup click for it presses nothing ("the screen changed") and a new card follows for what is
  there now. The same after the Mac app is reopened (and after the Linux supervisor restarts): the dialog it finds gets a new
  card, and the card from before applies to nothing. A trust or MCP dialog whose folder or server name the Mac cannot read in full gets the thread's line straight away
  and no card.
- A thread session that was stopping when the Mac app went away no longer waits for its turn to end with no limit after the app
  comes back. Ten minutes after the stop was asked for (and never less than two minutes after the app is back), the turn is ended
  and the thread gets one line saying so. The conversation is kept.
- A message for a thread whose pane you have scrolled back is no longer held in silence: the thread gets one line, and shows as
  Needs you, until you return to the prompt. If the message has gone to the main session meanwhile, the line telling the session
  about it is dropped, not typed later.
- A scroll at exactly the wrong moment can no longer make Talos's line land in tmux's copy mode as commands.
- A very large number printed next to the words "automatically block" in a session's pane can no longer end the Mac app.

## Mac: a tap on Main's development-channels card is used once, however it is copied

- The card that asks you to allow Talos's development channel now refuses a copy of a tap it has already acted on, even a copy whose
  signature is written a different way. Before, such a copy could press the dialog after a first tap that pressed nothing. The taps it
  has acted on are also kept on disk, as for thread sessions' dialog cards.

## Mac: a tap on a thread session's dialog card is used once, across a relaunch too

- When a tap on a dialog card (trust this folder, allow an MCP server) pressed nothing, for example because you were typing in that
  session's pane, a copy of the same tap could press the dialog after the Mac app was reopened. The Mac now keeps the taps it has
  acted on in the thread's folder, so each one is used once, whatever happened to it.

## Mac: thread sessions start, stop and quit more reliably

- A thread's own session that was still running after the app went away at the wrong moment is now taken back at launch, or
  stopped and started again by the next message. Before, it ran on unseen, the thread showed Parked, and every Start, Restart
  and Start fresh failed with "already running".
- The limit on how many thread sessions run at once no longer stops one that is waiting on you: a question or dialog on its
  screen, text you typed into its input box, or a message on its way to it. Another quiet session is stopped instead, or the
  new one waits for a free slot.
- Only real crashes count toward "crashed 5 times": not a start that failed, not a session that ended on its way to a stop you
  asked for, and not a start that tmux never made (that now says so).
- A message that waited for the Mac app longer than any message waits for a thread's session (the app was closed
  meanwhile, say overnight) no longer starts that session when the app opens: the main session already has it.
- The line that tells a thread's session about a new message is no longer typed twice when its Enter was slow but did land.
- A thread whose `WORKER.md` starts with something like `-p` or `server:` now starts; before, it failed with a reason that
  did not point at the file.
- A thread switched back to the shared session, archived or deleted now leaves the session lists once its session has
  stopped, instead of staying there with a Resume that did nothing. Turning off thread sessions altogether forgets nothing.
- The Terminals window no longer asks tmux from the main thread every 1.5 seconds while the main session is stopped, so a
  slow tmux can no longer freeze the app there.

## The Mac now says when Main is up but nobody can reach it

- If Main's bridge is running but can't reach the relay for 3 minutes, the Mac shows a Needs you line and a banner, with the
  last close code. Before, the menu showed the bridge as live while your phone got nothing. The line clears when the bridge
  reconnects.
- If Main was given a message and has done nothing with it for 5 minutes, and its screen hasn't changed since, the Mac says
  "Main isn't picking up messages". Nothing is restarted; you look at the pane. The bridge's `status.json` now carries the time
  of the oldest such message (`unseen_oldest_at`), which the Linux supervisor reads too.
- When the bridge won't start because its `config.json` is damaged, the Needs you line now names that file, instead of
  Claude Code's vaguer "connection closed".
- The Mac's phone lines (Main crash-looping, a restart that gave up) now reach you even when `config.json` is damaged or names
  no default thread: the Mac signs and posts the line itself, to Inbox. Before, they were dropped.
- New sign-in alerts, and the "another Mac took over your bridge" alert, show their own words on the Mac instead of
  "New activity".

## Mac: one unreadable thread session record no longer wipes the others

- When the Mac app found one entry in `workers.json` it could not read (a hand edit, or a file from a newer build), it read
  none of them and the next save cleared every thread's saved session. Now it keeps every entry it can read, sets the
  unreadable one aside in the same file untouched, does not start that thread's own session, and says which thread in the
  menu. A `workers.json` it cannot read at all is never saved over; thread sessions wait until it is fixed or removed.

## Tighter limits on thread sessions, shares and cards

- A thread's own session can no longer send a file it was not allowed to by swapping a link while an earlier file uploads,
  and a sub-thread inside a lead's folder is held to that lead's protected folders.
- A share from a share link can no longer replace a message already in the Mac's history.
- When the agent reads a thread's history, a message can no longer be made to look like a separate message from you, and
  hand-offs and app text are labelled as what they are.
- A card for an app's request now shows all of its arguments, however long. Before, very long ones were cut off the card.
- The agent can no longer replace one of Talos's own cards (a permission, a prompt, a schedule or a settings change) with a
  card of its own.
- The full review, with what is still open, is kept with the maintainers' internal audits.

## Relay: three security fixes from an audit

- A browser notification address must now be a public https address. Before, a signed-in browser could give the relay any
  address, including one inside the relay's own network, and the relay would call it on every notification. An address like
  that is now refused, and one saved earlier is dropped the next time a notification is sent.
- The bug-report webhook uses the same list of addresses it must not call as the rest of Talos. Its own shorter list missed
  some IPv6 forms of inward addresses.
- A stranger who connects to the Mac's door on the relay and is turned away is no longer listened to. Before, the relay kept
  reading what such a connection sent for up to 30 seconds after refusing it.
- The full list, with what is still open, is kept with the maintainers' internal audits.

## Mac: a phone answer to Main's warning starts it once

- Answering Main's development-channel warning from your phone still starts that launch, but no longer remembers it: the next
  start of the same changed launch asks again. Only a click on the Talos popup at your Mac remembers it, because the phone's
  answer arrives through files a program running as you could also write.

## Messages that went missing without a word

- After a long time away, a new message arriving while the app was still catching up could make it skip everything it had
  not fetched yet, for good, if the connection dropped at that moment. The app now only counts what it has in one
  unbroken run, so the next connection carries on from the right place.
- A message your Mac refuses after the relay accepted it (the thread was removed, or the phone's clock is far off) no
  longer stays marked "sent". On every device it now reads "This message did not reach your agent", with a line under it
  giving the Mac's reason. If the Mac's refusal is lost because the link dropped, it is given again at the next
  connection.
- The Mac no longer throws away a reply or a card update that waited more than a day to reach the relay (a closed lid
  counted). Replies and cards are now kept until they are delivered. If the relay refuses one for good, the thread it was
  for says which reply or card it was, and the agent is told there too. Other queued items are kept for a week instead
  of a day. A reply or card the relay never answers at all is given up on, by name, after a month of trying.
- Scrolling back through a thread that your Mac serves (older than a week, or a quiet thread on a new device) could skip
  card rows and the occasional reply. Every row now appears, once.
- If the relay accepted a connection from the Mac and then went silent, the Mac waited on it indefinitely. It now gives
  up after 20 seconds, says so in `bridge.log`, and tries again.

## App: larger text, keyboard and screen reader fixes

- With a larger text size on a phone, the buttons at the top of Threads and Schedules ("Mark all read", "Edit", "Pause all",
  "New") could be pushed off the screen. They now move to a row of their own under the title when they do not fit. The
  Session tabs in Settings wrap the same way.
- A table too wide for the screen, in a message or a Markdown file, can now be reached with Tab and scrolled with the arrow
  keys.
- The menus on a message, on a thread row, on a scheduled job and on the attach button are now announced by name to a screen
  reader.
- Closing a thread's settings, or the new-thread sheet, with Esc puts focus back on the button that opened it.

## For contributors: a sandbox to break

- `pnpm sandbox up` starts a second, throwaway Talos on this machine: its own relay on 127.0.0.1, its own Talos home, its own
  tmux server and an enrolled test phone. It never touches the Talos you use. `pnpm sandbox drive <id> <action>` then acts
  as its owner (send a message and read the reply, manage threads, answer cards, change settings) and as the troublemaker
  (take the relay down, freeze or kill the bridge, kill the agent, damage a file), with JSON in and out, so an agent can
  hunt for bugs on its own. `pnpm sandbox down <id>` stops everything it started and removes it. The agent is a scripted
  stand-in by default; `--real-claude` uses your own Claude Code with `--model haiku`. See `docs/SANDBOX.md`.

## Mac: the main agent's watcher keeps time with the window closed

- Without tmux, and with the Talos window closed, macOS could put the menu-bar app to sleep (App Nap) and hold back the
  timer that watches the main agent: its start and stop deadlines, the Enter for the development-channels warning and the
  "needs you" warnings could all run late. The main agent's watcher now keeps the app out of App Nap itself while the main
  agent is running (the Mac may still sleep), and lets go when it stops or you quit. With tmux, the thread sessions' watcher
  already did this for the whole app.
- The "a dialog needs you" warning now waits a full minute of real quiet by the Mac's own steady clock, so changing the
  Mac's clock can no longer raise it early or hold it off.

## Mac: a thread session nobody typed in starts again after a crash

- A thread's own session that nobody has typed in yet has no saved conversation (Claude Code writes one only after the first
  message or an `/exit`). When it crashed, or was parked, the next start tried to resume it, Claude Code refused ("No
  conversation found") and the thread showed "can't be resumed" until you chose Start fresh. It is now started again as the
  same session, the rule Main already has. The saved conversation is looked for in the session's own Claude Code config folder,
  under any folder name.
- If Claude Code says the session is already in use, it is resumed instead, straight away, and that session keeps being
  resumed for as long as the app runs. A conversation file that holds only an `/exit` cannot be resumed either: the thread gets
  a new conversation, once, and the old id is kept in `previous_ids`. Neither of these counts as a crash. A real conversation
  that cannot be resumed still stops and waits for Start fresh.
- Only a session that never had a message is started again this way. A thread session a message was typed into, or a Main
  whose conversation file the app has seen, that later has no file (deleted, or Claude Code's config folder changed) is resumed
  as before and stops with "can't be resumed", instead of coming back empty under the same id with no notice. Main had this
  hole since the rule landed.

## Mac: thread sessions no longer start with a bare PATH after a slow login shell

- The Mac app read your login shell's environment for thread sessions once, as it opened. If that read timed out, every
  thread session for the rest of that run started with the app's own bare `PATH`, could not find `claude`, and stopped at
  once with nothing in the log. The environment is now built at each start, as the main agent's is: the login shell's, with
  `desktop.json` `env` on top (thread sessions did not get `desktop.json` `env` before, so a pinned `PATH` or
  `CLAUDE_CONFIG_DIR` now reaches them too).
- The login shell is read in the background, the last read that worked is kept, and a failed read is tried again. The app
  no longer waits on it while opening (that could hold the window for several seconds).
- When the login shell cannot be read the log says `workers login_env_unreadable` and where `PATH` came from.
- If it has never been read and `claude` is not on the `PATH` in use, a thread session waits for it instead of starting and
  stopping at once; the log says `worker_start_held`.

## Mac: the Talos popup ignores clicks that programs post

- Main's development-channel popup now takes only a click from your mouse or trackpad. A click posted by another program
  (cliclick, a computer-use tool) does nothing, as a scripted press already did. A click through Screen Sharing, Universal
  Control, Sidecar, Voice or Switch Control, or a tool that remaps mouse buttons may do nothing either; press Enter in the pane
  instead (it lets that one start through but is not remembered).
- The docs now say plainly that the seal on your confirmed start command stops edits to `desktop.json`, but not a program
  running as you that sets out to forge it: it can overwrite the Keychain key with Apple's `security` tool.

## Mac: the agent's settings stay out of tmux and out of the process list

- The Mac app used to hand the agent's environment variables to tmux as arguments, where any program on the Mac could see
  them for a moment in the process list, and the first start also left them in the shared tmux server's own environment.
  Each start of the main agent or a thread's session now writes its variables to a private file that only you can read,
  which tmux runs and which deletes itself at once. Nothing is set on the tmux server any more.
- An agent path with spaces, quotes, `$` or a backtick now runs as written, even with no arguments.
- A variable name the shell can't use (such as `MY-VAR`), in `desktop.json` `env` or in your login shell's environment, now
  stops the start with a message, instead of being passed on.
- The main agent no longer sees tmux's own `TMUX` and `TMUX_PANE` variables, as thread sessions already did.

## Mac: thread sessions no longer go unavailable while the app keeps running

- The Mac app could stop updating the heartbeat the bridge reads for thread sessions while the app itself stayed open, so every
  thread session showed as unavailable until you quit and reopened the app. The app now keeps itself out of App Nap while it
  looks after thread sessions (before, that only happened while its window was signed in), so its once-a-second check is no
  longer held back when the window is closed.
- A watchdog now notices when that heartbeat is late. It writes a line to the app's log, files a problem you can see with
  `talos-app errors list` saying what the check was doing, and gets it going again where it safely can: a check that stopped
  running is started again, and a command that outlives its own time limit is stopped. It never starts a second check beside a
  running one.

## Settings saves: unreadable files are set aside, clears stick, resets reset

- If the Mac app's settings file (`desktop.json`) cannot be read, a save no longer overwrites it unseen: the file is moved to `desktop.json.unreadable-<date and time>` next to it, the newest three copies are kept, a new file is written, and the supervisor log says where the old one went. This is for a file that goes bad while the app is running; one that is already unreadable when the app opens is not saved over at all (see "Mac: Main stays up" below).
- Clearing a setting in the app now clears it even when the file held a value this version could not read and the setting falls back to a default.
- Archiving a thread whose own-session value this version cannot read no longer leaves that value live: it moves to an `_unreadable` note on the thread, which nothing reads.
- The log line for keeping an unreadable high-risk value now also appears when the value sits inside a larger kept setting (still the path only, never the value).
- Starting a new conversation in the Mac app resets the whole session record, so keys a newer version added there are dropped with it.

## iPhone: Approve from a notification signs only what the notification showed

- When you press Approve on a notification, the phone checks that the words on the screen (title, thread name and text) are
  the ones it read from the sealed message, and signs nothing otherwise. Before, a notification that never went through that
  step could show one card and approve another.
- A notification whose sealed message the phone cannot open now shows the plain phrase with no Reply or Approve button.
- The title is now part of what Approve signs. Approve from a notification on an older iPhone build is refused and says to
  open Talos; update the app.
- If your server answers the app with an error page (for example while it restarts), the app now shows its offline page with
  Try again, and tries again when you come back to it, instead of staying on the error.
- A message notification is no longer hidden because the app still thought you were looking at that thread after it reloaded
  or went to the background. When you come back to the thread, its notifications stay quiet again.

## Large sign-in tokens are saved in the Keychain instead of being lost

- A sign-in token or server setting bigger than about 3 KB (common for refresh bundles from MCP servers) could not be saved: the Mac's `security` tool cut the line and stored nothing. The bridge now splits such a value into several Keychain items behind a small index item, and puts it back together when it reads. Values that were saved before still read as they did.
- Every save is read back. If what is stored differs from what was written, the save fails with an error and a problem report, and the previous value stays whole. Before, a failed save of a large value looked like any other Keychain error.
- `talos-app apps logout` and replacing a value remove all of its pieces, and a failed delete now says so.

## A replaced bridge comes back by itself

- When a second bridge with the same key took over, the first one used to give up for good: your messages waited on the server ("Mac offline") while its replies still went out. It now keeps trying in the background, and takes its place again within a minute or two of the other one going away. It never takes the place back while the other bridge is connected, so two bridges never fight over it.
- The app says **Bridge superseded** (with what to do) while the older bridge is away, and shows **Another bridge connected** while two bridges share a key. The server also writes a warning to its log when it sees two bridges using one key.
- Messages you send while no bridge is connected wait on the server for up to 7 days and arrive in order, once each, when a bridge connects, also after the bridge process restarted. New tests check this.

## Sub-threads: a thread can sit under another

- A thread can now sit under one other thread, one level deep. In the sidebar and the phone menu a parent has a chevron that
  opens and closes its sub-threads; your choice is remembered on each device, and a closed parent's count includes its
  sub-threads' unread replies. On the phone's Threads list, sub-threads sit indented under their parent. A long thread name
  shows in full when you hover over it.
- A sub-thread uses its parent's folder, model, effort and MCP servers unless you set its own, and never gets an MCP server
  its parent doesn't have. Its own folder sits inside the parent's.
- A message in a sub-thread without a session of its own is answered by its parent's session, when that has one, and
  otherwise by the main session. Archiving a parent archives its sub-threads with it; when the agent proposes it, the card
  lists them.
- Sub-threads need the Talos app on your Mac to be updated first; until then nothing changes.
- A reply that was turned down (a thread session posting where it no longer may, or the relay refusing it) no longer stays in
  the Mac's history as if you had seen it.

## Linux and WSL: a running process is no longer mistaken for a new one

- Talos tells a process apart from a later one that reuses its number by when it started. On WSL, the start time `ps` shows
  for one process can jump by many seconds, so a running bridge, scheduled job or local CI run could look replaced: its lock
  was taken over, or it was treated as gone. On Linux, Talos now reads the start time from `/proc`, which never moves. Macs are
  unchanged.

## Mac: Main stays up, and says so when it cannot

- If the Mac app's settings file (`desktop.json`) is there but cannot be read (a typo, a value of the wrong kind), the app no
  longer treats it as "not set up": it starts nothing, saves no setting over the file, the menu says why, and one line goes to
  your default thread ("Talos can't read desktop.json; Main isn't started"). Fix the file or
  move it out of its folder, then quit and reopen Talos. Before, Main was started from the default settings in the default
  folder, and the next settings change wrote the defaults over what you had. The app writes `desktop.json` in one place only
  now, and that place refuses too; the one-time launch-trust step saves through it, and a failed save of it is logged instead of
  being dropped. So a file that was unreadable when the app opened is never moved aside and replaced by the app. (One that
  becomes unreadable while the app is running, when the app still holds your real settings, is set aside at the next save as
  described under "Settings saves" above, and so is the bridge's own settings file.)
- A restart after a crash that cannot launch (another session holds the channels, `claude` is not found, the agent folder is
  not there) is tried again with the usual waits, five tries in all, outside the crash loop's count (nothing crashed). If it
  still cannot start, the Mac stops where it used to stop at once, restores nothing, and posts one line to your default thread. Before, it stopped at the first try and told nobody.
- When Talos pressed Enter on the development-channels warning and the warning stayed, the warning is offered to you (the popup
  on the Mac, a line on your phone) and Main now waits there for your click. Before, Main was stopped 15 seconds later while
  the phone still said it was waiting. It is still stopped when the warning stays after your own click.
- A session that ran for a while and then crashed with "No session found with ID" somewhere on its screen is restarted like any
  crash. Only an exit within 30 seconds of the start counts as a conversation that cannot be resumed (the same on Linux).
- An agent that ends by itself with no error (exit code 0) is started again, but it is not a crash: it no longer counts toward
  the crash loop and never brings the automatic restore of the last good setup. It is started again after the shortest wait. If it
  keeps ending (more than ten times in an hour, the same rule as on Linux) the Mac leaves it stopped and tells your phone once.
- After three automatic Enters on crash restarts in an hour, the next restart still happens and its warning waits for you.
  Before, that was called a crash loop: Main was stopped and the last good setup was put back.
- A Main nobody has typed in yet has no saved conversation (Claude Code writes one only after the first message or an
  `/exit`). After a crash, or after quitting and reopening the app, it is now started again as the same session instead of being
  resumed. Before, the resume was refused ("No conversation found") and Main stopped with "The last conversation can't be resumed".
  The saved conversation is looked for in Main's own Claude Code config folder, under any folder name. If Claude Code says the
  session is already in use, it is resumed instead, once. A conversation file that holds only an `/exit` cannot be resumed
  either: Main gets a new conversation, once, and the old id is kept in `previous_ids`. The same rules as on Linux.
- Reopening the app while Main still sits on the development-channels warning no longer shows Main as running: the warning is
  offered on the popup again. The app never presses Enter by itself on a session it re-attached to.

## Linux: app sign-ins are kept in your keyring

- On Linux, the sign-ins and settings of MCP apps are kept in your desktop keyring (GNOME Keyring or KWallet), as they are in
  the Keychain on a Mac. Before, they could not be saved there at all.
- On a machine without a keyring (WSL with no desktop), they go in files that only you can read, in your Talos settings
  folder. That is weaker than a keyring: any program you run can read them. Talos refuses to keep them on a Windows drive
  (/mnt/c), where file permissions are not enforced.
- Once Talos has used your keyring, it keeps using it: if the keyring is not running or is locked, signing in to an app says
  so rather than saving to a file instead.

## Report a bug from the app

- **Command palette > Report a bug** (and a row in Help) takes a picture of the screen you are on, then opens a form on top of it. Mark the picture with a pen, arrow, box, text or Blur in amber, blue or white ink; Blur really pixelates what is under it in the picture that is sent. Say what went wrong, and optionally what you expected.
- On a computer the tools run down the left, the picture is in the middle and the words and the list of what is attached are on the right. Versions, this thread and screen, recent errors and the cleaned log lines are attached by default and each has its own tick box to leave it out; the last 5 messages of the thread are off until you tick them. "Preview everything that will be sent" shows the exact report.
- On a phone the form fills the screen: Cancel, the title and Send along the top (clear of the status bar), the whole picture, one row of tools (the phone draws in amber), "What went wrong?", and one row for what is attached. Its Preview opens the tick boxes for each part and the exact report.
- Send reads "Gathering details…" until your Mac has handed over its versions, errors and logs. If the Mac does not answer, or takes more than 10 seconds, Send turns on and the report says in its log field that it was sent without Mac details.
- Keys, tokens and your home folder are removed from the report, and nothing leaves until you press Send. If the screen picture cannot be taken, or your Mac is away, the form says so and the report can still be sent.

## The Mac app can run sub-threads

- A sub-thread's own session starts with the folder, model, effort and MCP list it sets, and takes what it does not set from its parent. Its MCP list is limited to its parent's: a server the parent's list lacks is left out, and a sub-thread whose parent is gone and that has no list of its own gets only the agent's own server.
- A sub-thread's session needs a folder of its own, strictly inside its parent's folder (links and `..` are resolved first), and its parent needs a folder too. If the folder does not exist yet, the Mac creates it. A sub-thread never shares its parent's folder; one without a folder of its own, or whose folder setting cannot be read, does not start and says why. Only one level of parent counts.
- The Mac now tells the bridge (in `workers.json`) that it can launch sub-threads.

## Linux: the bridge no longer stops when its hub socket appears, and a private vault stays private

- On Linux the bridge could stop right after it started: the folder watch on the Talos folder raised an error when the hub
  socket was created there, and nothing caught it. Every folder watch now ignores its own errors; the regular checks behind
  each watch still run.
- A history file that cannot be read is kept aside together with its -wal and -shm files on Linux too. Before, the check
  itself could delete those two files there.
- Sending a file whose name was replaced after it was opened sends the opened file on Linux, as on a Mac, instead of failing.
- `install.sh --with-vault` on Linux now leaves the vault folder readable by you only (mode 700). Before, unpacking the vault
  template reset it to readable by everyone.

## Thread sessions read AGENTS.md too

- A thread's own session, and the Claude Code the app opens by hand for a thread, now read a folder's `AGENTS.md` as well as its `CLAUDE.md`. Turning on a thread's list of allowed MCP servers never switches that built-in plugin off.
- The Mac app checks that a sub-thread's folder is inside its parent thread's folder (after resolving links and `..`) and refuses to start it otherwise.

## Saving settings no longer wipes what an older app does not know

- When the bridge or the Mac app saves your settings, it now keeps everything in the file that it does not understand: a setting added by a newer version, a value it cannot read, a newer work-system name in the enabled list. Only what the save changed is written, so going back to an older version and forward again loses nothing.
- If the settings file cannot be read at all (broken JSON, or a value this version rejects), a save is refused with a message and the file is left exactly as it is. Before, the save replaced it with the copy in memory.
- Settings that were removed on purpose (the permission step-up, the sessions view, the Telegram mirror and its chat id, the old per-thread worktree flag) are now dropped from the file on the next save, so an old version cannot switch them back on.
- Keeping an unreadable value in a high-risk setting is logged by its path only, never its value.

## First run without Terminal

- The Mac setup screen has a **Sign in to Claude** button: it runs `claude auth login` in a terminal of its own, shows the sign-in link (Open, Copy) and a box for the code if the page asks for one, waits for the sign-in to finish (up to 5 minutes, with Cancel and Try again, and a Terminal fallback in the errors) and shows already-signed-in as done. Only official claude.ai, claude.com and anthropic.com links are offered, a closed setup window never starts a second sign-in, and a result that a later check contradicts is dropped. It signs in Claude Code, not Talos.
- claude, bun and tmux show their version and path, and a missing one has a button: an official install page, or `brew install tmux` as you.
- **Start your agent** says done only when Main's Talos bridge is live, and shows the MCP-log reason when it is not.
- A **Rules for your agent** box (empty by default) saves your own plain-English rules as `.claude/rules/owner-rules.md` in the agent folder, apart from the rules Talos ships.
- Nothing about existing installs changes: `permission_relay` is on only for a new install, and stays as it was for one you already have.

## Your agent can run the app through approval cards

- The agent can now ask to rename a thread, change its topic, icon or alert level, switch a thread's own session on or off, archive a thread or make a new one, and to change the default thread, notifications on or off, thread names in notifications, driving mode, the model list and the thread-sessions switch. Each one is a card that shows the old and the new value; nothing is written until you tap Apply.
- Every setting now has a risk. In trust mode a low-risk change (a name, a topic, a time zone, a new thread) is applied at once after you asked; a high-risk one (the theme, the default thread, notifications on or off, thread sessions, archiving) is still a card every time. A few settings (the permission relay, trust mode, the memory browser, the live-voice persona, work systems) stay yours alone, whatever the mode.
- A thread with its own session can propose changes to its own thread only, never another thread or a global setting.
- Turning a thread's alerts off, or changing the default thread's alerts, is a high-risk change. A high-risk change is always a card, never applied directly; a tap on the card approves it. Archiving a thread that has its own session says the session goes back to shared, and a new thread's card shows its icon. A new thread can be made from another thread after you asked there, and one proposal can no longer go past 20 agent threads.
- Every applied change ends with "To undo: ..." naming the old value, on the card result and in the note to the agent.
- `create_thread` and `archive_thread` keep working but go through the same cards now: a new thread shows a card (in trust mode, after you asked, it is made at once); an archive is always a card.
- `talos events` lists four new events (`thread.created`, `thread.renamed`, `thread.archived`, `setting.changed`), also written when you change things in the app. They carry ids and setting names, never names or values.

## A list of named events, and a richer commands list

- `talos events` (and `--json`) lists the named events the app emits, who emits each and the fields it carries (ids only, never a path or text). Nothing runs on them yet. The app now refuses to log an event that is not on that list.
- `talos commands --json` gains `schema`, `app_version` and per-row `args`, `who`, `effects` and `risk` (today's keys stay), and the `talos-app` help text is built from the same list, so the two cannot drift.

## A keyboard palette: Cmd+K, and the same search on the phone

- **Cmd+K (Ctrl+K)** opens a palette from any main screen, also while you type. It jumps to a thread, searches all messages, opens Schedules, Settings or Memory, starts a new thread, runs a `/` command in the thread you are in, and opens the top Needs-you card. Each item shows its shortcut.
- New shortcuts: **Cmd+J** the Needs-you list (arrows and Enter open a card), **Cmd+F** search this thread, **Cmd+.** the Session panel, **Cmd+/** the list of shortcuts, and in the Mac app **Cmd+[** and **Cmd+]** for the previous and next thread. In a browser those two stay Back and Forward, and New thread has no key (Cmd+N is the browser's and the Mac app's Quick compose). The list is in Settings > Keyboard shortcuts.
- Nothing here answers a card. The palette and Cmd+J only open it; the card's own buttons (and the approval sheet's scroll to the end) are still the only way to answer.
- On a phone: a search button in the thread header, and a pull-down from the top of the thread list or Home, open the same palette with no shortcuts shown.
- Every chord now comes from one table (`apps/web/src/lib/keymap.ts`) of shipped defaults, with a resolver for your own overrides later. Rebinding itself is not built yet; nothing changes your keys.

## The Schedules page is short again, and you can edit a job yourself

- Jobs are grouped by thread, each group shut until you open it. A group's line shows the thread, how many jobs it has, when its next one runs, and a red dot if a job failed. A group with a failed job, or a job waiting for you, opens by itself.
- The next job to run sits at the top with a countdown. One-time jobs have a group of their own. Each job is one line: name, when, a status dot and its on/off switch.
- Filter with Failed, Paused or One-off. Once you have more than 15 jobs, a search box appears.
- Every job has an **Edit** button that opens the form with the job filled in. Saving shows the same approval card as before, with the same risk rating (turning memory on still asks for your approval). Nothing new is written without your approval.

## The Mac app presses Enter on the development-channel warning at every start

- Restarting or resetting your session no longer leaves the agent waiting at "WARNING: Loading development channels". The Mac app now presses Enter for you at every start, not only after a crash, when the screen is exactly that warning and lists only the one channel the app itself adds (`server:talos-app`), launched with only that channel. If the launch command changed since you last pressed Enter (another program, flag or environment variable, or a first start after set-up) the first start after the change waits for your Enter once. If the screen differs in any way (another or an extra channel, the cursor on Exit, a second warning, more than a minute after the start, or you are typing in the pane) it presses nothing and the menu says it needs you, as before. Each time it presses Enter it writes one line to the app log. The setting is still "Press Enter for me", and turning it off means you press Enter yourself.

## Choose a thread's folder instead of typing it

- The Folder box in a thread's own-session settings now shows the real folder in words ("Working in ~/Projects/alpha", or "Working in ~/talos-agent, the agent folder" when it is empty), with `~` for your home. A **Choose…** button next to it picks the folder: in the Mac app it is the Mac's own open panel (folders only, nothing can be created); in the browser and on the iPhone it is a small folder browser that starts at your home, with a path across the top, dot-folders hidden unless you tick "Show hidden", and "Use this folder" for the level you are on. The last five folders you used on this device show as buttons under the box. Whatever way you choose, the folder is saved the same way as a typed one, and your Mac still checks that it exists and may be used. Typing `~/…` works too.
- The browser asks your Mac for the names of the folders inside one folder at a time, and nothing else: never a file, a size or a time. Only your signed-in device can ask, and the agent has no way to. Your Mac will not list `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config/gh`, `~/.config/talos`, `~/.claude`, `~/Library`, the Talos folder, the agent folder, the per-thread inbox folders, your private vault, or anything inside them, nor anything outside your home. A folder that is a link to somewhere else is not shown at all. A list is cut at 500 folders ("37 more not shown"). A folder name with a hidden or direction-changing character is shown with the character spelled out.
- A thread's folder can no longer be one of those folders however it is set (typed, chosen in the browser, or returned by the Mac's open panel): the Mac says "That folder can't be opened." The list also covers `~/.docker`, `~/.kube`, `~/.config/gcloud`, `~/.azure`, `~/.codex`, `~/.gemini`, `~/.password-store` and `~/.local/share/keyrings`. A folder macOS won't let Talos open says "macOS hasn't given Talos access to this folder.", and one that is slow to open says so.
- When a thread's folder is set, changed or cleared, the Mac records a `thread.folder_chosen` event (the thread's id, never the path) for future hooks.

## Bundled scheduler updated

- Talos now ships Chronos 0.5.0, including upstream support for job memory.

## Background jobs can remember between runs too

- A job that runs in the background now keeps its last 3 results and a small notepad (up to 2 KB) like a session job does, when "Remember between runs" is ticked. It needs a Chronos that supports memory (the copy shipped with Talos does); with an older one the approval card says plainly that a newer Chronos is needed, and nothing is kept. A job with full permissions runs unattended, so its card says "runs unattended, with full permissions". A read-only (restricted) job reads its past results but cannot keep notes, and a run started by an event gets no memory at all. Switching the box on still needs your approval on a card, and changing the job's text, switching it off or deleting the job clears it, as before. A command job can have it too: the command gets the last results and the notepad as files in a private folder for that run, and may write a new notepad to the file named in `TALOS_MEMORY_NOTEPAD_OUT`; its result is its last output line with the exit status.

## A scheduled job can remember between runs

- Each scheduled job now has a "Remember between runs" box, off by default. Tick it when you make the job or edit it later (or ask Claude to propose it), and each run is shown that job's last 3 results and a small notepad (up to 2 KB) it can rewrite when it finishes. The card says when a job has it on. Only that job sees its own memory; it is marked as notes from earlier runs, not as something you said, and anything in it that came from an email or a web page stays labelled that way. Turning it on always asks for your approval on a card, because it changes what every later run sees. Changing the job's text, moving it to another thread, switching the box off, or deleting the job clears it. It works for jobs that run in your session (background jobs: see the entry above).

## A small popup on the Mac for a thread session's trust, MCP and login questions

- When a thread's own session stops on its folder-trust, "new MCP server" or login question, the Mac app now also shows a small popup with the same question in plain words and the session's own buttons, in the same order. You can answer there or on your phone; the first answer wins and the other says "Already answered". The popup never takes the keyboard, and keys never reach it, so Return or a stray key cannot answer it; only a real click on a button does (not an Accessibility or AppleScript press), and a click in the first moment after it appears or moves is ignored. The close button just hides it. It stays away in quiet hours (and shows if the question is still waiting when they end), and it goes when the question goes. A click is checked against the screen first, like a tap from the phone: if the session's screen changed, or you were typing in it, nothing is pressed and the popup says so. The phone and web card and the popup now use the same words for each question ("sign in", never "log in").

## A tidier app: search in the thread list, one Session panel, and a message row that stays out of the way

- Search is now in the thread list. A magnifier sits beside + and the pencil; tap it and that row becomes a search box, and the results (the same search as before) take the place of the threads until you press Esc or the cross. The "Threads" label and the bottom "Search" row are gone. On a phone the menu has the same row, and the card at its top (the thread's name, its description and "Search this thread") is gone: the thread you are in is an ordinary row of the list.
- The thread header is lighter: the status ("Idle", "Working") is a small pill beside the thread's name, and the search icon, the Greek-key line and the description line under it are gone. The description (the "what goes here" text) is still in the thread's ⋯ menu, and so is "Search this thread".
- The usage readings (week and context) are one small, quiet chip in the top-right corner of the screen (a small dot on it means the Claude Code mod has lapsed). Tap it to open the Session panel. On a computer the panel sits beside the chat, never over it: you can keep typing and clicking in the chat while it is open, and it closes only on its cross or on the chip. It remembers on each device whether it was open. On a phone it is still a sheet.
- The Agents panel on the right, its narrow strip and its "3 agents" chip are gone. What they showed is a section of the Session panel: Context (with Compact), Usage, and Agents in two groups (this session's helpers, shells and monitors, or "No agents running."; then each thread's own session and its state). Commands, MCP servers and plugins moved to Settings → Session; the panel links there.
- Under each message there is now one row: the time, Copy, Listen and the ⋯ menu. On a computer Copy, Listen and the ⋯ show when you point at the message; on a touch screen they are always there. The ⋯ no longer sits on top of the first line of the message.

## Every thread session is fenced from the Talos folder, and the MCP list and the restart rules are applied

- The Mac app now blocks every thread's own session from reading or writing the whole Talos folder (messages, keys, databases) with the same file-tool rules the leads have, in the settings it writes for the session and for "Open claude here". It is added after the optional guards' settings so it is never lost to them. It stops the file tools and Bash `cat`, `head`, `sed`, `tee` and redirections; a Bash `sqlite3`, `python` or `grep -r` can still open the folder, because a non-lead session has no sandbox. A session whose settings lack the block does not start.
- The "Limit MCP servers" list is now applied when a session starts: only `talos-app` and the servers you name, copied from where you defined them (your user config, the thread folder's `.mcp.json`, an enabled plugin), with the claude.ai connectors and Chrome off. A listed server that exists nowhere is skipped and the thread is told once. No value from a server's setup is ever printed or logged. No list still means no change. `lead init` no longer writes the list as block rules, and a re-run removes the ones an earlier version wrote (and only those).
- Changing a running thread session's folder, model, effort or MCP list restarts it once the change has stood for 30 seconds, after its current turn ends (never in the middle of one). A new folder starts a fresh conversation there and the thread is told; the other changes resume the same conversation. The sheet now says "Saving restarts the session when its current turn ends."
- One thread's failure code this version does not know no longer makes the whole thread-sessions file unreadable; that thread shows "stopped for a reason this version doesn't know" and the others carry on.
- The MCP list now handles servers defined in the thread's own folder safely. A `.mcp.json` the folder ships can no longer replace a server you defined yourself. A server you defined for that folder (local scope) is used. A server from the folder's `.mcp.json` is used only if you approved it for that folder; otherwise the session does not start and the thread is told how to approve it. Messaging plugins can never be on a list, and every plugin not on the list is switched off for that session. Servers from your config no longer carry a Telegram or iMessage token into a thread session.
- A thread session now starts in the same permission mode as the main session, and the folder's own `.claude/settings*.json` cannot widen it. When main's mode cannot be found, the thread session explicitly uses the default permission mode. The kit's relative rules such as `Read(./.env)` keep protecting the agent folder in a session started elsewhere.
- Saving a setting that restarts a running session never cuts a turn short, however long it runs.
- `talos-app lead check` lists the old MCP block rules an earlier version wrote, and `lead init <thread> --remove-stopgap` removes them on request. A plain `lead init` re-run no longer removes any block rule, so your own rules are safe.
- A thread session can no longer start with more access than the main session: a wider permission mode, MCP servers the main session cannot use, or fewer block rules. It does not start, its status says it was not started for that reason and which one, and the thread is told once. Messages go to the main session until the settings are narrower.

## Permission cards explain themselves in plain words

- Every permission card now fills in, a second or two after it appears, one or two plain sentences saying what the command does and a tag (reads files, changes files, deletes, sends over the internet, installs); the command itself sits behind "Show the command". If Claude's own description leaves something out, the card says so, the tag reads "... · Doesn't match", Deny becomes the main button and Allow reads "Allow anyway". It never makes you wait: Allow and Deny work at once, and if the explanation can't be made the card says "Couldn't explain this one". The explanation is written by your own Claude on your own plan (no key, no bill), sees only the command and Claude's description, and can't lower the tag below what Talos itself reads in the command. Turn it off with `TALOS_EXPLAINER=off`. It needs the Mac to be updated; older apps show today's card.

## A thread session parks after its idle time even when its status line keeps repainting

- A thread's own Claude Code session was never parked for being idle if your Claude Code status line (the line under the input box, such as "Sonnet 5.5 | 20% | 7d: 38%") redrew now and then, because any redraw of the pane counted as activity, and the status line redraws when usage changes, including usage from your other sessions. The idle time now counts from the last message, the last change on the screen above the input box (a turn, or text typed in it), or the last key from a Terminals window attached to the session, so the status line and the footer no longer matter. A session that is busy, waiting on you, or still owed its message is never parked, as before. A status line set to refresh more often than every 15 seconds still keeps a session from parking. The last activity is saved with the session's status, so after the Mac app relaunches the idle time carries on from it.

## Thread leads get a lighter fence by default, and a choice of MCP servers

- `talos-app lead init` now makes a "light" lead by default: it keeps the read and write blocks on the main agent folder, `~/.claude`, the whole Talos folder, your vault, anything you `--protect`, and now also `~/.ssh`, `~/.config/gh`, `~/.aws`, `~/.npmrc` and `~/.netrc`, but runs without the macOS sandbox, so `git push`, `gh`, tmux and `SendMessage` to the builders work. Light stops accidents, not a determined program: a command like `sqlite3` or `python` can still open a blocked file, and the network is open. Add `--sandbox` for the old behaviour (the sandbox, no `SendMessage`); a re-run keeps a folder's profile and changes it only when you pass `--sandbox` or `--light`. `lead check` accepts both, prints what each does not stop, and flags a lead made before the new folders were added.
- Files you send to a thread that has its own session are now copied to `~/.talos-inbox/<thread>/` and the session is given that path, so it never reads the shared media folder. That folder is not blocked: other thread sessions can read it. Copies are removed after 7 days (or past 1 GiB), and a thread's folder is removed when the thread is archived or deleted.
- A thread's own session may run only `talos-app commands`, `lead check`, `codex check` and the hook entries; every other `talos-app` command is refused to it (it already was for `digest`, `post` and `inbox`).
- Each thread's own-session sheet has a "Limit MCP servers" list. Off keeps today's behaviour; on means only the servers you name, plus `talos-app`. `lead init --mcp a,b` sets it (it replaces `--disable-mcp`); a claude.ai connector cannot be on a lead's list. An older app that does not know the list no longer wipes it when you edit a thread.

## The Mac app presses the answer to a thread session's trust and MCP questions

- The Mac app now shows a thread session's folder-trust, "new MCP server" and login questions to the bridge, and presses Up or Down and Enter for a tap on the card, but only when the tap carries the signature of a phone paired in `devices.json`, the screen still shows the same question, and nobody is typing in it. Login's "Open on the Mac" brings Terminals forward and presses nothing. When the bridge makes no card, the thread gets the same "open Terminals" line as before, now after a 15 second wait.

## The "can't be resumed" notice appears together with the stopped status

- When the last conversation could not be resumed, the menu's notice and its session status changed at slightly different moments: the notice could show next to "Session: restarting" while the old session was being cleared, or stay hidden for up to a second after the session had stopped. They now change together.

## Answer a session's start-up question with a tap

- When a thread's own session stops on its folder-trust question, the "new MCP server" question or a login prompt, the app can now show it as a card with the same buttons the session shows, in the same order, and you answer with one tap on your iPhone, the web app or the Mac app. The Mac presses the key for you only after it checks your signed tap came from one of your paired devices, that the card is exactly the question on its screen, and that the screen still shows it, and says so ("Answered on <device>") on every device. The first answer wins. If the screen has changed, nothing is pressed and the card says so. If nobody answers in 15 minutes the card expires and the thread gets the same one-line note as before. Login only offers "Open on the Mac"; the bypass-permissions question and anything Talos does not recognise are unchanged. This part is the phone and web side and the bridge: it stays off until the Mac app side lands, and until your relay is updated nothing changes.

## Typing in the Terminals window no longer stalls while a thread session is slow to answer tmux

- When tmux was slow to answer, the Mac app's regular checks (on the thread sessions, and on the agent's settings every few seconds) piled up behind it, and typing in the Terminals window, or the window itself, could lag or stall. The app now reads the last known state and settings without waiting. A few setup actions (choosing a folder, Adopt, Check again) can still wait for a slow tmux.

## An unsent line for a thread's session is never "finished" onto an empty box

- When the app had typed a thread's pointer line but not yet pressed Enter (after a relaunch, or within one session while the Enter was held up), clearing the input box at the wrong moment (a redraw caught with no box showing) could make the app press Enter on nothing, so the message silently went to the main session. The Enter is now sent only when the box holds exactly the app's own line, looked at just before it is sent; if the box is empty, the line is typed again.

## The Terminals note for unsent text no longer promises the message waits

- When a thread's session had unsent text in its input box, the Terminals window and the thread's notice said "your message is waiting". When a session's input box wasn't showing yet, the Terminals window said so too. Those lines only appear after 90 to 120 seconds, and by then Talos has given the message to the main session. They now say the message has probably gone to the main session.

## A message for a thread's own session survives the Mac app quitting

- If the Mac app quit, crashed or relaunched for an update just after a message arrived for a thread with its own session, the line telling that session to read it was lost, and the thread sat idle until the message went to the main session. It is now saved, and the app types it when it comes back if the message is probably still waiting for the session (the app estimates this from when the message arrived). If the app went after the line was typed but before it was sent, it finishes with Enter alone, and no longer mistakes its own line for your unsent text, which used to hold every later message from that thread. If the message has probably already gone to main, nothing is typed, and the app's own line is taken out of the box, but only when it is the only thing there and nobody has Terminals open on that session. Otherwise the app leaves the box alone and the thread gets one line asking you to clear it.

## A heartbeat that was off and then could not check anything still skips the backlog

- If the heartbeat had been off for days and every source then failed, you only saw "Heartbeat check failed", and the next run, no longer counted as off, could post the whole backlog of a source that came back. Now that run also says "Heartbeat was off for N days", the heartbeat stays in its start-over state (a new `cold_since` mark in its state file), and the first run where a source answers skips the backlog as usual. A source that is down while the heartbeat keeps running is unaffected.

## The menu's "needs you" line matches what is on screen

- When one start-up dialog gave way to the dev-channel dialog (straight away, or after the screen went blank for a moment), the menu could keep saying "folder trust on screen" while the dev-channel dialog was the one waiting. The menu line now describes what is waiting now, as the Terminals row does, and still disappears when nothing waits.

## The cold-start question comes back

- If the agent's screen went blank for a moment between two start-up dialogs, the question about confirming the dev-channel dialog could be lost, and later you were only told "a dialog needs you". The question now comes back when that dialog is up again.

## A thread session's message line waits for Claude's input box

- A thread session that connected to Talos before Claude had drawn its input box (a blank pane, a banner, or a dialog still being drawn) could get the "new message" line typed into it. The line is now typed only once the input box is on the screen. If the box still isn't there 90 seconds after the message is due, the thread gets one line, "<thread>'s session isn't showing its input box yet. Open Terminals → <thread> to see what it's waiting on.", and the thread shows as **Needs you** in Terminals. The session is left running, and the line is typed when the box appears.
- Tests cover a session that stays blank and then draws its box, one that never draws it (including a later hold telling the thread again), and an Enter still owed when the box leaves. They also check the saved screens of Claude's trust, MCP, bypass and permission dialogs and its question prompts, none of which counts as an input box.

## A phone that drops an upload no longer files a problem report

- When a phone closed a connection partway through a request (such as an upload), the relay filed it as a problem, "Error: aborted", and it reached the Mac. Nothing was wrong on the relay, so it is now only a debug line. Every other relay error is still reported.

## The "session is stuck" check no longer waits for a free thread

- The Mac asks `claude agents` every few seconds whether the agent is still listed, and two misses in a row raise "stuck". That check now has its own queue, so it is answered even when all the app's own shared threads are busy; before, the warning could come late.

## An agent argument that ends in a semicolon now reaches Claude as typed

- An agent argument in the Mac app's config (or an environment value, or a session's folder) that ended in `;`, such as `be brief;`, was read by tmux as the end of its own command, so the agent did not start. The Mac now escapes these for tmux, on a first start and a restart (a thread session's own arguments were never affected; only a folder name ending in `;` was, and that is escaped too). A `;` in the middle of a value was never a problem.
- Tests start the agent through a real tmux with such arguments (`be brief;`, `;` alone, `a\;`, `two;;`) and check that the agent receives each one exactly, on the first start and on a restart.

## A conversation that can't be resumed is told as that, even when the agent exits at once

- When the agent's last conversation is gone, Claude Code prints its error and quits immediately. If that happened before the Mac could read the agent's process (a slow or busy Mac, or just a fast exit), the menu said "The agent couldn't start: the agent exited immediately." and did not offer **Start fresh**. It now reads the dead screen and says "The last conversation can't be resumed." with **Start fresh**, the same as when the exit is seen a moment later.
- The Mac also no longer clears a restarted agent's screen history in a separate step after the restart, which could wipe the line a quick exit had just printed; it is now one step with the restart.

## One web-address check, now in the kit too

- The kit's two URL fetches, the update source (`talos update`) and a calendar's ICS address (the quiet check-ins), now refuse any address Talos will not contact: the same list as the app (private, loopback, link-local, cloud metadata, and every IPv6 form that carries one). It is checked on the address the connection really uses, for the first request and for every redirect, so a name that points inside your network or a redirect to one is refused. Only http and https are fetched: a redirect to `ftp:`, `file:` or `data:` is refused. An update source or calendar on your own machine (`localhost`, `127.0.0.1`, `::1`) still works, on its own port only.
- Environment and system proxy settings are ignored for these two fetches, because a proxy hides where the request really goes; a failed fetch says so.
- The kit's copy cannot quietly drift from the app's: `kit/scripts/test-address.sh` runs the shared address list (now including every blocked range's first and last address and its neighbours, and the IPv4 addresses carried inside IPv6: mapped, compatible, NAT64, 6to4, Teredo) against it, and `scripts/address-parity.test.ts` runs both checks over about 100,000 generated addresses and spellings and fails on any difference.

## Terminal prompts reach you

- When the main session or a thread's own session stops on a question that waits for a keypress (a tool permission such as a Bash command or a new file, the agent's own multiple-choice question, any other choice list), you now get one line: the main session's goes to the default thread, a thread session's to its own thread. It names the kind and the question ("Do you want to proceed?") and says to answer it in Terminal on the Mac. The Mac waits until the prompt has held still for 5 seconds, sends one line per prompt (a relaunch of the app does not send it again), and never types into it. The folder-trust, MCP-consent, bypass and login screens keep their own lines.
- Found from the shape of the screen, checked against captures of the real Claude Code 2.1.318 (the idle input box, a finished turn and a reply that quotes a prompt are not prompts). A thread session that opens on such a prompt now stays up for you instead of being given up as "never connected".
- Review fixes: a resize, a cursor move or text typed into "Type something." no longer makes a prompt look new (the notice is keyed to the prompt itself, not to its layout); the dev-channel warning is never also announced as a generic prompt; a picker you opened yourself (/model, /config, a slash menu) does not send a notice while you are typing in it; the agent's own "Chat about this" row, the Edit permission and the tab header of several questions are recognised; and Claude Code's own "Dangerous rm operation" prompt, whose countdown ticks every second, is announced once and says that Claude Code blocks it automatically in about two minutes.
- A fresh thread session whose input box shows Claude's grey suggestion ("Try …") is no longer taken for one with unsent text: the colours of the row decide (the suggestion is dim, your own text is not), so its first message is typed instead of waiting for ever.
- Both wordings of the "that conversation can't be resumed" error are covered by tests in the main session and in thread sessions, and the process-group kill (what a killed session leaves behind) is pinned by tests.

## Mini Talos delivers thread replies

- With the Mac companion on, a new reply in a thread now comes from him: a bubble with the thread name ("WORK · new reply"), the first line of the reply, and Open and Later. Open, or a click on the bubble, jumps to that thread; Later puts it away. It stays until you answer it or 30 seconds pass, and a pointer on it holds it. Several replies at once are one bubble ("3 new replies: Work, OC Test…"), and Open then goes Home.
- While you work in the Talos window, the page now decides what is a new reply: one it would have shown as its jump banner is held for him, he shows it in his bubble and tells the page, and the page forgets it. When he stops (snooze, hidden, a call, quiet hours, the setting off, the app quitting) the page shows its own jump banner for whatever he did not show. Every reply ends as exactly one of his bubble, a macOS banner he posts, or the page's banner; a reply that waits more than 15 minutes mid-turn is posted as a macOS banner. The page reports the thread on screen (a card page counts as its thread) and what it holds in `companion_state` (`viewing`, `held`), and he answers in `companion_replies` (`on`, `shown`).
- With Talos in the background it works as before: the macOS banner, taken by him only when he can say it. A reply in the thread you are reading gets nothing only while Talos is the window in front. Quiet hours add no banner.
- The bubble's text is shown on your screen; the app does not promise to keep it out of screenshots, shares or a mirrored display.
- A new setting, **Mini Talos delivers thread replies**, is on by default; off gives the old one-line bubble. **Also show reply banners** adds the macOS banner when Talos is in the background.

## Terminal tabs show on a normal launch

- The Terminal screen's tabs did not appear unless you had opened the Terminals window first: the main window's terminal read its sessions through that window, and nothing attached them on a normal launch. The app now creates its controller at launch and the Terminal screen reads it directly, so the tabs (and Main's terminal) come up the first time you open Terminal.

## Session switcher: the MCP, bypass and login prompts checked against real Claude Code

- The Terminals window's "Needs you" detection for Claude Code's MCP-server consent, bypass-permissions disclaimer and "not logged in" screens is now tested against screens captured from the real Claude Code 2.1.318, not invented ones. The MCP and bypass prompts were already recognised. A session that is not logged in was not: Claude Code shows no question there, only "Not logged in · Run /login" in the footer under the input box, and the Mac read that as a normal idle screen. It now shows Needs you with the login line. The same words in ordinary output do not trigger it. The "login expired" error of a running session could not be captured safely and is still tested with a written-out screen.

## Terminal screen: a tab for every session

- **Terminal** in the Talos window's sidebar now has a strip of tabs across the top: Main, then every thread that has its own session, each with a state dot and a word (working, live, parked, needs you, failed). Pick a tab and the raw Claude CLI terminal below switches to that session. Switching only ends the app's own viewer: no key is sent and no session is stopped. Ctrl+1 to Ctrl+9 switch tabs while the screen is up (on this screen they no longer open thread 1 to 9), and the arrow keys, Home and End move along the strip. The tab you picked last is remembered for that window. Ctrl+1 to Ctrl+9 also work after you click into the terminal: the Mac takes them before the terminal does, so Ctrl+3 (ESC) never interrupts a session. The tab states keep updating while a Resume panel is showing, so a resumed session turns live in its tab.
- A parked or never-started thread shows a **Resume** (or **Start**) button where the terminal would be, and what the Mac answered ("Asked to resume the session…", or why it could not). Press it and the Mac asks the thread's worker to start, the same way the Terminals window does; it only does so for a thread that is parked or off right now. A failed thread shows its error. The list follows the sessions live. A Mac app from before the tabs keeps showing the one terminal for Main, with no strip; a page from before the tabs gets no list.
- **Terminals…** (the separate window) stays, but it no longer takes ⌘K: in the Talos window ⌘K is Search, and the two collided. Choose it from the menu bar item or Window, Terminals…. Help's shortcut list and docs/desktop.md say so.

## Bridge hardening: restart overlap, slow ps, PR checks, schedule rows

- A bridge that starts while an older one is still shutting down no longer kills the older one's running heartbeat sources or overwrites its saved state: the startup sweep now runs inside the schedule queue, skips any source whose recording bridge is still alive, and reads the store again right before it writes so a record added meanwhile is kept. A group that is already gone is cleared even if its bridge is alive. Sources recorded by an older build carry no bridge marker and are judged as before.
- Starting a heartbeat command source no longer freezes the bridge for up to 2 seconds while `ps` answers: the lookup is asynchronous with a timeout, and a source that ends before it answers is simply not recorded, and the time `ps` takes is not charged to the source's own limit.
- The GitHub heartbeat's PR checks now stop together: after one lookup fails, when the run's deadline passes or when the run is stopped, every `gh` call still running is killed instead of left to finish.
- The small records the bridge keeps for a thread session's schedule work (which session proposed a waiting card, which session started a run) are now removed when the card is approved, declined, replaced or expires and when the run closes, and a start-up sweep removes any left over from a crash or older than 7 days. A card for a job that runs in a thread session is now refused at approval, with nothing changed, if the record of who proposed it is missing.

## Thread row menu and trust mode toggle

- Each thread in the sidebar (and each row of the Threads list on a phone) now has a "..." at its right end that opens that thread's settings: name, icon, color, notifications and, where it applies, Own session with Park now, Restart and Start fresh. It shows on hover or keyboard focus with a mouse and always on touch; it never opens the thread, and Schedules (not a thread) has none. General and Inbox get settings without an Own session section. The pencil at the top of the list stays for reordering and renaming.
- Trust mode is now a switch in Settings, Account. Turning it off needs nothing. Turning it on asks for your passkey (the same step as permission settings), checked by the relay, and the relay asks even if it believes trust mode is already on. The agent still cannot change it. `talos-app trust on|off` still works on the Mac, and the note the Mac posts in your thread on every change now also names Settings as a way back. An older relay or Mac that does not know the setting refuses it in words and nothing changes; an older app is unaffected.

## Terminals window: switch between sessions

- **Terminals…** (menu bar item and the Window menu, ⌘K) is now one window with a sidebar: Main and every thread session, each with a state badge (Working, Idle, Parked, Stopping, Failed, Needs you). Click an entry, or press ⌘1 to ⌘9 while the window is up, and the terminal beside it switches to that session. A parked thread shows a Resume button instead of an empty terminal, and a failed one shows its error. The list follows the sessions live as they start, park and stop. It replaces "Show Terminal".
- A thread session that stops at a Claude Code prompt (such as "trust this folder") no longer waits unseen. Its entry shows Needs you and its own thread gets one plain line saying which prompt and where to answer it. The session stays up so you can answer it in the Terminals window, and a prompt nobody answers for 15 minutes still ends the start as before.
- A thread given its own folder shows Claude Code's trust prompt once, the first time it starts there. The Terminals window shows that thread as Needs you, and you answer the prompt in it. Talos does not pre-trust folders: Claude Code applies a folder's trust to everything under it, for good.

## Thread schedules

- A thread with its own session now owns its schedules: its jobs fire in that session (waking it if it is parked), its session can propose, change and delete jobs for its own thread only (each one an approval card in that thread that reads "<Thread>'s session wants to schedule …", with Approve / Not now), and Schedules is grouped by thread with a line saying who runs each group; a job whose session is down falls back to Main with a plain note, and the heartbeat and every other job stay Main's. See docs/OPTION-C.md "Thread schedules".

## Heartbeat test

- Your Mac now answers the Heartbeat test: it acks at once, really runs the sources (a dry run that writes, posts and wakes nothing, with the same time limits and the same kill of anything left running), and sends back what each source found and what would wake the agent or post. It lists `heartbeat/1`, so the app's Test sheet and Turn on work. Settings that fail the strict check are refused in plain words, testing "with the agent" is refused until it exists, and one test runs at a time. In shadow mode the test says the heartbeat would only record and shows what live mode would do, and a test that breaks partway still reports the sources that answered.
- A heartbeat can no longer be turned on without a passing test of those exact settings, under 24 hours old, whichever way it is asked for (the agent, the app, an adopt, or `talos-app schedules adopt` at the Mac), and the Mac checks again when you approve the card. A heartbeat saved off needs no test, turning one off never does, and a rename, a thread move or a mute on one that is already on does not either. A slot that cannot start because the last wake is still open now shows as Busy in the app. Heartbeats that were already on keep running, and only a changed setting needs a test; if the current job cannot be read, a change to it is refused rather than let through.

## Heartbeat wake

- A heartbeat that finds something for the agent to act on now wakes it with a private run pack file (its path and the item counts are all the notification carries, never a subject or body, and the pack marks every outside word as untrusted), a read-only `heartbeat-triage` agent summarises it, anything outward still needs your card, items show as handled only after the agent reports the run done, a wake that fails or is killed twice falls back to plain lines, and nothing is woken (and you are told once to install talos-app-mod) when the triage agent is not there. A heartbeat now needs a thread of its own, and every card made in that thread is a background card that expires within a day, with at most three waiting at once (the next is a plain line); a card can only replace a pending card in its own thread. A long backlog is capped and summarised in one line, a gap over 72 hours skips the backlog only when the heartbeat itself was off, a slot that cannot start because an earlier run holds it shows as Busy, an ended wake's pack is deleted and a card or done naming it is refused, and the agent's `read_thread` shows heartbeat rows as outside text. Shadow mode still never wakes. See docs/HEARTBEAT.md.

## Heartbeat runner

- A heartbeat job's slot is now checked by the bridge itself, with no agent turn: it runs the job's sources (GitHub PRs and CI, failed scheduled jobs, the shared inbox, or your own command) with a time limit each, kills any that hang, and posts one quiet digest row for fyi items, nothing at all when there is nothing new, and a plain line asking for your reply for items that need you (the agent wake itself comes later). It follows the quiet hours, stops at the daily wake limit, shows work items only if you allow them in Integrations ("Heartbeat (work items)", with a passkey), draws its digest under a fixed "Heartbeat" label so a title from outside can't pass as a Talos notice, can't post the same digest twice after a crash, and in shadow mode only records what it would have posted. See docs/HEARTBEAT.md.

## Heartbeat contract

- Schedules now vendors Chronos 0.4.0 and has the Heartbeat contract (items, sources, a shadow or live mode, config in the job's meta, results), so a heartbeat job's approval card lists its mode, slots, sources, each command's exact argv, mutes and wake cap in plain words, says `(new)` or `(unchanged)` only when that is true, and a change to its sources or wake cap is high risk (only a short mute of one exact item is low). A heartbeat Talos can't read in full, or on a job without several fire times, is refused before any card is made, whether the agent or the owner's form proposed it. The runner that checks the sources comes later.

## Heartbeat in the app

- The Schedules tab now has a pinned Heartbeat row that says how the last check went in words and colour (a failure never reads as "Nothing new"), a Heartbeat choice in [+ New], a setup form, a test sheet, and per-source detail with mutes you can add or remove, every change going through an approval card; Turn on stays disabled until a test passes for exactly those settings, and the relay passes the new test frames without storing them. Needs a Mac that lists `heartbeat/1` (see "Heartbeat test" above).

## Set Talos up from one guide

- New `SETUP.md` in the repository root: one ordered path from prerequisites to the phone, with `[YOU]` marks for the steps only a person can do and a check after each step. `CLAUDE.md` and `AGENTS.md` now start by pointing an agent that is setting Talos up for a user at it.
- The root `./install.sh` passes the kit's flags through (`--with-vault`, `--with-memory-search`, `--notify talos` and the rest), `--with-chronos` now adds Chronos to an agent that already exists, and `--relay-url https://<host>` also sets up the bridge. The agent folder is `~/talos-agent` everywhere.
- The web app on the Home Screen is the default phone path. The free Personal Team build steps moved to `docs/ios.md`, and `scripts/testflight.sh` now passes the relay host to a push build (`TALOS_RELAY_HOST` is optional; taken from `TALOS_RELAY_URL`, and if you set it, it must match) (the throwaway checkout has no `Local.xcconfig`).
- `talos-app update` also prints the kit upgrade step. The public export fails if a setup doc names a file the export leaves out.

## Lead kit

- New `talos-app lead init <thread> --folder <dir>` makes a thread lead's own folder (standing brief, board rewritten at every stop, append-only decisions) with a privacy fence that keeps it out of whole folders (the main agent folder, the whole Claude Code config folder and `~/.claude.json`, the Talos folder, your vault and any `--protect` folder), enforced by Claude Code's own OS sandbox (Seatbelt) for Bash and everything it starts, locked on so claude refuses to start without it, plus deny rules for the Read tool, and switches off the browser, computer use, account connectors, every plugin's MCP servers and every MCP server your main agent has off; a lead can now read and list only its own thread, cannot send files from the Talos folder or any protected folder, cannot edit your shell start-up files, launch agents, ssh or git config or the folders on your PATH, and cannot run `digest`, `post` or `inbox`.

## Telegram removed

- Telegram support was removed: the mirror, its Settings page, the per-thread "Copy to Telegram" switch and the kit's Telegram setup are gone, and an old config that still holds the `mirror` settings loads without them. For one release the app and relay still send `mirror: {telegram: "off"}` inside config frames, because the previous web bundle and relay require the field; it is never stored and nothing reads it (to be dropped after the next release).

## Thread hand-offs

- The main agent can now hand a short TASK (100 words at most) to the own-session lead of a thread, and that lead answers with a RESULT or BLOCK; each hand-off shows in the thread under its own label ("Talos → Trip lead: TASK"), wakes a parked lead, reaches the other session as an agent note that is not your word and approves nothing, comes back to the main agent if the lead doesn't pick it up in 15 minutes, and is limited to 5 a day each way per lead (resetting at midnight in your timezone) and 3 open TASKs.
- Hand-offs: one that could not be delivered is now retried until it is, however late (there is no one-hour give-up); a TASK closes only on the lead's RESULT or BLOCK, a switch to shared, or after 24 h, not when the lead says anything in the thread; at 3 open TASKs the refusal lists them; and the note when a lead hasn't picked up a TASK names the TASK and comes from "Talos (the bridge)".

## Clock on every owner message

- Every note that carries something you did (a message, a voice note, a Run tap, a card decision, a spoken question on a call, a config or schedule card) now has `local_time`, your own clock with its offset, from the timezone in Settings (Settings requires one). Only a typed message, a voice note and a Run tap also have `since_last`, such as `4m` or `2h 10m`, since your previous message of your own words in that thread (a share does not count); the first one has none, and card, call, config and schedule notes never carry it. `ts` stays UTC.

## Self-map in the agent's instructions

- The main agent's instructions now say which Talos is live (the bridge's folder, relative to your home, and its commit, and whether the checkout has uncommitted changes) and how a change reaches your phone: the relay serves web code after a Railway deploy, the iPhone app takes web changes on its next launch (native iPhone changes, in apps/mobile/ios, the share extension and entitlements, need a TestFlight build), the Mac app needs a rebuild and install, and the bridge needs a session restart. The relay's version is left out, because the relay reports it only on `/healthz`, not in hello or ready.

## Agent themes

- The agent can draft a theme and propose it with `config_propose`; you preview it on a card (a thread, the composer and a card in its colours) and tap Apply or Keep current. The bridge refuses a draft outside the token allowlist or under the contrast minimum and names every problem; `talos-app theme reset`, Settings > Default theme and `?theme=default` all go back to talos.

## Recovery follow-ups

- When the Mac app puts back the last good setup by itself, it now also posts the menu's line to your default thread on the phone: the files written and the date of the version when the command's result line is recognised, a generic line when it is not. It posts when the restore failed too, but not when it changed nothing, and not when your `talos-app` can't be found.
- The phone's Restart agent reply now says "Sent to your Mac" and that the Talos app there decides, instead of promising a restart within seconds: it skips one if you stopped the agent there or it restarted for a phone request in the last 2 minutes, and nothing happens if the app is not running.
- A restart request refused for coming within two minutes of the last one now shows a line in the Mac menu (not while the menu needs you).
- Building the Mac app from a clone whose path has a quote or space now stamps the path exactly.

## Recovery tidy

- A restart request written before the Mac app launched is now deleted and not acted on, so your Stop, or "Start the agent when Talos opens" off, still holds when you quit and reopen the app. Requests written after the launch are unchanged.
- The menu and phone line for an automatic restore that did not restart the agent no longer says you had stopped it: the app may also have quit or detached while the restore ran.
- Docs: they list every request that gets no menu line, say the too-soon line is hidden whenever the menu says Talos needs you at the Mac, and the restart line can be replaced by the press-Enter line.
- Tests: three worker stop-limit tests and the dialog test wait for what they need instead of a sleep, one fake session gives up after a minute, and `gui-tests.sh` lists the recording suite as skipped instead of failing.

## Copy button on every message

- Every message with text now has a small Copy button beside its time, always visible on phone and desktop (44 by 44 to tap on touch); it shows Copied, or says it could not copy. The long-press menu and hover button are unchanged.

## The Talos zone as a plugin

- A new agent's skills, agents and scripts now live in a read-only release under `~/.local/share/talos/kit` that Claude Code loads as a plugin from a local-folder marketplace; the hooks and guards stay registered in the agent's own `.claude/settings.json` (so a never-trusted folder or a broken `current` link still runs them, failing closed when unattended); `hooks/` and `scripts/` in the agent folder become links into the release, `talos-migrate up|down` moves an existing agent (first migration: plugin-move, reversible, refuses to guess the agent folder), a second install leaves a shared `current` alone, and the hooks find the agent folder from `CLAUDE_PROJECT_DIR`.

## First run follow-ups

- After Choose into another folder, the session still running in the old folder can no longer write its session id or first-start confirmation into the new folder's setup.
- Adopt refuses a `.claude` that is a file, and says "is a folder, not a file" for a `.mcp.json` or `settings.local.json` that is a folder, before changing anything.

## First run on the Mac

- The Set up Talos checklist has an Agent folder row with Create (a new agent from `install.sh`), Adopt (connect a Claude Code folder you already use; only its `.mcp.json` and MCP-app hooks change) and Choose (a Talos agent folder you have). Each says what went wrong and changes nothing when it refuses; a kit 1.x folder is offered the update as a preview. Choosing a different agent folder now drops the old folder's session id and first-start confirmation.
- New owner-only `talos-app adopt --agent-dir <dir>` (runs in Terminal only, like `enroll`); the Mac app runs it through its terminal.
- Import now starts the session and says so; the First start confirmed row can show, and the sign-in and terminal hints name real menu items.

## Small follow-ups

- The agent can no longer create a thread whose id starts with `talos__` (the app uses those), the wildcard guard message now names `agent-request.json`, the session-start hook's identity and setup code moved to `hooks/_talos_session.py`, and the unused `consumeStepupTokenNow` is gone from the relay.

## Optional setup interview

- The setup interview is now an optional skill the agent offers once, one wave at a time, and Settings > Agent has "Set up my agent" to start or resume it in a Setup thread.

## Agent identity from Settings

- The agent's name, the owner's name, timezone and quiet hours now reach it at session start from the app's settings, so a rename needs no CLAUDE.md edit.

## One install script

- `./install.sh` in the repo root sets up a working agent from a fresh clone (kit, MCP server, a launch script that loads the Talos mod with `--plugin-dir`, and the Mac app on macOS); `--no-app` for terminal only, `--dry-run` to preview, and a second run changes nothing. On a Mac it also writes the app's `desktop.json` (agent folder plus the mod and channel flags, other keys kept, old file backed up, a different agent folder left alone with instructions), never quits a running Talos, and refuses to move an agent that belongs to another clone unless `--repoint`. A half-finished kit copy or a first commit that failed is resumed on the next run; an existing agent's verify-install problems are warnings. Without `--yes` and without a terminal it stops and asks for `--yes`.

## Saved setup versions

- The agent's file tools are now denied writes to the saved setup versions that `restore-last-good` uses (re-run `talos-app install-guards`). This is a speed bump, not a lock: it does not cover every spelling (`unlink`, `find -delete`, `tar` or `unzip` extraction, relative paths, interpreters), and the agent runs as you, so the saved versions are not protected from a determined agent. The protection is that a restore shows you what it will change and keeps a backup, and a restore the agent asks for goes through you.
- A restore only picks versions saved after a healthy start; a pre-restore backup is restored only by `--version N`, with a note saying what it is.
- A restore through a link to a file outside the agent folder warns even with `--yes`.
- A made-up version folder with a far-future name can no longer stall saving.

## Menu-bar icon

- The Mac menu-bar icon is now Talos's head instead of a flame and a bell, with a pulse, a dot, a slash or a faint look for working, needs you, down and unknown

## Theme picker

- Settings: pick one of three themes

## Agent session environment

- The agent session no longer inherits another Claude session's markers, which turned off transcript saving.
- The same holds for "open claude here" and the Copy Terminal command (which now unsets the markers in the shell you paste it into); the bridge finds a polluted Claude session by walking up its process tree.

## New agents work right away

- New agents work right away: the setup interview is optional.

## Themes

- Themes: three stock themes and safe theme tokens

## Mascot idle animation

- The Mac companion no longer stands as a still picture: Idle and Needs you play real body animation (breathing, weight shift, head and arms in Idle; rocking, glancing, a beckon and a toe tap in Needs you), and every 3 to 10 seconds he moves on to a different clip (a look around, stretch, scratch, tinker, sit) with his base loop between them. Reduce Motion and Low Power still hold one pose.

## Tool prompts as cards need a restart

- Turning on tool-prompt cards now says it needs a session restart, instead of showing On while prompts still go elsewhere.

## Settings history

- Talos keeps the last 20 versions of config.json in config-history/.

## Download or share any attachment

- Every file the agent attaches (HTML, PDF, audio, images, documents) has one Share or Download control, and a file chip is that control. In the iPhone app it opens the iPhone share sheet (Save to Files, AirDrop, Mail) through the app itself; install the new app build for this, an older build opens the file in its viewer instead. In an installed web app on a phone the file is prepared before you tap, and if the browser refuses the share sheet you are told to open the file and use Safari's share button. On desktop and in the Mac app it saves the file under its own name. A file the relay no longer has says so instead of failing.

## Doctor checks Claude Code

- `talos doctor` (and `--json`) now lists the Claude Code mods you have installed, warns when the Talos mod is older than this checkout's, names any shipped kit file you edited, and points you to `claude doctor` in Terminal for Claude Code's own checks. A `claude` that is missing or takes over 5 seconds is a warning.

## Mac app restarts the agent when asked, and restores once when it keeps failing

- The Mac app now acts on `agent-request.json` in the Talos home folder, which the bridge writes when you tap "Restart agent" on the phone. A request is acted on once per `control_id` and at most one per two minutes; one older than five minutes, or dated more than a minute ahead, is ignored; a file that is not exactly the agreed format is deleted and never acted on. Restore is not a phone action: it stays in the Mac menu and Terminal. The menu shows a line when it restarts ("Restarted the agent: asked from your phone"), so a request you did not make is visible. `control_id` may be only letters, digits, `_` and `-` (up to 64), and a link or a file over 4 KB is ignored.
- Separately, the app puts back the last good setup by itself, once, when the agent crash-loops (the point where it already stops restarting) or when the bridge has been down for five minutes while the agent runs, then restarts it. It runs `talos-app restore-last-good --yes --newest-start`, taken from your `talos_app_command` or the login PATH, never from the agent folder. The menu line says which files it wrote and the date of the version; a quiet banner says it happened. If the restore fails, it stops there: no restart, no second try. The one-restore limit resets after the agent has run ten minutes with the bridge up.
- New `talos-app restore-last-good --newest-start`: uses only the newest version saved after a healthy start (never an older one, never a restore backup), says "Nothing to do" if the folder already matches it, and prints one `restore-last-good: restored <files> from the version saved <date>` line. It cannot be combined with `--version` or `--file`.
- Your Stop at the Mac wins: a phone request while you have stopped the agent is ignored (the menu says so), and a Stop pressed while a restore runs is not restarted over. The five-minute bridge-down count only runs while the Mac is awake and after the bridge was seen up in this start, so waking from sleep or an old `status.json` does not restore. If a phone restart or an automatic restore lands on the dev-channel warning, the app posts "press Enter at the Mac" to your default thread.
- Security: the agent can also write `agent-request.json`, so it can make the app restart the agent (at most every two minutes), and it can write the saved versions the automatic restore reads. See "The agent as the attacker" in `docs/SECURITY.md`.

## Restart or restore the agent from your phone

- Settings → Agent has a new Restart agent button that asks your Mac to restart a stuck agent without going through the agent; with the Mac offline the screen says recovery needs the Mac app running. Putting back the last good setup is done at the Mac (the Talos menu or Terminal), and the screen says so: the Mac cannot tell a restore the phone asked for from one the agent asked for. An old app that still sends a restore gets a plain "this needs the Mac now". A success message means the request was handed to the Mac app through a request file (the file's rules are in docs/bridge.md); the Mac app's side of that file is not part of this change. The guards deny the agent a write to that file. Update order: the relay first, then the bridge, then the apps (an older relay refuses the new frame and nothing happens).

## Apps ask before sending a message

- A message an app wants to send, or its request to go full screen, now waits for your tap on a sheet fixed to the bottom of the screen that names the app and shows the text, with Send (or Allow), Dismiss and Stop asking; nothing behind the sheet takes taps, the main button ignores presses for the first 600 ms, and an app's write always gets its card, even in trust mode.
- Update order: the relay and the bridge read `app.request` strictly, so update the relay first, then the bridge, then the apps. An old relay or old bridge refuses a message from the new app (it fails closed: the message is not sent) instead of sending it unconfirmed.

## Locks and tripwire

- Commands that approve devices or change keys (`enroll`, `devices`, `rotate`, `trust on`, `memory init`, `apps scan`, `install-ask-rules`) now run only in Terminal, `talos-app install-guards` adds opt-in guards that stop the agent editing the never-change list, and the Inbox warns you, naming the fields, if the device list or security settings change outside Talos, or if the tripwire's own record is tampered with. These are speed bumps against a careless or misled agent, not a wall against one set on getting through; `docs/SECURITY.md` lists what still gets past them.

## Tool prompts on the phone by default

- New installs (`talos-app init`) start with tool prompts as approval cards ON, and existing installs keep their setting, even if it was never set.

## Mac app microphone

- Mac app: dictation, voice notes and live calls can use the microphone in the Talos window (the web view refused it before). Only the Talos page gets it; a refused microphone now points at macOS System Settings.

## Mascot fixes: Quick Compose and going home

- Opening Quick Compose (the hotkey, the menu bar or the app menu) now stops the mascot's walk first, so the compose box opens beside him where he stands instead of beside a spot he is about to leave.
- If a walk is cut short while your pointer rests on him or on his home spot, he used to stay up to 176 points off it. Now, once the pointer is away from both places and nothing is open (no bubble, tray, reply card, controls, right-click menu or compose box, no drag, no call), he goes home on the next 2-second refresh. He never moves while the pointer is on him or on his home spot, and a Dock or Space change alone never sends him anywhere.
- Checked with unit tests only; none of the Mac window tests were run for this change.

## Mac polish 3: Quick Compose lines

- Quick Compose no longer says "Your text is kept." over an empty box. If the page refuses your Send after you emptied the box, it still says "Talos didn't take that (is it open and signed in?)." without the second sentence. "Talos went away before answering" also still shows over an empty box, because that message may have gone.
- Quick Compose keeps its short lines when the page changes while it is open: "Sent. Your newer text is kept.", "Pick a thread." and the other lines a Send leaves. A thread that is gone, no threads listed, or being signed out still replaces them. Opening the panel again clears those short lines, but the warnings stay across a reopen: "didn't take that" until you type or send again, "went away" until you empty the box or a Send is taken.
- `node scripts/size-report.ts --refresh-budget` now also drops listed files and functions that are at or under their limit, as AGENTS.md says, instead of keeping them at the lower number.
- Checked with unit tests and the fake-session tests only; none of the Mac window tests were run for this change.

## Review follow-ups, batch 5

- A note that something can't be shown by this version now stops at three per conversation; when only one dictation recording is too big for what is left of today's limit, the app works out from a number the relay sends how much is left and says so, and "used up" is kept for when none is. `talos-app restore-last-good` writes through a setup-file link (say, into a dotfiles folder), keeps the link, and prints the real file it wrote; it refuses a `.claude` folder link that leads outside the agent folder, and a broken file link whose target is outside (it names the saved copy to copy by hand). When the push check runs out of time on the type check, it still prints the type errors it found and says the push continues.

## Setup file follow-ups

- Running `install-mcp` again keeps env keys you added to the `talos-app` entry in `.mcp.json`; `talos-app restore-last-good` now refuses, and says what to do, when `.claude` is a link to a folder outside the agent folder; and the 3 newest saved start versions are always kept, however many restore backups pile up.

## Run, dictation and note follow-ups

- A Run the relay dropped now says it did not reach your Mac instead of "Sent to your Mac"; dictated words no longer move focus into the message box on a phone or tablet in a browser or Home Screen (so the keyboard does not pop up); and the "update the app" note only goes into a thread in the thread list.

## Mac follow-ups: Rounds, Quick Compose and the start question

- The longer Rounds walk no longer sets off while the mascot cannot be seen (screen asleep or locked, or its panel covered by another window). A Rounds walk that comes due then is skipped, not put off until later.
- Quick Compose stays current while it is open: when the thread list changes, you sign in or out, or the page reloads, the thread picker and the line under the box update, and a draft keeps the thread it was written for.
- Quick Compose keeps "Talos didn't take that" through a refresh while you are signed out, so it is still there when you sign back in. Typing or the next Send ends it.
- The Mac app puts back its question about the dev-channel warning ("press Enter", or why a restart was not confirmed) when that warning returns after the start had been reported as stalled, instead of a general dialog warning.
- Checked with unit tests and the fake-session tests only; none of the Mac window tests were run for this change.

## Thread names that clash with built-in names

- A thread named "Constructor" now gets the id `constructor_thread`. Before, its id was a name every object already has, and the thread list could crash on it. The same goes for threads the agent creates.
- A thread already saved with the id `constructor` keeps working: the bridge starts, the app opens it, and its unread count stays right. Only new threads avoid such names, whether made from the app, by the agent or by a settings change.
- When the daily dictation limit is used up, the message says so and suggests sending a voice note; when some is left it still says to try a shorter one.
- A note about a card this version cannot show now lands in the card's own thread on the first connect, not in the default one.

## Undo a broken customization

- New `talos-app restore-last-good` (also `talos restore-last-good`): after each clean start the bridge saves the agent folder's `.mcp.json` and `.claude/settings.json` / `settings.local.json` as a new version in `$TALOS_APP_HOME/last-good/` when they differ from the newest one, and keeps the last 10. Only files that parse and have the right shape are saved (regular files up to 1 MB), so a broken file never replaces an older good version. The agent folder comes from `TALOS_AGENT_DIR`, which `install-mcp` / `install.sh` now write into the `.mcp.json` entry (run the installer again on an existing setup; without it nothing is saved and the bridge log says so). The command lists the versions with their dates and files and restores the newest one that differs from what is there now, or `--version <n>` / `--file <name>`; it writes into the agent folder recorded in the version, saves the files it is about to replace as a new version first (so a restore can be undone), refuses a file that changed while it waited, names the files it wrote even when one fails, moves aside (after the y/N) a setup file that exists now but is not in the chosen version, keeping its content in that backup, and asks y/N unless `--yes`. `doctor` warns when the `.mcp.json` entry has no `TALOS_AGENT_DIR`. Owner only; the agent is asked about it on the phone like `rollback`. Tested with unit tests and the real server process; not tried against a live Claude Code.

## Dictation limit message and update notes

- When a recording does not fit in what is left of the 24-hour dictation limit, the message now says that recording is too long for what's left today and suggests a shorter one or trying later, instead of saying the limit is used up. The "update the app" note is now capped at 20 per session, is placed in the default thread when the thread is not one this app knows, and a reload no longer adds a second note for the same card. A thread named like `constructor` can no longer stall catch-up. Checked with unit tests only.

## Mac mascot and Quick Compose follow-ups

- The mascot no longer sets off on a short walk while it cannot be seen (screen asleep or locked, or its panel covered by another window); it waits and tries again later, as it does for other things in its way.
- If you return while it waves to nobody, the wave now stops, like its other small things.
- When a walk stops because the pointer is over where it stands, it stays there instead of jumping home, so the pointer does not stay stuck "inside" it after the window moves away. If the pointer is over its home spot instead, it also stays, as before.
- Waking the Mac starts the wait for the next short walk over, as it already did for the small things.
- Quick Compose: Send is now off for a message that is only spaces or too long, and the line under the box says why. The line for a draft whose thread has gone now also says to pick a thread to send it. A reason left from a refused Send no longer stays in front of the "Talos went away" warning while you type; that warning still stays until the box is emptied or you send. A message the page did not take keeps saying your text is kept even when Send is off for another reason.
- The Mac app puts back its earlier question ("press Enter on the dev-channel warning", or why a restart was not confirmed) instead of a general dialog warning when that dialog comes back after another dialog was dealt with.
- Local CI: a cancelled run of the iPhone job now shuts down the simulator it had to start, as a finished run does. Tested with stand-in tools only.
- Checked with unit tests on a fake clock only; none of the Mac window tests were run for this change.

## Bridge follow-ups

- A card queued while the relay was unreachable and then refused by an older relay now tells the agent to update the relay, not just to send it again. `memory reindex` now refuses when the memory browser is off and swaps in the new index in one step, so a live search never sees it empty. The docs now say plainly that the ask rules are a speed bump, not a boundary: an agent that tries can get past them with other spellings, and rollback stays safe because it shows what it will do, keeps a backup and can be undone. A `memory reindex` that fails partway now keeps the old index and exits 1. Checked with unit tests only.

## A newer card or message type is no longer dropped without a word

- When the app meets a frame type or card kind it does not know (a newer relay or Mac), it now adds one plain note to the thread: "Something arrived that this version of Talos can't show. Update the app to see it." Once per item, and no more than one per thread for the same kind in a session, so a reconnect does not repeat it. A malformed card of a kind the app does know is still refused with no note. If an older relay refuses a card kind it does not know, the agent is now told the relay needs an update. Checked with unit tests only.

## Map and cleanup

- Added `docs/CUSTOMIZE.md` (where to change a theme token, a setting, a card kind and an agent tool), `docs/protected-paths.txt` (files a customization must leave alone) and a short `CLAUDE.md` that points to `AGENTS.md`.
- Removed the reference copies under `third_party/hermes`, `third_party/openclaw` and `third_party/claude-plugins`; their licence text and attribution now live in `THIRD_PARTY_NOTICES.md`. Removed unused screenshots from `docs/screenshots`.

- New `talos` command, a front door over `talos-app` (which keeps working as before): `talos commands --json` lists each command, what it does and whether the agent may run it (a mark only; nothing enforces it yet), `talos doctor --json` returns the doctor checks as rows, and `talos status` and the rest run the same handlers as `talos-app`. There is no `talos` on your PATH yet, so for now run it through bun: `bun run apps/bridge/src/talos.ts <command>`. Tried with unit tests only.

## Local CI runs only the jobs a change can affect

- A push or pull request now runs only the CI jobs its change can reach. Web, docs and `CHANGELOG.md` changes skip the Mac app and iPhone jobs; bridge and relay changes skip them too; a desktop-only change skips the browser job and the iPhone job; a mobile-only change skips the browser job and the Mac app job. A change to the protocol, testkit, scripts, the lockfile or root config, or to any path the table does not name, runs everything.
- A skipped job is posted as `local-ci/<job>` success with the words `skipped: no affected files`, never `passed on`. The change is compared with the last commit whose jobs were all green (the inner commits of a push have no status, so it is not just the parent); if that commit was red, partly reported, or cannot be found, or GitHub cannot be read, every job runs. `ci-runner.sh verdict` counts those words (and only those, never for `check`) as a green commit and lists the skipped jobs apart.
- A manual run of the runner (`workflow_dispatch`), `--full`, `--jobs` and `--no-status` never skip, and neither does a run with `TALOS_GUI_TESTS=1` or `TALOS_CI_FORCE_DESKTOP=1`. A rerun of a commit that already has `local-ci/*` statuses (the GitHub re-run button, `ci-local.sh --ref <sha>`) runs every job, so a skip can never cover a failure the first run found. There is no nightly full run yet.
- The mobile job's simulator time limit is now 600 s instead of 900 s, so its worst case (2880 s, the simulator steps only) is under the 3600 s a run waits for the `suites` lock; before, a run waiting behind a hung simulator could give up first (worst case 4080 s).
- Looked into the browser job's length: a 3.5-minute run with 9 workers was a red run that stopped before the end-to-end suite, not a faster one. No change; the findings are in `docs/CI-LOCAL.md`.
- Tested with a fake `gh` and throwaway repositories only; not yet seen on the real runner.

## The Mac mascot is no longer just standing there

- While idle and awake the figure now moves all the time: it rises and settles a point every few seconds, blinks every 3 to 8 seconds (it was every 8 to 20), and does a small thing every 12 to 35 seconds (stretch, scratch, tinker, sit, a little wave, a look around), never the same one twice in a row. That used to be once every 1 to 3 minutes. It no longer naps or stumbles as one of these; it still dozes off only when really asleep after 30 minutes untouched. Left alone, the pauses get longer: 1.5 times after 5 minutes, 2 times (the most) after 15.
- Every one to three minutes it also walks a few steps along its line and back, using the running clips. It never sets off with the pointer near it, with the tray, compose box, controls, a bubble or a reply card open, while you drag it, during a call (the microphone is in use), while it talks, or in the quiet window; hovering, clicking or dragging stops it where it stands, and any other reason to stop (a call, a new state, a screen change) sends it home unless the pointer is over it or over its home spot. Rounds are unchanged.
- "Rounds and little moments" off in Mac settings (on by default) now stops the small things, the walks and Rounds. The rise and settle, the blinks, the ember, his direct reactions (a hop for a reply, a click, being dragged) and dozing off and waking up all stay. Reduce Motion and Low Power Mode still show a still picture, as before.
- Only the Mac app was changed. The timing is checked with unit tests on a fake clock; the real motion and its CPU use were not watched on a Mac yet. The figure's idle bob steps twice every few seconds in time with the glow, with no smooth animation, to keep WindowServer quiet.

## Bridge follow-ups before going public

- A scheduled session job is now timed out at Chronos's own `timeout_min` (read from its config file, with Chronos's own defaults of 40 and 45 minutes for anything missing or unreadable, a leading `~` in the path expanded, numbers written as text accepted, never below one minute), held a minute under `stale_claim_min`. Before, a fixed 60 minutes let a healthy run on the default 40/45 settings show "A background run is stuck" at 45 minutes.
- The rollback ask rules catch the spellings an agent can use (`"talos-app" rollback`, a quoted path to `cli.ts`, `pnpm cli rollback`, extra spaces, a quoted `"rollback"`) and no longer ask on a `git add` of rollback.ts or a commit message that mentions it. `talos-app doctor` now also reads `.claude/settings.local.json`, counts the older `Bash(git push:*)` spelling, and says when rollback has no card rule.
- `talos-app rollback` tells you when recorded versions exist but are not in your branch's history (after a rebase), refuses, changing nothing, when any file or folder of yours (ignored by git or not, including odd names and dangling links) sits where the older version has a tracked file, and puts a branch back with `git switch` so a tag of the same name cannot leave you detached.
- More than ten files sent together now all reach the agent (the rest are named in the text), and a long backlog after the Mac was offline is split into several notifications of at most about 256 KB each (a guess at a safe size), each marked read only after its own part is handed over.
- The note shown after a damaged history is set aside now says a message waiting for a thread's own session, not yet read by it, is lost and should be sent again.

## Cards and page leaving: clearer failures, no hidden characters

- A card error with no details from the relay now says "Didn't hear back. Check whether it ran before trying again." instead of "Something went wrong (internal)".
- Card button labels, the title of a collapsed, sending or altered card, a card's result and note, and its Details pane now show invisible or direction-changing characters as visible tokens, like the rest of the card.
- A download link no longer makes the app think the page is leaving, so a replaced app file after an update still reloads by itself.
- Checked with unit tests only. The other parked findings were not done, or were already fixed; see the branch notes.

## Quieter after a declined device, steadier digests, and truer card updates

- A browser or Home Screen app the Mac declined no longer gets push notifications; its subscription is ignored until the device is approved. A digest batch that fails to send no longer holds back the batches behind it, and a failing step in the relay's periodic work no longer skips the steps after it.
- An approved card whose note to the agent is still being written no longer ends up showing "resolved" after it was already marked failed. A card cut off by a restart while an app was running it now says it may not have run, instead of pointing to Schedules.
- Tried with the relay and bridge test suites; no real phone or Mac.

## One-tap dictation in the message box

- A new dictate button sits next to Send and the voice note mic whenever your relay has `OPENAI_API_KEY` set. Tap it, talk, tap stop (it stops by itself at 10 minutes, with a warning in the last minute). The words appear at the end of the box, after anything you had typed. You edit them and tap Send yourself; dictation never sends.
- The recording goes through your relay to OpenAI (`TRANSCRIBE_MODEL`, default `gpt-transcribe`). The relay keeps no audio and no words: they exist in memory only for that request, and logs hold sizes and status codes only. Limits: 40 dictations an hour and `DICTATE_DAILY_MAX_MB` (100) a day. See `docs/voice.md` and `docs/SETUP.md`.
- If it fails (offline, over a limit, OpenAI down or slow) the recording stays on the phone with Try again and Send as voice note; it is dropped when you leave the thread or are signed out.
- Tested with a fake OpenAI server on the relay and with the composer in jsdom. Not tried against the real OpenAI service, on an iPhone, or with a real microphone; the button's fit at phone width was not checked on a device.
- Fixed after review: the relay waits for OpenAI up to its own deadline instead of cutting off at 15 seconds, and cancels the call when you leave. The daily cap is kept in the relay's database and counts a call as soon as it is sent. Words are always added at the end of the box and never overwrite anything. A failed recording blocks Dictate, the voice note mic and the call button until you pick Try again, Send as voice note or Discard. A recording that stopped by itself keeps what it captured and says so. A signed-out answer ends the session in the app.

## The Talos window opens when the Mac app starts

- Starting Talos on the Mac used to show nothing but a menu bar icon, and it was easy to think the app had not opened. It now opens the main Talos window once each time it starts, including when it starts at login, as long as a relay address is set up. If you would rather it stayed in the menu bar, turn off "Open the Talos window at launch" in Mac settings, General (it takes effect the next time Talos starts).
- The decision logic and the setting are tested; actually opening the window at launch was not tried on a real screen.

## The Mac menu bar no longer flickers while the terminal window is open

- With the terminal window open, the Window and Help menus at the top of the screen kept jumping. Once a window exists, macOS adds a "Close All" item in the middle of the Window menu; Talos did not expect that, took the menu for a replaced one, rebuilt it, and macOS added the item again, over and over. Talos now only rebuilds the menu when items of its own are really gone, and rebuilds at most three times a minute (it writes one line to the log if it ever hits that).
- Checked with the real menu code and a pure-data test; the live app's menu bar was not watched.

## The iPhone app no longer reads past crash reports at launch

- At launch the iPhone app also asked the system for crash and hang reports it had already been given. Apple's documentation says that list leaves out earlier launches, so the read was not needed and is removed: the app takes a report only when the system delivers it. Whether the read ever sent an old crash a second time was never seen, and is not proven.
- Not tried on a real phone: the simulator never produces system crash reports. The iPhone shell's tests that only read the Swift source now check what each part does, and the ones that could not fail are fixed.

## The Mac app has a Terminal item that shows the agent inside the Talos window

- In the Mac app, the sidebar now has **Terminal**, next to Search, Memory and Settings. It shows the agent's live terminal inside the Talos window, so you can watch it and type to it without opening **Terminals…**. It is the same session: leaving the item or closing the Talos window ends only the view, and the agent keeps running in the background. The item does not exist in a browser or on the phone, and the Terminal screen is not a relay route: nothing the terminal shows or types goes to the relay.
- The separate **Terminals…** window works as before. If both are open they are two views of one session, and the agent's screen takes the size of the view you opened, resized or typed in last. If the agent is starting you see the same note the window shows until it is up; if it stopped you see its last screen. A Mac without tmux 3.2 or newer says so in the view and points to **Terminals…**.
- The view shows only when the window has room for 80 columns and 24 rows, so it never squeezes the agent's own screen (tmux keeps the size a viewer gave it, and a very narrow screen hides the dialog the app needs to confirm a restart). Below that, the page says so. A page message never gives the view the keyboard: you click in it to type. The view closes while a sheet or dialog is open, and when you sign out. A page the relay controls could still show the view; it cannot read or type into it (`docs/SECURITY.md`).
- Needs the matching Mac app. An older Mac app shows the Terminal item with a line saying to update it, and nothing else.
- Tried: the page and its messages in tests and a browser, and the Mac app's rules for where the terminal goes. Not tried on screen: the terminal over the real window, typing into it, resizing it, or two views at once.

## Error reports: honest times, no muting, and the Mac names its own version

- A report held for days (the phone was offline) now shows when it happened, not when the Mac got it. The hash in a built file's name is left out of an error's identity, so an unchanged chunk's new hash no longer opens a new problem (renamed functions in a rebuilt app still can).
- The relay and the Mac keep an hourly cap on their own errors that rolls, and say how many it held back (a warning in the relay log; one line in the Mac's daily notice). A superseded bridge stops filing, so two bridges never write one folder.
- Reports now carry the relay's version and the Mac's version. "Report a problem" starts a new report after each one is sent or saved on the phone (before, a second send could be dropped as a replay of the first, or replace the one waiting), stamps it with the time you press Send, and says when older queued reports were dropped. A report that failed before it was saved keeps its note and time for the retry.
- Tried with the unit and integration suites; not tried on a phone.

## Trust mode leftovers: longer sign-in records, the upload budget, and honest wording

- A sign-in longer than 45 days (`SESSION_TTL_DAYS`) kept its "why it ended" record for only 45 days, so a phone coming back after that wiped its unsent messages. The record now lasts 365 days, the longest a sign-in can be set to, so lowering `SESSION_TTL_DAYS` later cannot bring the wipe back.
- Files sent through a share link now stop at the daily upload budget you set (`MEDIA_DAILY_MAX_MB`), not a fixed 200 MiB; share uploads keep their own budget too.
- With trust mode on, a message that wakes a stopped thread session while limits are close (the 80 to 85 percent band) now says so in the thread, once, on the message that starts the session, as the Resume button already did. Settings → Thread sessions no longer says sessions are "paused" in that band; it says limits are close and sessions still start.
- Corrected wording: Pass through keeps nothing once the Mac has taken an event into Claude (an event collected in the quiet window waits for the digest, then an hour). The relay also kept a sealed copy of the event's frame (title, summary, sender, link) in its replay buffer for up to 7 days after that, and did not remove it when the hour ran out; it now drops the copy when the Mac reports the event or digest consumed, or within about two hours. A Mac that dies after taking a frame but before using it still gets it again; in trust mode the bridge may apply a settings proposal directly; archived threads still count toward the 40-thread limit; a sign-in's end moves forward each time it is used; the schedule and security docs now say schedule cards skip Face ID in trust mode. `docs/SECURITY.md` now states that an offline Mac leaves the relay on its last synced trust setting.

## The relay stops its background timers when it shuts down, and the end-to-end journeys cover more

- A relay that was stopped (a redeploy) left its once-every-30-seconds hooks check running on a closed database, so a later tick could log a false "hooks tick failed" error. With voice switched on it also left the hourly voice-usage sweep armed (first run 60 seconds after start). Both are now cleared with the relay, through the same stop hook every other module uses, and a test starts a relay with voice on and off, stops it, and counts the timers left (none).
- Quiet hours (Settings, Notifications): a time typed into the other box while a save was still running was thrown away when the save finished, so End snapped back and the saved window was wrong. The box you typed in is now kept and saved when you leave it.
- `pnpm drive` now says why a run is empty (a journey that fails to load, a `--grep` that matches nothing), refuses several journey names or flags it does not know instead of quietly running one, refuses extra words after `list` or `help`, repeats a flag's value in its hint (`-- --repeat-each 3`), treats a short flag (`-g`) as a flag, and puts the journey name on every line.
- New journey checks: the Chat notifications and Quiet hours switches change the config and whether a reply is pushed (the Quiet hours check waits for both times to be saved, and was run at 07:30 in the config's timezone, where the leftover 22:00 to 07:00 window cannot cover "now"); a tap held for a Mac that comes back after the card expired is not acted on; an approved card with no result stops saying "Working on it"; a revoked device is signed out and refused a new socket. A few existing checks that could not fail were fixed.
- Not reproduced: the Safari-only flakes in the Settings browser tests ("interrupted by another navigation"). A helper added earlier to wait for the router did not change the outcome in 360 runs and was removed, so no cause is claimed. If a CI test fails this way again, its full error text is what is needed.

## An altered card now shows its title with hidden characters spelled out

- A card the app judged "altered in transit" showed its title as received, so a direction override or an invisible character in it was obeyed instead of shown as a token. It now shows them as visible tokens. This covers the title of an altered card only; the other lines of a card (the Details pane and the labels) are handled on a separate change. The permission card and Home's card rows had no test for this; they do now.
- Test-only: the stand-in relay used by the app and bridge tests now refuses what the real relay refuses (an expired card, a wrong hash, a second tap on a decided card, a card whose hash is not its content, a media fetch with the Mac offline, a rotate signed by the wrong key, a device that is not the session's or not pinned), puts a card the Mac refused back to pending or expired and tells the apps, and does not reopen a decided card when the Mac re-sends its creation. Those cases now live in the shared relay contract, so they run against the real relay as well as the stand-in, and the real relay's answer is the reference. The stand-in is split into several files so none passes 1,000 lines. Tests of the Mac's own refusals (a wrong hash, a second approval) send the frame past the stand-in's checks, so the Mac is what says no. Other tests were tightened so they can fail: the push-failure card branch, the raw-payload wipe after the Mac takes a work event, push secrets in logs, the dead-Mac report running once, the unreadable-row digest note, `secure_delete` being on before a row is rewritten, and the failed-storage recovery screen. The health test button now reports a push subscription that no longer opens as a failed send instead of "nobody to alert". Unused imports and variables were removed.

## Mac app: warnings no longer vanish or repeat as the screen changes, and Quick Compose keeps its guard

- If a login or other dialog covered the "looks stuck" or "has not finished starting" warning and you answered the dialog, the warning was lost for good. It now comes back while the cause stands, and you are not told a second time.
- A dialog that replaces another one on the screen (login expired, then a folder-trust question, then login expired again) is now told as its own question each time. Before, the second login question raised nothing.
- A screen the Mac could not read for a moment (tmux timing out under load) no longer counts as "no dialog": it used to end the warning and raise it again a moment later. A screen that cannot be read at all no longer hides a start that never finishes or a session that dropped out of the agent list: those warnings still come. A read outage also no longer stops a healthy restarted session for "no registration notice": it cannot tell, so it warns instead.
- When Talos refuses to press Enter for you on a restart, the reason shown now follows the latest clear look at the dialog. Before, a screen caught half drawn could leave "two dialogs" as the reason for good. Nothing more is pressed, and you are not told twice.
- The old development-channels title left on screen after you pressed Enter no longer keeps the "press Enter" question open; the dialog counts only with its choices showing. In a pane too short to show the title, the dialog is reported as a question Talos does not know, so you are told and nothing is pressed for you (a row of text that only quotes the dialog is never taken for it).
- Quick Compose: when you send "a" and, while it is sending, type a second line, the second line is kept and only the sent text leaves (before, the whole box stayed, sent text included, when what you sent ended in a line break).
- Quick Compose: the line "Talos went away before answering. Check the thread before sending again." now stays while the box has text. Typing, closing and reopening the panel (also while the page reloads and lists no threads), picking a thread, and a Send that is refused or not taken no longer clear it; such a Send says why on a line above it. Sending again on purpose still works.
- Not covered: the "has not finished starting" time still counts from when the session started, so answering a question late can show that warning for a moment; and a page that stays open but never answers a send leaves Send off, because there is no signal for how long saving may take.
- Tried with the real supervisor against a fake Claude on a private tmux server and an owned terminal, and with the real compose panel against a web view that is never shown. Not looked at on screen.

## A Run button under shell code blocks

- A shell code block (or one with no language) in your agent's message now has a Run button. Tapping it is your approval of that script: it sends your own signed message, and the Mac, not the agent, checks it before your agent hears of it. It must be that one block and nothing else, signed within the last day (so it can arrive up to a day late), not from before a history reset, and for a block that has not run. A Run never joins a backlog note. Your agent runs exactly those bytes once and replies with the exit code and the output.
- One block, one Run, enforced by your Mac, from any device or screen. The Run names its block (the agent's message and the block's place in it), and the Mac remembers that block as run for 8 days; a second tap, from another device, a search result or after a reload, gets a plain line in the thread. A block whose message is over a week old is refused too ("That script is over a week old. Ask me to post it again."), so a block that can run is always one the Mac still remembers. A script your agent posts again is a new block and can run once. After a tap, a screen shows what its own tap did and no Run; after a reload it may show Run again, and the Mac refuses. A history reset forgets which blocks ran.
- A thread that has its own session gets no Run button, and the Mac refuses a Run for one with a plain line in the thread, whether or not its session is running.
- Run takes one tap only for a script of plain printable ASCII with at most 6 lines and 300 characters. A longer script, or one with look-alike letters, special spaces or accents, asks a second time. Hidden or direction-changing characters (blank-looking ones too) show as `⟦U+XXXX⟧` and turn Run off; so does a script over 4,000 characters. Words that merely say "Run exactly this:" are only words.
- The Mac does not check that the script came from your agent: the tap is what approves it. There is no Face ID on Run, by your choice: a thief holding your unlocked, signed-in phone could ask your agent to post a script and tap Run, past cards and Face ID. That phone can already message your agent as you.
- Run needs a Mac with this update; older Macs show no button. The Copy button on code blocks now sits above the code instead of over its top right corner. Your own typed messages are plain text, so a fenced block you type gets no Run button.
- Tried with real bridges and signed frames, and in a browser at phone width in both themes; not tried against a real Mac and agent.

## A thread session's decision that never got acted on is no longer silent

- When a card was raised by a thread's own session, your tap was passed to that session first and counted as told. If the session never picked it up and the Mac's main session then could not be told either, an approved card stayed approved and you heard nothing. It now ends as failed ("Your agent didn't get this, so nothing ran. Ask it again when it's back."), and a Kill or Ask for changes gets a note in the thread ("Your Kill didn't reach your agent. Nothing was running."). The same happens when the thread's own session is switched off while the tap waits. Nothing is sent later.
- If the session read your approval and then stopped before finishing (it crashed, was parked or restarted) without reporting a result, the card used to stay "Working on it" for good. It now stays open while the session is still running, and when the run has ended it ends as failed with "It may have run. Check before asking again.", and you get a note in the thread.
- A session that sent its result and then died before the Mac recorded it keeps the card as done; it is not failed afterwards. A file from shared material also no longer has its name in the plain fields of a 15-minute backlog notice.
- Tried with real bridges against a stand-in relay and a fake clock; not tried with a real thread session.

## A stranger's shared file name stays inside the wrapper

- A file shared with a share token reached the agent with its name in a plain field beside `trust=external`, outside the wrapper, and with no length limit. A file shared from the signed Share page had the same problem next to `trust=owner`, and also in the note when the file could not be downloaded and in the note posted in the thread. In both cases the name now appears only inside the wrapper, cut to 100 characters; a file that could not be downloaded is called "a shared file". The agent can still retry a Share-page file, and the retry answer no longer repeats any file name. A file you attach to a normal message is still named, cut to 100 characters too (it was up to 200).
- The shared page's link no longer rides in a plain field beside the message either (it is in the wrapper as before).

## `talos-app install-ask-rules` catches more spellings of rollback, and `doctor` tells an older install to run it again

- The rollback rule matched only the text `talos-app rollback`, so `bun run .../cli.ts rollback --yes` or the full path of the wrapper got no card on your phone. There are now two rules, one for the `talos-app` wrapper (bare or by any path) and one for the CLI file run directly. A rule matches the command text, so rollback started some other way (`bun -e`, a different file) is still not caught. Run `talos-app install-ask-rules --agent-dir <dir>` again to get them. Not tried against a real Claude Code prompt.
- `talos-app doctor` used to say "ask rules: ok" for any non-empty list. It now warns, and names the missing rules, when the list lacks any of the standard ones, so an install from before a rule was added is told to run the command again.

## Relay follow-ups: fewer false alarms, and nothing acknowledged that changed nothing

- A card you decided is no longer reported as lost. If your Mac took your decision, decided the card, and the relay never heard that the Mac passed it on, the relay still told you after 7 days that the decision "never got to your agent". It now says nothing when the card shows your Mac's decision, and sends no day-6 "wake your Mac" push for it either. To make that possible the relay now keeps a decided card for as long as a decision about it is still waiting for your Mac, where before it deleted the card 7 days after it was made, which could be before the decision came due. A card row that no longer opens counts as undecided, and no longer stops the other "not delivered" reports (for a decision made in the app and for an Approve tapped on a notification alike). When the relay gives up on a tap your Mac never confirmed and the card is already past its expiry, the card is now closed as expired, where it would otherwise have been put back to open and stayed open for good.
- Wording is true for a message your Mac took too. A message or voice note the relay gave up on now reads "did not reach your agent" instead of "Your Mac never got this message", and the day-6 push reads "Your messages have not reached {agent} yet. Wake its Mac today.".
- Unreadable inbox items are counted. If a stored inbox item no longer opens, the Inbox says "N items could not be read and are left out" (on Priority and Other, not Done), and the overnight digest your Mac gets ends with a "N items could not be read" line. Before, the item silently vanished from the list and the digest. The app's tab counts come from the items it shows, so they leave such an item out.
- An inbox change that applied to nothing (the item is gone, or a snooze time already past) is now refused with an error instead of being acknowledged as done, and other devices are no longer told about it.
- When the relay could not save an inbox change (a full disk, say), the app keeps the change and sends it again at the next connection or the next time you change an inbox item, where before it treated the failed save as done and never tried again. It does not retry at once.
- Not covered: older apps still treat any inbox error as final.

## Signing out empties the composer too, a replaced-key tab leaves your data alone, and problem reports tell the truth

- Every session end (sign-out, revoke, "sign out everywhere", an expiry, a sign-in over the session, or no reason given) now empties what the message box held in memory: the words of a send that failed after you left the thread, a prefill, files dropped on the chat, attachments and a quoted message. Before, a failed send's words stayed, and the next box on that thread showed them and saved them as a draft after the wipe. A send or an attach that was still going when the session ended no longer puts its words or files back afterwards, also when Settings is the one signing you out. Those words live only in that tab's memory, where nothing else (Discard, a sign-out in another tab, a new device key) can reach them, so they are not kept.
- A message you pressed just as a session expired (or was signed in over) is no longer lost, whether the end lands while it is being signed or while it is being saved: it stays in the queue, where the rules for queued messages apply (it goes out after you sign in with the same device key; with a new key it is removed and you are told). The app reports it as queued, so its words are not also handed back to the box. A voice note caught the same way keeps its recording on this device and uploads it again after you sign in, even days later, instead of keeping a reference to an upload the server will have removed by then; the text typed behind it still goes out after it. A recording made after a real sign-out is no longer saved on the device; after an expiry it still is, and is sent after you sign in.
- A browser tab that still held an old device key (the relay closes it as `device_changed`), or whose session this browser just signed in over (`signed_in_again`), no longer empties the saved chats, drafts and schedules that belong to the tab you are now using. It lets go only of what it held itself. The queued messages were already kept.
- An upload that was already going when you signed out no longer marks the next sign-in as signed out when its answer arrives late.
- A problem report sent while another report was being sent no longer says "sent" while it is still waiting; it goes out in the same run. A report an earlier run had refused no longer makes the form say yours was refused. A screenshot that cannot be uploaded now says why (signed out, rate limit, server trouble, or offline) instead of always "offline". A screenshot the server will never take (too big, wrong type, or not an image) is left off and the report goes without it, marked as shortened; before, the whole report was thrown away. A report that has to be tried again uploads its screenshot again: the server removes uploaded pictures after a while, so a saved reference could not be trusted.
- When the server is limiting reports, the form no longer says "goes out in 14 minutes": nothing was set to send it then. It says the report is saved and goes out when Talos next connects.
- Not covered: the report form line was looked at in a browser at 375 px in both themes, not on a real iPhone.

## A card approval that got no answer, or was not sent, says exactly that

- If you tapped Approve, Kill or Ask for changes and the request went out but nothing came back (12 seconds of silence, or the connection dropped or closed while it was being sent), the card showed the app's own wording ("The relay did not answer." or "Connection lost"). It now says "Didn't hear back. Check whether it ran before trying again." The card is otherwise unchanged, with its buttons, because the app cannot know whether your Mac ran it.
- If the request never left the phone (you were offline, or this device is not confirmed by your Mac yet), the card says so and "Nothing was sent." The offline case reads "You're offline. Nothing was sent."
- The app no longer claims what ran when it cannot know. An expired card used to read "Expired, nothing ran" (or "Expired: your Mac was offline, nothing ran"), also for a card that your Mac or another device had already decided. It now reads "Expired". The step-up and Face ID messages ("Something went wrong (502).", "Couldn't reach the server.", and a card that expired while you were confirming, which now says this tap was not sent) no longer say "Nothing ran", since an earlier tap or another device may already have approved the card. An error the app does not recognise says "Something went wrong."
- After a reconnect, a card that is not in your Mac's list of open cards is no longer marked "Expired" at once. The relay closes a card when it stores a decision (yours, or one from another device) and sends no update then, so the card being absent does not mean it expired, and "Ask again" on it could have led to a second run. It now stays as it was until your Mac's update arrives, and is shown as expired only once its own time has passed. A second tap on a card that was already decided gets "This card was already decided."
- Not covered: a relay refusal such as "This card expired. Nothing ran." keeps its wording. Tried with the real socket client against a stand-in relay and the card screen against a stand-in client, not on a real iPhone, and not looked at in a browser (a few words of text changed).

## `talos-app rollback` puts the Mac back on an earlier version that started cleanly

- If an update, or an agent's edit, breaks the Mac, run `talos-app rollback`. The bridge now notes the version it is running once the relay has answered after a start, and the command returns this folder to the newest noted version that is older than the one you are on. Run it again to go one step further back; it never returns to the version it left. It does not touch your messages, keys, devices or settings, and it does not move or delete any branch.
- It asks y/N first (`--yes` skips the question, for a card you approve on your phone). It stops without changing anything if the folder has changes you have not committed, if git is in the middle of a rebase or merge, or if the older code would erase or not read a setting in your `config.json` (`--skip-data-check` goes anyway). `rollback` itself starts even when an update left the packages half installed, but the settings check needs them and refuses; `--skip-data-check` is the way through.
- `talos-app install-ask-rules` now also asks you before an agent runs it. If you ran that command before, run it again to get the new rule; without the rule an agent in bypass mode can run it with no card.
- Not covered: reaching the Mac from the phone when the bridge itself is down. Nothing on the Mac listens to the phone except the bridge, so that case still needs a shell on the Mac (see `docs/SETUP.md`, "Going back"). No Talos button does it yet. Only `config.json` is checked against the older code; history, devices and keys are not.

## Quick compose no longer loses or doubles what you send

- The Mac's quick compose box now waits until Talos has signed and saved your message before it clears your text. Before, the page said "yes" as soon as it received the message, so if saving then failed (for example the device key or storage was not available) the box was already empty and the words were gone. Now a failed save leaves your text in the box with "Your text is kept." and Send back on.
- This needs both halves. The page now has a second door for the Mac app to ask through, and keeps the old door unchanged, so a Mac app you have not rebuilt yet works exactly as before (it clears your text when the page has received the message, as it always did), and a rebuilt Mac app with an older page does the same. Rebuild the Mac app (docs/desktop.md) to get the wait.
- If you keep typing after pressing Send, the answer for the first message no longer wipes it. When your sent words end at a line break and you went on below, only the sent words leave and the rest stays, with "Sent. Your newer text is kept." Any other change to the box (a different note, even one that starts with the same letters or words) is left whole; nothing is cut out of it. If the box holds nothing new (empty, or just extra spaces), it clears as usual.
- While a message is waiting for its answer, Send stays off, even if you open the box again or press Command-Return, so one press is one message.
- If the Talos page goes away before it answers (a reload or a crash), the wait ends and your text is kept. The page may have saved the message first, so the box says "Talos went away before answering. Check the thread before sending again." instead of inviting a plain retry.
- The box also treats only a real "yes" from the page as a yes. The real Talos page never answered anything else, so you will not see this change; it is covered by tests.
- Not covered: the real Talos page was not driven from the Mac app; the Mac tests use a stand-in page that answers the same ways, and the page side is tested on its own. A page that stays open but never answers still leaves Send off. If that happens, copy your text out of the box first, then reload the Talos page or restart Talos; the text in the box is not kept across a restart.

## One failed hook delivery no longer blocks the ones behind it

- When the relay stored a webhook event for your Mac but the write that queues it failed (a full disk, say), every retry then failed with "UNIQUE constraint failed: core_events.frame_id", and every later event waited behind it. The relay now stores the event and its queue entry in one step, so a failed write leaves nothing behind and the retry is a first try. A retry of a hook event or digest that finds the frame an older version stored without its queue entry finishes that entry. An event that cannot be sent no longer stops the ones after it; it is retried on every pass. The one-step store covers every frame the relay queues for the Mac. Only hook events and digests may retry under the same id; any other frame with a repeated id still gets an error.
- Your inbox and thread get each event once. If a save fails after the event was already shown (or the relay stops at that moment), the retry no longer adds a second inbox item or timeline line.
- The overnight digest keeps its id when it is retried, so your agent gets it once. Events collected after a failed attempt go out as a separate digest.
- The Mac gets each hook event once: a retry of a frame that is already queued does nothing, and one the Mac has already acknowledged is not queued again. If the relay loses both its note that the Mac took the frame and its own sent-mark, it queues the frame once more; the Mac recognises the id and drops the repeat (checked with a test).
- Not covered: events are still removed from the relay after the buffer window (7 days by default), and work events kept only as pass-through after one hour, even if they were never sent. When one event has to be retried, later events can reach the Mac before it. The relay remembers an event's inbox save for 8 days, so a buffer set longer than that could repeat one that was stuck longer.

## A message your Mac took but never passed to the agent is no longer lost without a word

- If your Mac took a message, voice note or card decision and then went down before passing it to the agent, nothing told you when the relay finally dropped it at 7 days: the message kept saying "sent". It now gets the same treatment as one the Mac never took: the day-6 "wake your Mac" push, and a "not delivered" mark at 7 days (a card decision gets a note that it reached the Mac but not the agent). Rarely a message the agent did receive is marked too: if the Mac's "passed on" confirmation was lost with the connection and the Mac then stayed away until day 7. Any reconnect before then corrects it.
- Only applies once your Mac has passed at least one message to the agent, which tells the relay it reports in two steps. An older Mac app that only confirms receipt is treated as before, so it is not told a message it handled was lost. No database change.
- Not covered: a Mac that took a message and went down before it had ever passed one to the agent is not marked (the relay cannot yet tell it from an older one).

## A failed send keeps your words, your attachments and a clear message

- If you switched to another thread while a message was still sending and it then failed, the words were lost with no sign. They now come back into that thread's box, with "Couldn't send. Your message is still here.", when you return. A failed send also keeps files you attached while it was in flight, and a slash command that fails on the phone keeps what you typed after it, as a failed message already did.
- Sent text no longer comes back after Send when a dictation tool wrote it into the box without a keystroke, or when text changed while you were recording a voice note.
- A card that cannot be saved or sent now shows the relay's own explanation when it gives one, instead of "Something went wrong (internal)".
- Words from a message that failed while you were away are no longer overwritten while they wait for you to come back: not by "Ask" on an inbox item or a schedule, by Help, or by a second failed message. Once they are back in the box, a later Ask replaces the box as it does for any draft. They all come back together, the sent words first and what you typed since after them.
- A slash command such as /compact typed while you are offline stays in the box. One that timed out does not come back, because the Mac may have received it.
- A long unbroken line in a card's error message no longer stretches the card page sideways on a phone.
- Not covered: the composer is checked in jsdom at the component level only, with no real dictation tool or iPhone. The card error line was checked at 375 px in Chromium and WebKit.

## A command for agents to drive the whole product end to end

- `pnpm drive <journey>` runs one whole-product journey on the real stack (the built relay, the real bridge, a fake Claude and a real browser) and prints one line per step, with the relay and bridge logs and the trace path when it fails. `pnpm drive list` names them, `pnpm drive all` runs every one, and `--no-build` reuses the builds already made. The journeys: approving while the Mac is away, editing a card and approving it, a message queued when the app is killed, a relay restart that keeps the relay down past the Mac's failed reconnects, with messages and replies in flight and a tap held at the relay through the restart, revoking a device from Settings, and the settings switches. This is for people and agents working on Talos; nothing changes in the app.
- Not covered: Chromium only. No iPhone, lock screen or real push. The relay restart is a clean stop and start, not a crash.

## The Mac app no longer keeps a false "Talos needs you" after a slow start, and no longer waits forever after you press Enter

- If Claude took long to start and showed a prompt Talos did not recognise, the menu said "Claude has not finished starting; look at the pane". After you answered and the session ran, that warning stayed for the rest of the launch, and the status icon showed needs-you on a healthy session. It now clears once the session is running.
- After you pressed Enter on the dev-channel warning (first start, or Restart session), a start that then never showed the "channels registered" notice stayed on "press Enter on the dev-channel warning" with no end. Once that warning is gone from the pane, the start now runs out its normal wait and says it has not finished starting.
- The Mac GUI test run (`apps/desktop/scripts/gui-tests.sh`) no longer counts a suite as passed when all its tests were skipped. The two suites that need their own setting (a page address, a screenshot folder) are listed as skipped.
- Not covered: the GUI test runner was only exercised with a fake test command, plus a real run of two suites, not the full 28 suites.

## Errors reach one place a fixer can read, and you can report a problem from the app

- When the app, the relay, the iPhone app or your Mac's bridge hits an error, it is now written to a folder on your Mac (`problems/open` inside the Talos folder), one file per kind of error with a count, the versions and a short stack. A line appears in your Inbox the first time a new kind shows up, with an id, where it came from and how many times. Nothing starts a fix by itself, and the agent is not woken: you or the lead decide what to do. On the Mac, `talos-app errors list`, `show` and `close` read and close them.
- Settings > Health has a new "Report a problem" button, and the crash screen has one too. It takes a note and an optional screenshot (pictures only, up to 5 MB), and shows exactly what will be sent before you send it. Offline, the report is saved on the phone or browser and goes out by itself when the connection is back. It is wiped when you sign out.
- No message text, card text or thread name is sent: error messages that quote what they choked on are cut at the quote, and the Mac checks again. Repeats of the same error are counted, not resent (once per 10 minutes, 20 a session); Health says how many were held back. The limits are 30 reports an hour, a folder of 200 files and 100 MB (the oldest closed one goes first), and five Inbox lines an hour with one line a day if some were left out.
- The iPhone app now keeps the system's crash and hang reports and sends them the same way.
- A Mac whose problem folder is full no longer refuses a report you wrote: it is filed even over the 200-file cap, and only automatic reports are turned away. A file that cannot be deleted no longer makes the Mac spin while it looks for room.
- The relay and the Mac's bridge send at most 20 automatic reports in any one hour, not 20 for as long as they run, so one error repeating all day cannot silence the rest.
- The report text is cut to length before it is scrubbed (a 100 KB error used to freeze the page or the bridge for seconds), and quotes inside quotes, such as the input a JSON error prints back, no longer leave words of it behind.
- The report queue in the browser has its own small database (`talos-app-problems`). The main one (`talos-app`) stays at version 2, so putting an older build back still opens your device key and outbox. Going back to an older build leaves the report queue's database unused; it holds only unsent reports.
- Not covered: the iPhone app's crash path was compiled for the simulator but not run on a phone, and the crash sample is built from Apple's documented format, not captured from a device. Whether the Inbox line pushes or stays quiet during quiet hours was not tested.

## Queued messages survive more of the ways a send can go wrong

- A message that was being sent the moment your session ran out of time is no longer deleted: it stays queued and goes out after you sign in. A sign-out still removes it.
- A message you discard while the app is sending it is now really gone: it is not sent and does not come back after a reload. Tapping "Retry" while the app is already sending the same message no longer leaves a second copy behind.
- A message the app could not mark as sent (the phone's storage was full for a moment) is tried again on its own after a few seconds, instead of waiting for the next reconnect.
- Text you send after a voice note that has not uploaded yet now waits for the voice note in that thread, so they arrive in the order you made them. Other threads and a question in a live call are never held up.
- A voice note that cannot be uploaded (the server refuses it, the daily upload limit is used up, the recording cannot be read) no longer holds the text behind it for ever. After three tries in a row on a connection that stayed up, it shows "Failed, tap to retry" with Delete, the recording is kept, and the text goes out. Tap retry to try again with a full set of tries.
- A voice note recorded while another one is uploading is now uploaded as well, without waiting for the connection to come back. One that is stuck no longer stops notes in other threads.
- Text typed in the moment between a voice note being signed and sent no longer arrives before it, including a note that was lost with a connection that dropped as it was sent.
- A voice note that was uploading when your session ran out of time and you signed back in is now sent on the new connection, instead of waiting for it to drop and return.
- A voice note that waited more than 7 days to send now shows as failed, with a line saying the recording is gone from the server, instead of being sent pointing at a deleted file. Discard it and record again.
- A message saved by an older version of the app now counts its "may already be delivered" time from when it was signed, not from the first resend.
- Not covered: the 7 days is the relay's default for keeping uploads; a relay set to keep them longer still fails a voice note this old.

## Sign-in and start-up no longer trap you or lose queued messages

- If this device's storage will not open, the app now shows "Talos can't open its storage" with **Try again** and short instructions for clearing this device's data: in a browser, clear this site's data in the browser's settings (close Talos in every other tab first, because it affects every Talos tab in that browser); in the iPhone app, delete the app and install it again; in the Mac app, use Forget this Mac. They say what that deletes: unsent messages, voice notes, chats saved on this device and this device's key, so you pair the device again. While the storage is still opening, a "Taking too long?" button sits under the logo from the first moment (no timer decides when) and leads to the same screen. If storage never answers, nothing is deleted on its own: you can wait, try again, or follow the instructions. There is no in-app Reset: a delete the page asks for can wait behind other tabs, and the browsers differ on whether it is still alive after the page closes (a review found Chromium keeps it and WebKit drops it), so the app could not tell.
- A tab that was left holding an old device key no longer wipes the unsent messages of the newer key when it reconnects: the relay now closes it with the reason `device_changed`, and the app keeps the queue for that reason. An older app that does not know the reason still wipes, as before.
- Signing in again after a device's first proof no longer wipes the other tab: the tab you were using now ends as "signed in again" (queue kept) instead of "replaced". A device revoked, or "sign out everywhere", after a tab was signed in again now wipes that tab's queue as it should.
- A voice note that was signed again late (say at day 6.5) is now counted as old from the first time it was signed, not from the later signing. Before, one whose write was lost could be sent again at day 8 and show "sent" when its recording was already gone from the server. It is now shown as gone, and the text queued behind it goes out. This needs the Mac app updated, because only a Mac that understands the original time gets it; for an older Mac the age is counted as before.
- If the device's storage never answers while the relay cannot be reached, the app no longer sits on the logo with no buttons: after the same 8 second limit as the server check it shows the offline screen with **Retry**, and Retry works again once you are back online or the storage answers.
- On the iPhone and Mac apps the stuck-storage screens now say to restart the app first (there are no other tabs there), and in a browser the instructions put "close Talos in every other tab" before the clear step.
- A sign-out wipe that could not finish after your session only expired now says "Your session ended ... Your unsent messages are kept" instead of "You signed out here".
- Signing in again while another tab is open no longer lets that tab wipe your unsent messages: the relay now says the old session ended because you signed in again, and the app keeps the queue for that reason, as it does for an idle expiry. An older app that does not know the reason still wipes, as before.
- "Sign out everywhere" is now one step on the relay, so a failure partway no longer leaves sessions ended under the wrong reason.
- A message that waited so long it had to be signed again used to look brand new to the agent. The agent is now told when you wrote it. This needs the Mac app updated: the app adds the original time only for a Mac that says it understands it, so an older Mac still works but shows the later time.
- Changing an inbox item (done, snooze, priority) is now confirmed to the app only after the relay has saved it. A failed save gives a retryable error instead of a false "done".
- Not covered: the recovery screens were checked in real Chromium and WebKit at 375 px in both themes (a stuck open and a refused open), not on a real iPhone or in the Mac app. The iPhone and Mac instructions were not run on a device: the code shows the iPhone shell loads the relay page in a web view and that Forget this Mac wipes the Mac app's site data, but that deleting the iPhone app clears the web view's data was not tested. Late-signed messages that arrive in a batch of backlog items do not carry the original-time line yet.

## The Mac bridge starts with a damaged history, tells you about a lost attachment, and retries a schedule it could not record

- If `history.sqlite` on your Mac is damaged, the bridge used to stop at start-up and your phone went quiet. It now reads the whole file first (a read error there, such as EIO or no permission, leaves the file alone and the bridge refuses to start), then runs one whole-file check. If the check fails, the search tables are dropped and rebuilt from the messages when that makes the check pass; your history stays. Anything else moves the damaged file aside (as `history.sqlite.corrupt-<time>`, with its `-wal` and `-shm`; nothing is deleted), starts with an empty history, and posts a note in your thread and to the agent. Messages work as before. Older messages are not searchable until the kept file is restored by hand, replies not yet delivered to the app are lost, and a card that was still waiting may need to be sent again. Nothing is copied from the kept file, so a recent message may arrive at your agent a second time; the note says so. A card decision cannot run twice, and neither can a control such as Clear: one you sent before the reset (or in the 2 minutes after, to allow for the phone's clock) is refused with a "send it again" answer. If the new history cannot be made (a full disk) the file is put back and the next start tries again. A file that is busy, locked, fails with an I/O error or cannot be opened is left alone and the bridge refuses to start. Garbled search data, even when it makes the check itself fail, is rebuilt and the history stays. Only the live bridge does this.
- A file you sent that the Mac could not download from the relay (relay unreachable or busy) used to vanish: the agent got the same "could not be fetched or verified" line as for a tampered file and you heard nothing. Now you get a note in the thread, the agent is told the download failed, and a new `retry_attachment` tool downloads it later against the same signed size and hash. A file that fails the size or hash check is still dropped for good, as before. A failure the Mac keeps is forgotten after 7 days, when the relay no longer has the file. A file shared with a share token is never named in a note or kept for a retry, and a thread with its own session is told to send the file again instead of being pointed at a tool it does not have.
- A scheduled job whose offer could not be written to `schedules-meta.json` (full disk, a folder in the way) was never offered again until the bridge restarted, because the unsaved offer stayed in memory. It is now taken back, and the job is offered on the next minute's check. A run that finished while the file could not be written still answers `recorded`, its "didn't finish" notice goes out once the file can be written, and the file catches up on the next tick.
- Added tests that fail if the relay-host check at sign-in is removed (the bridge signs only a challenge that names the host it dialled) and if the approved card file (`approved/<card>.json`) is ever written readable by anyone else than you. Both already held; no behaviour changed.
- Not covered: the damaged-file cases were made with real damaged SQLite files (text, header overwritten, cut off, pages of the main tables, the numbering table, the worker routes, the free list and the search index overwritten); a real EIO and a real disk-full were not produced, so a read that fails on one page and a new history that cannot be made stand in. A retried voice note gives the audio file but is not transcribed. The relay host check was tested with a stand-in socket, because a test cannot dial a non-local host name.

## A scheduled session run now gets 60 minutes before it is called failed

- A schedule run in your agent session was marked "didn't finish" after 40 minutes. Jobs that really take 41 to 47 minutes (a morning brief, a nightly memory pass) would have shown a false failure while still working. The limit is now 60 minutes. It is a fixed number: the schedule data does not carry the scheduler's own time-out, so a per-job limit is not read.
- Not covered: Chronos's `stale_claim_min` is set in its own config and not checked by the bridge; it needs to stay above 60 (the cutover config has 75).

## Opening a link or reloading no longer triggers a stray "New version available" reload

- When you left a page while one of its screens was still loading (tapping a link, opening the app from a notification, a reload), the browser cancelled that load. The app read the cancellation as "a new version was deployed" and reloaded the page itself, which could win over the page you were going to. It also used up the one automatic reload the app allows per minute, so a genuinely outdated screen in that minute showed the manual "New version available" button instead of fixing itself. The app now ignores a failed load once the page has started to leave. A screen that really went missing after an update still reloads by itself once.
- Not covered: found and checked in the browser app on WebKit at iPhone size with an automated loop (13 interrupted page loads in 1,440 before, none in 1,920 after). The iPhone app itself was not driven. If you refuse a "leave this page" prompt, the app will not auto-reload for an outdated screen until the next load, and shows the Reload button instead.

## Inbox and webhook text is encrypted in the relay's database

- Inbox and webhook text (email subjects, senders, chat text) is now encrypted at rest like messages are. New items are sealed as they arrive. Items already stored are sealed 500 at a time on the relay's 30-second housekeeping tick, so a large backlog takes a few minutes; they stay readable throughout.
- Old plain text is overwritten in place as each row is sealed, but copies can survive in unused pages of the database file, in its write-ahead log and in any backup or snapshot of the volume taken earlier. Treat those as readable until the seven-day buffer has passed.
- Rolling back: going back to the previous release is safe. Going back further, to a build from before the relay could read sealed items, makes the inbox fail to load items stored after this update.
- Not covered: the one-line summary the agent writes on an inbox item is still stored as plain text.

## Push and card safety fixes

- Revoking a device (in the app or from the Mac) or signing it out now also stops the browser and Home Screen notifications that device had turned on. Before, a revoked browser kept getting them. A browser that subscribed before this update is tied to its device the next time you open the app in it (the app re-subscribes on every open), unless you had switched notifications off there. Until then only "sign out everywhere" removes it. A browser whose device is revoked while its subscribe request is still arriving is refused.
- One damaged browser notification record no longer stops every other notification. It is skipped, logged, and counted as a failed send instead of "nobody to notify".
- Cards now show hidden direction and zero-width characters in the summary, body, warning and attachment names as visible `⟦U+202E⟧` tokens, the same as the title and fields already did, so a trick cannot reverse or hide the words you approve. Ordinary text is left alone: an emoji's presentation selector, joined emoji, flags, Persian and other words that use a zero-width joiner, and Hebrew direction marks. Notification text already showed these and is unchanged.
- Changing the permission relay setting now has a test that fails if its Face ID check is removed.
- Not covered: a real iPhone and a real Railway deploy were not used; the web view was driven at phone widths in WebKit and Chromium.

## The Mac app tells you when a restart never settles, and a second login prompt asks again

- A restart (or any start) that shows neither the dev-channel warning nor the "channels are live" line used to sit in "starting" for ever with no message. After two minutes the menu now says "Claude has not finished starting; look at the pane", and the usual "needs you at the Mac" banner follows. It only speaks when nothing else has already told you what the session is waiting for.
- If the session asked you to log in again, and you did, a later "login expired" prompt now asks again. Before, the first one was remembered for the whole run of the session and the second was silent.
- The Mac app's tests now cover both off switches (auto-restart and auto-Enter), following the session id Claude reports, the menu's Restart session, the reasons the phone post after a crash loop can be skipped, and the path from a crash to the banner. The window-opening tests have a script that runs each suite in its own process and fails a run that ends early.
- Not covered: the real Claude Code dialogs were not driven (stand-in sessions print the same text); the window-opening script was run by hand on this Mac, and CI runs it only where `TALOS_GUI_TESTS=1` is set in a logged-in session. A restart whose child dies before its process id can be read is still untested.

## iPhone: the notification buttons, the web view gate and sign-out are tested for real

- The Reply and low-risk Approve buttons need an unlocked phone; that is now checked on the real iOS button values, not on a flag. How a button press ends (one try, one retry with the same message, a failure notice that never holds your words, iOS running out of time) is tested with the network and iOS stood in. What the web view allows (camera and microphone, the cookie channel, new windows, `mailto:`) is decided in one tested place. A new Xcode test target runs against the real Keychain on the simulator and checks that sign-out leaves no key or grant behind.
- A change to the push seal on the TypeScript side now runs the iPhone job too. Before, it could post "skipped" while the Swift half no longer matched.
- Not covered: no iPhone or lock screen was used; the typed words of a Reply that failed are still not kept anywhere.

## Your agent either gets your approval once, or you are told it did not

- When you tapped Approve (or Kill, or Ask for changes) and your Mac could not hand the answer to the agent at that moment, the Mac had already filed the card as decided. The relay's second delivery of your tap was then refused as "not pending", so the agent never heard and nothing told you. Now the Mac makes one attempt. If it fails, the card ends as "Failed, nothing ran" (or, for a Kill, just closes), you get a line in the thread ("Your agent didn't get this, so nothing ran. Ask it again when it's back."), and nothing is ever sent later.
- If the Mac stops or crashes in the middle of that hand-over it cannot know whether the agent got it, so it never sends it again: the card ends as failed and the thread says "This may not have reached your agent. Check before asking again." The card itself shows the same words instead of "Ask your agent to retry".
- An app-request approval whose hand-over fails can no longer run the tool afterwards: the request is closed, not left authorised.
- "Told" means the answer was written to your agent's channel. The Mac cannot know the agent read it: a channel that accepts the write and never answers looks the same as a good one.
- A message that waited more than 15 minutes with another one behind it used to reach the agent as typed text only. A shared page, an attached note and "reply to" are now kept, in the same wrapper the agent gets for a message that arrives on time.
- A card update or reply that the relay did not confirm within eight seconds is now sent again while the connection stays up. Before, it waited for the next reconnect, which could be days. If the relay refuses such a resent row, the agent is told instead of waiting on a card your phone never shows.
- Not covered: a real dead network link (laptop sleep) was only simulated with a relay that goes silent without closing, and no real Claude Code channel failure was driven.

## Trust mode: fewer cards and passkey taps for your own words (off unless you switch it on)

- New setting, off for everyone by default. At the Mac, `talos-app trust on` turns it on and `talos-app trust off` turns it off (`talos-app trust show` says which). Your phone and the agent cannot change it, and the Mac posts a note in your default thread every time it flips. Restart the agent session after a flip so it reads the new card rule.
- When it is on: the passkey (Face ID) is asked only on payment cards. Cards for deploys, publishes and the like are approved with a tap, even from a notification. Turning on a work system, the tool-prompts switch and revoking a device skip the passkey too. The agent is told to use a card only before it sends or posts as you, spends money or deletes for good. A spoken question on a live call counts like something you typed. An allowed setting you just asked for in a thread is applied without a card and the thread says so. A schedule change still draws a card, now a tap with no passkey: the Mac cannot tell whether the words in a job came from you or from a page or file the agent read, so you look at it before it runs. An app you approved once runs a tapped write that stays inside the app without a card; a tool marked destructive, one you listed as ask-each-time, a write that reaches outside the app (sends, posts, orders), and a write no tap started still draw a card.
- Thread sessions still start between the 80 and 85 percent plan-limit marks (with a warning) and still stop at 95 percent. The 20 agent-thread limit is lifted (40 threads in all is the ceiling).
- Not covered: an app that labels a posting tool as staying inside the app is taken at its word; a payment filed under another card kind gets no passkey; an old app or relay keeps asking for the passkey as before; a card minted while trust mode was on stays low until it expires after you turn it off.

## More settings from the phone

- Health has a switch for tool prompts as approval cards (it still needs an agent restart). Work systems has boxes for what to call them and the note shown before connecting one, and a choice of whether the relay holds their events until your Mac collects them (changing that asks for the passkey, like turning a system on).
- The model list accepts any model name you type; the engine's own list no longer hides a full model name you added.
- Relay settings: `MEDIA_UPLOADS_PER_HOUR` (60), `MEDIA_DAILY_MAX_MB` (200), `SESSION_TTL_DAYS` (30) and `SESSION_IDLE_DAYS` (14). The defaults are today's limits. A relay refuses to start if the idle days are longer than the sign-in days.
- The Mac app's Blocked screen has a "Start anyway" button for another Claude session holding the channels. It starts one session once, then checks again next time, and is not offered when Telegram is the holder.
- Not covered: files over 50 MB, and approving a new app from the phone, are still Mac-only.

## Starting a thread's session right after its last one ended no longer fails on a tmux hiccup

- When a thread's session had just ended (a crash, or Park, then Start fresh or a new message) and it was the last session Talos had open in tmux, tmux's server was shutting down. A start that landed in that moment was refused with "server exited unexpectedly", and the thread showed a failed start until you tapped again. The Mac app now asks tmux again, up to three more times, for that one answer. Any other tmux error is shown as before, and a server that keeps going away still ends in the same failed start, with tmux's words in the detail. The main session's start asks again the same way.
- Not covered: this was reproduced with plain tmux (about 1 start in 600 failed, with the machine busy) and with a stand-in that returns the same answer; the CI failure it is meant to explain left no state in its log, so the link to that one run is a likely cause, not a proven one.

## Send no longer leaves the message behind as a draft

- Clicking Send while the message box did not have focus (you had clicked elsewhere, or came back from another window) sent the message and then put the same text back in the box, where it was saved as a draft. It happened only now and then and only with the button, because Enter always has the box focused already. The box now ignores a value that is simply what it last drew, so sent text cannot come back. Text a dictation tool or accessibility tool writes straight into the box is still picked up and sent, and a message that fails to send still returns to the box.
- Not covered: this is the browser app at desktop, Pixel and iPhone-sized widths; a real iPhone and a real dictation tool were not used. Phones never refocus the box after a send, so the cause could only be shown on a mouse or trackpad.

## A card you killed or sent back no longer sits at the bottom of the thread

- A card you acted on (Kill, Ask for changes, or Approve) now sits in the thread where you tapped, under that day's heading, with the newer messages after it. Before, a card you had sent back stayed pinned below the newest message, under the wrong day, for good. Only a card that is still waiting for you stays at the bottom, with its buttons.
- Why it happened: the Mac only closed a card when the agent reported a result, and the agent is never asked for one after Kill or Ask for changes. Those cards stayed "resolved" for ever, and the app treated "resolved" as still open. The Mac now closes them at once. The app also reads such a card as finished by itself, so cards that are stuck today show correctly with nothing to clean up, on the Mac app, the browser and the iPhone app.
- An approved card still waiting for the agent's result sits where you approved it and says "Working on it". After an hour with no result (counted from when your Mac took the tap, not from the tap itself, so a tap held for a sleeping Mac is not reported late at once) it says "No result reported yet · Ask Talos how it went", so it no longer claims work is going on. A card that passes its expiry while you look at it moves up out of the bottom, and a waiting card from yesterday no longer prints a Yesterday heading under Today.
- A card is dated at the moment you tapped, not the moment your Mac got to it: an Approve tapped on a notification while the Mac slept now sits in the right day.
- On Home, a killed or revised card reads "Killed" or "Revised" in grey, and an approved card with no result after an hour reads "No result", the same as in the thread. An approval that could not run, because the app request had already gone or Apps were off when you tapped (so the agent was never asked), now ends as failed, and the card says the plain reason ("Nothing ran: Apps are turned off on this Mac.") instead of staying "Working on it" or telling you to ask the agent to retry. If the agent was already asked and the app's request then timed out or its view closed, the card stays open and reads "No result reported yet" after an hour, because the agent may still run it and report. A tool that really ran is never reported as failed because a sweep closed its card early.
- Not covered: an iPhone was not available, so the iPhone app itself was not driven; its web view (WebKit at phone width) was.

## The Mac app keeps telling you what to do about the dev-channel warning

- While the dev-channel warning is up and the Mac app has told you to press Enter (or why it would not press it itself), the app no longer swaps that message for the vaguer "a dialog needs you" after the warning has sat still for a minute. A different dialog that appears later (folder trust, MCP consent, sign-in) still raises its own notice and opens the terminal.
- Not covered: the real Claude Code dialogs were not driven; the tests use stand-in sessions that print the same text.

## A message is never "sent" until it is saved

- The relay used to tell the app a message or a card answer was safe before it had written it down. If that write failed (a full disk, say), the app showed "sent", its retry was treated as a repeat, and the Mac never got it. Now the relay saves first and answers after. A failed save gives the app an error tied to that message, the message stays in the app to retry, and the retry counts as a first try. Approving a card is saved with the same step, so a failed save leaves the card waiting for you.
- The same holds for what your agent sends: a card or reply whose save fails is no longer marked as received, so the agent's resend is stored and the card reaches you.
- In the app, a message is saved on the phone before it can be sent. If that save fails you see "Couldn't send" and nothing goes out later by itself, so your retry cannot reach the agent twice. If the connection drops after a message was sent but before the relay's answer arrived, the app sends the same message again once, and the relay recognises it.
- If the phone's storage will not open at start, Talos now says so and offers Try again, instead of an endless loading screen. Nothing is deleted.
- When your session simply runs out of time, messages and voice notes you had already sent but that nothing had delivered yet stay on the phone and are shown again in their threads. The sign-in screen says how many are waiting (only ones this phone can send), and has a **Discard** button. After you sign in they go out in the order you wrote them. One that waited more than six days is signed again by the same device key before it is sent, because the Mac refuses a signature older than eight days; it keeps its message id, so a message the Mac already has is not delivered twice.
- The relay now says why a session ended, with the 401 and with the close of the open connection: ran out of time, device revoked, signed out, or signed out everywhere. Only "ran out of time" keeps the waiting messages. If the app is told anything else, or nothing (an older relay), it removes them, so a revoked or lost phone does not keep what you wrote. Signing out, revoking the device and signing in with a different device key remove them too, and the app says so when it removes some.
- These unsent messages and voice notes are stored on the phone as they are, not encrypted by Talos, until they are sent, removed or discarded. `docs/SECURITY.md` says so.
- If clearing the phone at sign-out fails, the app remembers it, says so on the sign-in page, and tries again each time it opens. It does not send or show what you removed. Nothing writes the waiting queue after you sign out.
- A voice note that cannot be saved on the phone says so and is not queued or shown as sent. A phone storage connection that dies after opening is replaced on the next try instead of failing for good.
- A message that was already sent to the relay but never confirmed, and then sat longer than the relay and the Mac remember message ids (about 8 days), is not sent again on its own: Talos cannot tell whether the agent already has it, and sending it again could deliver it twice. It shows as failed, with a note that it may already have been delivered; tap it to send it again. Messages that were never sent still go out however old they are.
- Not covered: a phone left idle past the 30-day cookie, or whose session ended before this version was deployed, gets no reason from the relay, so the app removes its waiting messages rather than keeping them (the privacy default). A message the Mac was offline for, more than eight days after it was signed, is still refused by the Mac's age check (the relay holds it up to seven days). A frame re-signed under a new id does not replace a copy the relay already holds under the old one.

## Talos Help: one page, on the phone, in the browser and from the Mac

- Settings ends with a **Help** row. It opens `/help`: which settings is which, where to change things (with a search box), first setup in order, fixes for six common problems, every keyboard shortcut and when it works, what cannot be done, and an About part with the build you are running, the log locations, how to update and how to uninstall. A button at the bottom opens a message to your agent with your search words in it; you read it and press send.
- The Mac app's **Talos Help** (top menu, Menu bar and the setup checklist) now opens that same page in the Talos window. The separate Mac-only Help window and its second copy of the text are gone. With no relay address set the Mac says so, on the Connection tab it opens. While the server cannot be reached the Talos window cannot show Help, so its failure screen lists the three fixes that need no server (the menu bar icon, `talos-app status` and `doctor`, `talos-app logs`).
- The page works signed out, and the sign-in screen links to it, so a locked-out phone can still read the fix.
- The empty-thread hint no longer sends a phone to a ⋯ menu it does not have: it names the ⋯ button on a computer and Open menu, then the pencil, on a phone.
- Not covered: the Mac's own build number is not on the page (it is in Mac settings → General). The page makes no claim about what ⌘K does inside the Mac's Talos window, or about ⌘? (macOS reserves ⇧⌘/ for its own Help search); neither was proven on a real Mac, so neither is listed. There is no Help-menu test of key priority between the page and the menu.
- Proof: `apps/web/test/help/help-truth.test.ts` checks every name, command and key the text uses against the app's source, so a rename turns it red; `help-screen.test.tsx` and `help.spec.ts` (phone and desktop, both themes, axe, keyboard, loading and failed states) cover the page.

## A phone you revoked gets no push that was already on its way

- If you revoke the Talos iPhone app while a notification is being prepared, that phone now gets nothing from it, including no sealed message text. The relay checks again right before each send to Apple, including the repeat it makes when Apple asks for a fresh token, and after any wait for the connection. A phone whose text permission was removed or replaced in that moment gets the fixed phrase instead of the words.
- Not covered: a revoked phone that was added to the Home Screen as a web app keeps its web push subscription, because those subscriptions are not tied to a device. Until the subscription is removed or the browser drops it, that phone can still get web push that shows the thread name (when "show thread names" is set to all) and carries the thread id (the id is made from the thread name). It never gets message text.
- If the relay cannot read its own records at that moment (a locked database, or a device record that no longer decrypts), it now counts the push as a failed send instead of "nobody to notify", so the card reminder and the quiet-hours summary try again instead of being marked done, and "Send a test to my iPhone" reports a failure instead of "no device". One unreadable device record no longer hides the other phones. Both retrying callers give up after 5 tries.
- The relay now answers a notification tap from an unknown or revoked device, or one whose grant it no longer holds, the same way as an unsigned one (`401 bad_signature`), so an unsigned caller cannot use it to find out which device ids exist. The iPhone app treats it as before and tells you to open Talos.

## Settings > Devices shows which device is this one, and when each was last used

- "This device" now always shows on the row that belongs to the session you are signed in with (the relay decides it by device id, never by name). It sits on its own line under the name, so it is never pushed out or cut off, and a long device name wraps instead of ending in "...".
- "Last used" was only ever written by a passkey sign-in, so a phone that signed in with a setup link (the iPhone app) read "never used" for ever. It now updates when a device is enrolled, when it makes an authenticated request, when it sends something that shows a person is there (a message, a card answer, a setting, a touch or key reported while the screen is showing), and when a Reply or Approve tapped in a notification is accepted. It moves at most once every five minutes per device, so a busy device does not write to the database on every message.
- Idle does not count. A tab or the Mac app left open overnight, its keepalive pings, the relay's own checks on open connections, a connection that reconnects by itself and another device being revoked or confirmed no longer make a device look used, so a forgotten device shows how long it has really sat idle. If the relay cannot write the time it logs one warning and tries again a minute later, rather than on every message; a sign-in or enrolment still completes.
- A device whose time the relay never recorded reads "last used unknown" instead of "never used". It fills in the next time that device is used.
- The header's session button on wide screens is now named "Session: " followed by the usage text it shows ("wk 60% used, ctx 31% used"), so a screen reader and a voice-control user get both the word "Session" and the words they see. The warning colour in the light theme is slightly darker so the "Not confirmed" badge is readable; on the black phone header and sidebar it keeps the lighter warning colour, so the needs-you dot stays readable there.
- Revoke on a device row that is this browser's own key (when the relay did not say which device this is) now asks first and signs this browser out, like the marked row does. The "This device" marker still comes only from the relay.
- No new routes or fields. An older app or relay keeps working: an app that never hears a device id from the relay marks no row.
- Not covered: the iPhone app's own screen was driven in WebKit at iPhone size, not on a real phone, and the idle-device behaviour was driven over a real websocket on a fake clock, not on a real locked iPhone left overnight.

## One web-address safety check

- The check that decides whether Talos may contact a web address was written twice, and the copy used by `talos-app apps login` let through ranges the RSS poller refused (two IPv4 ranges, 6to4 wrappers such as `2002:a9fe:a9fe::` that hide the cloud metadata address, site-local, Teredo, discard-only, documentation and translated forms). There is now one list in `packages/protocol`, used by `apps login`, the connector and the RSS poller, so a range blocked in one place is blocked in all of them.
- A sign-in request now connects only to an address that passed the check at the moment of connecting, so a name that changes its DNS answer between the check and the connection is refused.
- A feed address or server name with a trailing dot (`localhost.`) is judged as the name it is. A resolver that returns no addresses is a refusal.
- Fixed: a server name that merely starts with `127.` was treated as a local server by `apps login`, and the connector treated every host name as local for its own address, skipping the address check and the https rule on that server's own origin. Only `localhost` and address literals count as local now.
- The connector's local-server exemption is now loopback only (`localhost`, 127/8, `::1`), the same as `apps login`. A LAN address was never usable for sign-in, and exempting it could send a carried-over token over plain http to a new URL.
- Documentation addresses (2001:db8::/32, 3fff::/20) and the three IPv4 test ranges are refused; an IPv6 address that wraps a public IPv4 address is judged by that IPv4 address.

## iPhone notifications can show message text and Reply / Approve buttons, only after you tap

- Off by default and never back on by itself. Turn on gives the fixed phrase; "Show message text" (a tap) makes a grant. Turn off, Turn on again, sign-out, a revoked pairing, a blocked iOS permission and cleared page storage all leave text off, and a failed write of the off choice fails toward off.
- The words travel sealed (Apple only gets a fixed phrase and cannot read them). Your Talos server can read them, as it can read your messages today.
- Turning text off, signing out or blocking notifications deletes the keys on the phone, takes the grant back at the server (retried at every open if the server cannot be reached; the row says so), and removes the notifications that show opened words from the lock screen and Notification Center.
- Idle expiry is slower to take effect: the phone only learns at its next open, and until then the server keeps sealing text and taking taps for about 6 to 16 more days.
- Not covered: this needs a real iPhone build with the push entitlement to prove the lock screen, the Reply and Approve buttons, and that removal reaches Notification Center. Older builds keep the words already delivered until you swipe them away. Details in `docs/IOS-PUSH.md`.

## Page cards wait for a tap on Chromium, a focus guard for frames, dependency brakes

- On Chrome, Edge, Brave and Android Chrome an HTML page card shows "Run page" and loads nothing until you tap it. iPhone and the Mac app run it at once, as before. Expand still opens the page.
- Every sandboxed frame (page cards and app views) on Chrome, Edge, Brave and Android hands focus back to the message box if it grabs it right after you typed or tapped. A frame that does it three times in ten seconds is hidden behind a notice with "Show page". A mouse resting over a frame while you type no longer switches this off (after five quiet seconds it is believed again only if the browser also saw a click). iPhone, Safari and the Mac app are left alone (Firefox is guarded but untested). Clicking into a frame yourself is usually let through, but it is handed back when the pointer was already resting over the frame while you typed in the box, when you tap within 1.5 s of typing on a phone, when you click back into the window from another app, and for ten seconds after any hand-back. A bounced click is fixed only by waiting ten seconds (a handed-back click is itself the first hand-back, so moving the pointer or waiting five seconds does not help). Waiting ten seconds is not always enough: if you typed during the wait while the pointer stayed parked, a click is still bounced until the pointer moves or five quiet seconds pass. A view that calls focus() in its own touchstart or pointerdown after a pause is now bounced too, because on a touch screen the browser reports the gesture on release. The notice is per frame: a hand-back of one frame does not put another on notice. A bounced click on a view button also loses that click's gesture: the view's action is refused with "That needs a tap." (fullscreen too), the frame is on notice for ten seconds, and three such clicks hide it; click again after ten seconds. The same bounce happens for a swipe within 1.5 s before a tap, a finger tap on a touchscreen laptop, a frame brought under a still pointer after typing, and a pointer moved straight from one frame into another. The exemptions for a tap or a mouse arrival now also need the browser to report a recent gesture, so a page timer calling focus() after a pause is handed back. "Show page" appears only after the third hand-back in ten seconds, and that is the button for a page that was hidden. A view that arrives while you are typing is covered too, including on a phone and under a mouse that is parked where the view lands. Details and what is not covered: `docs/SECURITY.md`, "A page taking the keyboard".
- pnpm waits one day before it picks a new package version (`minimumReleaseAge` in `pnpm-workspace.yaml`), and the checks run `pnpm audit --prod --audit-level high` in the cloud workflow and in `ci-local.sh`, after the tests, so an advisory never hides test results (and a red test never hides an advisory). Only high and critical advisories fail a check.

## Signing in as a device needs the device's own key

- A passkey that syncs to another keychain is no longer enough to sign in as one of your devices: the sign-in also needs that device to sign the login challenge. The web app does it on its own.
- A device counts as proven the moment it enrolls. An open browser proves its key in place on its next page load, so nobody has to sign out and in. Settings > Devices shows "Key not verified" for a device that has not yet.
- The first proof from a device ends every session still attached to it without one. Every sign-in sends a push (`sign_in`, or `sign_in_unproven`) that a visible tab, a fake presence report or the chat master switch cannot silence.
- Still open for a device enrolled before this change and not opened since: it signs in without a proof, with the `sign_in_unproven` push, until `DEVICE_PROOF_REQUIRED=1`. The default stays `0` in this release; after deploying, open or revoke each device that shows "Key not verified", then set `1`.
- The in-place proof calls (run on page loads) have their own rate budget (30 a minute, 2000 a day), so opening the app cannot use up the sign-in budget and lock out sign-in or "Sign out everywhere".
- `talos-app devices revoke` and Settings both warn when a revoked device shares a passkey that stays valid.
- New routes `POST /api/auth/device/prove/options` and `/prove`; `login_proven_at` and `shared_passkey` are optional fields, so an older bridge or app ignores them.
- Proof: relay `auth/device-proof-login`, `auth/device-proof-gaps`, `push/sign-in-alert`; end to end `e2e/tests/12-device-proof.spec.ts` (real browser, built relay, real bridge).

## Relay: request-size caps, header-first uploads, and the right client address

- Every JSON route on the relay now refuses a body over 64 KiB (413) while it streams, so one anonymous request can no longer make the relay hold hundreds of MB. Media, share, frame posts and hooks keep their own, bigger caps. The cap counts bytes only as a handler reads them (Hono's own limiter read a chunked body to the end first).
- `/api/auth/*` also has a 15 s body deadline. The CSRF check for a request with no content type no longer reads the body.
- `POST /api/devices/:id/revoke` checks the session before the CSRF body check, and is limited to 20 calls a minute per address (its own bucket, so sign-in is not spent).
- A signed upload to the relay (`PUT /bridge/media`, `POST /bridge/post`, the share-token calls) is turned away with 401 before its body is read unless it names a trusted key id with a fresh time. The Mac's uploads carry `x-talos-sha256`, and the signature covers that hash, so the relay checks the signature first and then requires the body to match the hash: a stranger with a junk signature never takes an in-flight slot, and cannot lock the Mac's large uploads out. A request with no hash (a frame post, or a peer that sends none) is still read first, because the signature covers the body hash and cannot be checked without it; those reads are counted in two small pools (media: 4 per address, 6 in all; frames: 12 and 48). A counted read gives its slot back when the 408 deadline fires or the client hangs up (it used to stay parked after the 408, so stalled reads leaked their slots for good). A stranger who knows the Mac's key id can still keep a pool busy for as long as they keep opening stalled frame posts (each is cut after 15 s); that is a bounded pause on frames over 64 KiB, not a lockout that outlasts the attack. The wire format and the Mac's headers are unchanged. `GET /bridge/media/:id` reads nothing and never waits on a pool.
- `POST /share-target` is exempt from the 64 KiB cap (it never reads its body), so a big Android share lands on the retry page (303), not on bare JSON.
- The hook receiver reads its body through a pool too (32 in flight, 8 per address), with a 10 s gap and 30 s total deadline per body (408), and a full pool answers 429 with a retry hint. Before, any holder of a hook URL could make the relay hold hundreds of MB for minutes.
- The client address is `X-Real-IP` when `TRUST_PROXY_HOPS` is above 0 (a value that is not one address, such as two joined copies, is ignored), falling back to the old `X-Forwarded-For` rule. IPv6 addresses count per /64 and `::ffff:1.2.3.4` is `1.2.3.4`, so one host cannot mint a fresh budget per request. The rate-limit table sweeps at most every 30 s and holds at most 20,000 keys, so a flood of new addresses cannot stall the loop. A blocked address no longer blocks a Mac that proves it holds a trusted key.
- Not proven: the live relay's headers and memory limit were not read. Railway staff say the edge overwrites a client's `X-Real-IP`, and one forum thread showed a duplicate-header bug (since reported fixed); neither is measured on this deployment. `scripts/smoke/wp1.md` 1 now sends a spoofed `X-Real-IP` and must be run after deploy; if the spoof gets through, set `TRUST_PROXY_HOPS=0` until it is fixed.

## Collapsible sidebar, and the message box follows big inserts

- Desktop sidebar folds to a slim rail (toggle at the top, Ctrl or Cmd + backslash). Kept per device in localStorage; phones keep the bottom bar. Folded rows keep their names for screen readers, a tooltip, and the unread and Needs you counts on the icon corner.
- The message box scrolls to the end when text is added with the caret at the end: a paste, dictation (Wispr Flow), or a tool that writes the value straight on the element with no event (noticed within 200 ms while the box has focus). An edit with the caret anywhere else leaves the view alone.
- Not covered: a big insert in the middle does not scroll the caret into view.
- Review fixes: the chord is ignored while a sheet or dialog is open (it used to unmount the new-thread and settings sheets and lose typed text) and while the key is held down; folding by any route (chord, another tab) ends thread-manage mode; focus on a control the fold removes moves to the toggle instead of the page; the Home "Ask" button follows the column when the sidebar folds; an inline app view is told its new width after a fold; a paste that replaces text with something shorter still scrolls to the caret at the end.
- Screenshots: `docs/screenshots/sidebar/`.

## Local CI: less waiting in a run, and two live holders of a slot closed

- Audit first, in `docs/CI-AUDIT-2026-10-31.md`: 40 runs split into queue, setup and running. Half of a run was jobs waiting
  for their turn, setup was 2% (`pnpm install` in a new worktree takes 2.7 s), and most of the rest was two suites asleep.
- `ci-local.sh`: one install and build per run; `mod`, `image` and the Swift jobs beside `check`, `browser` after it, because every overlap with `check` failed tests with short real-time waits (`docs/CI-LOCAL.md`).
- `bun test` goes through `apps/bridge/scripts/test-parallel.ts`, one process per file, same files, same tests.
- The e2e suite runs on 3 workers in CI. Each worker has its own relay, so its per-process auth state is still not shared.
- `check`: the contract suite and `test/schedules/` one at a time, then the rest of the bridge suite, Vitest and capture together.
- A pre-push hook (biome on changed files, `tsc` on changed packages), installed by `pnpm install` for every worktree.
- Every run reports waited, setup and jobs seconds; each step's time is in the job log.
- Not done, with the numbers why: a shared `node_modules`, Vitest `isolate: false`, more skipping by changed path.
- A job can't outlive its run: results per run, a watchdog, and a dead run stopped before anyone takes its locks. A cancelled run
  leaves no detached server on the slot's port.
- One run per commit whatever each asked for, and a waiter only takes a result for a job it also ran, the same way.
- `check` and Swift jobs take turns on a machine-wide `suites` mutex. Failed side-by-side steps print last.

## History requests are single-use at the relay

- A signed `history.request` id is now refused the second time at the relay (`sig_invalid`, "That request was already used."),
  not only at the Mac. The relay answers scroll-back by seq from its own buffer, and captured request bytes sent again on a new
  socket were answered with a page there. The check is kept in the store, so it survives a restart. The e2e test
  `11-signed-history` now records what came back on the replay socket when it fails.

## Phone header, edge swipes, and no 5-hour usage

- Phones (under 768 px): the thread header is one slim row (menu button, name with a status dot, context ring that opens the
  session panel). The thread list, inbox, schedules, memory, search, settings and the thread's own settings are in a left
  menu; usage, context and agents are in a session panel from the right. A swipe from the left or right screen edge opens
  either (when the finger lifts); the buttons do the same. Desktop and tablet are unchanged.
- The 5-hour usage window is no longer shown anywhere (session panel, header chip, ring label). Weekly and context stay. A
  peer that still sends `five_hour` is read and ignored; the usage governor still reads it when present.

## V6 follow-ups: setup-code sign-in in SECURITY.md, and the review fixes

- `docs/SECURITY.md` now describes setup-code sign-in for the Mac and iPhone apps: what a leaked code can and cannot do (no pin without your `y`, but it can replace the shell's session), proof of possession for a pinned device, the five-failures burn that also blocks native pairing, sessions left over from burned codes, and the step-up limit (labelled an inference: a native app most likely cannot do step-up at all, which needs a real-device check). `scripts/security-setup-code-doc.test.ts` pins each claim to a relay test.
- Checked against main and found already shipped, no code change: history and context paging are signed (`bridge signed-history`, `web signed-history`), the search `card` column is filled from real cards (`bridge v2-followups`), and a token share no longer counts as "the owner just spoke" for a schedule card (`bridge review-share` B2). The `socketSearch` comment that still said "unsigned" is fixed.
- **`media.fetch` is a signed read.** The relay could name any media id it had ever stored and the Mac re-uploaded the file with no signature. It now needs a pinned device's `osig` and the read window like `history.request`; an unsigned one is refused with "Update the Talos app to load older files." and uploads nothing. No shipped client shows that text: the current app never sends an unsigned fetch, and an old app ignores the refusal, so it just keeps showing "Loading from your Mac…" until the app reloads. Deploy the relay before updating the Mac: an old relay turns each refusal into a row in the default thread. The app signs it and shows no alarm row for a refusal.
- **Failed signed reads are forgotten.** A forged `history.request`, `media.fetch` or search/memory read no longer lands in `seen_ids` (8 days), and one that does not even parse no longer reveals whether its id was used.
- **Relay budgets:** `history.request` 60 a minute and `media.fetch` 120 a minute per socket, then `rate_limited`.
- **Scroll-back shows why it failed** ("clock is off", "update the app", no answer) in the timeline and in the search context view, instead of a dead button.
- **A history page nobody asked for is dropped,** and a page merges only rows of the thread it was asked for. The page is still not signed; the SECURITY.md residual says so.
- **The relay can move our signing clock by an hour at most** (it was unbounded), and the doc says what that still lets it do.
- **A stand-in for an oversize row keeps its `seq`,** so an old row is not pinned under the newest message; `before_seq` paging orders by the `(thread, seq)` index instead of sorting every older row.
- **Search:** app rows are indexed by label and tool name (the spec said so; nothing was written). A search hit for a card the device does not hold shows the card's heading instead of an empty row.
- **Schedule cards:** the owner's words in one thread no longer vouch for a proposal when an untrusted share arrived in another thread after them (the agent picks the thread it proposes into), and a signed share sent with no note is not "the owner spoke".
- **Setup codes:** a native app that kept the session of an earlier, burned or expired code trades the new code for a fresh session instead of retrying on the old one (which burned the new code). A wrong device proof now burns the code it was sent with, not only the others.

## Local CI: a stalled process can no longer share a slot

- A process stalled past `CI_LOCK_GRACE` could wake up and overwrite the waiter that had moved on, so two runs held one slot:
  a takeover claim was reclaimed by age, and a first owner was written with no check. Claims now name a live claimer and are
  never taken by age, and a first owner can't replace anyone. In `scripts/ci-lock-stress.sh`, with the grace period cut to 1 s:
  two live holders in 43 of 96 rounds before, 0 of 96 after.
- The stale-takeover test no longer fails on a correct takeover of a winner that has exited; it keeps its winner alive until
  the others give up, so it tests one live holder.

## MCP Apps WP-AP4: end to end, docs, security (off by default)

- `e2e/tests/apps.spec.ts`: the built relay and web app, the real bridge with `TALOS_APP_APPS=1`, a catalog written by the real
  scan from the real probe and reference servers, and FakeClaude's agent driver running the real hook command lines. Render,
  card path, no-tap path, the gate, messages, links, sandbox escapes, phishing, display modes, injection, flood, drift,
  offline, off switch, forced errors, two at once, loading and failed states, a 10-minute clock skew, a phone in dark mode.
- G7 on the real reference views in Chromium, Pixel and WebKit (`apps/web/test/apps/reference-views.spec.ts`).
- `docs/APPS.md` (owner guide), `docs/SECURITY.md` "MCP Apps (opt-in)" with the known residuals (DNS rebinding left Low; the
  Keychain is readable by the agent's shell), `scripts/smoke/apps.md` (Mac smoke S1 to S10), a doc test, and a denylist rule.
- Probe view: `window.__probe.call` and `.send` so a test can drive the raw JSON-RPC from outside the frame.

## Local CI: a test run can no longer delete a live run's temp dir; schedules e2e on one clock

- `ci-local.sh`: the slot temp dir moves from `$TMPDIR/talos-ci-sN` to `~/.cache/talos-ci/tmp/talos-ci-sN`, beside the
  slot's lock. Under the shared `$TMPDIR`, every `pnpm test` in a builder's checkout (the tests run this script with a fake
  `HOME`, so other locks) emptied real slot 1's temp dir mid-run. That was one cause behind four kinds of red: bulk browser
  launch `ENOENT` in `test:browser`, two schedules e2e tests, and SwiftPM `couldNotFindTmpDir` on the desktop job.
- E2E: `E2E_NOW` now starts one shared clock for Chronos, the bridge and CLI (bun preload, no product hook), the relay
  and the browser. A schedules scenario stays on one plain local day: a span over midnight or a clock change moves the
  whole stack to local noon. `scripts/e2e-clock-sweep.sh` runs the whole spec at every hour and around both clock changes.
- `voice-note.spec`: waits for recorded time and for the lazy live-call button, not a fixed hold.
- `ci-local-slots` tests: no test depends on the machine's speed, and their scratch dirs are removed afterwards.

## Option C WP-OC4: the app's Own session switch and status

- Web `features/thread-sessions/`: the Own session switch in the thread settings sheet (hidden while the feature is off and
  for the default thread, General and Inbox; a plain `config.patch`, no card, no step-up), the worker's state and
  Park now / Restart / Start fresh, and Settings → Thread sessions (master switch off by default, one row per thread
  session, the governor banner).
- The session sheet's plan bars say "all sessions" once thread sessions are allowed, and a thread-scoped
  `session.state` never replaces main's, from a frame or from `ready`.
- Review fixes: the switch also needs `thread-sessions/1`; the status store starts at the app root and a `ready`
  without a status clears it; the master switch can always be turned off; the toggle uses `useThreadPatch`.

## Option C WP-OC3: desktop supervisor runs thread sessions

- `TalosDesktopCore`: `WorkerSpec` (argv, env, per-worker settings; `validate()` refuses channels, `-p`, `--bg` and any
  Telegram/iMessage/bridge env), `WorkersFile` / `WakeFile` (decoded from the protocol fixtures in the tests),
  `DedicatedSettings`, `WorkerPolicy` (cap, LRU, idle, crash loop), `PointerTyper`.
- `TalosSupervisor/WorkerManager`: starts a worker in `tmux -L talos` on its thread's first wake (`env -i`, so nothing
  leaks from the tmux server), types the one fixed pointer line, parks after the idle time, resumes by session id,
  stops on any dialog (`needs_mac`), `No session found` (`resume_missing`, id kept) and crash loops,
  re-adopts live workers after an app relaunch, and writes `workers.json` with a 5 s heartbeat.
- The app runs it with the tmux host only; main's takeover check whitelists the worker groups.
- The thread folder is re-checked before every start (realpath, under home, not `~/.claude` or the data folder).
- Review fixes: `workers.lock` keeps a second app copy passive; no park through a running turn (`stopping`); parked means the
  whole group is gone; a failed tmux read touches nothing, and a pane that isn't ours is never typed into; the folder
  checked is the folder used (`#` escaped, realpath); a launch script instead of tmux arguments; races with parking, the
  cap, folder aliases, false dialogs and relaunch state.
- Second review: an unknown is a no-op. A failed tmux read never types, signals, kills, starts or fails anything (gone means
  tmux or the kernel said so); adopt and start retry instead of guessing; unknown busy counts as busy; an unreadable
  config at launch keeps workers; the owed Enter is retried on its own. A queued Restart runs if the worker dies, and
  can't stay armed; a lowered cap parks only the excess; Quit stops the tick; waits use an awake clock, so sleep and clock
  changes can't look like quiet. `~/.claude` as a symlink is refused on both sides, a path `workers.json` can't carry is
  refused, and quoted dev warnings and resume errors aren't screens. The CLI's real `--resume` wording is matched.
- The owned pty's keystrokes go straight to the pty through its own descriptor: DispatchIO runs at default QoS, which can
  starve when parallel tests block the cooperative pool.
- Third review: an owner's stop gives up on a hung turn after 15 minutes (SIGTERM, SIGKILL, then the queued action); the
  governor never does. A `threads` value that isn't a list is unreadable, not "no threads".
- Crash after a claim: when the run that took a message has ended with nothing said, the hub posts one row in the thread.
- The Telegram guard is gone (owner decision, Telegram is being retired), from the supervisor, the bridge and the protocol.
  Workers still never get channels or tokens: that is enforced at launch.
- `scripts/smoke/option-c.md`: the owner's smoke list (O1-O16).

## Option C WP-OC1 + WP-OC2: bridge worker mode, hub socket, router

- Bridge worker mode (`TALOS_APP_WORKER_THREAD`): fail-closed (never live, no pid file, no relay socket, no mirror),
  its own thread's tools plus `read_inbound`, frames through the live bridge's `hub.sock`, HTTP + `mirror_pending`
  when the hub is down.
- Live bridge: the hub socket (nonce + process-group check on `hello`, every frame re-validated), the routing table
  with exactly-once claims and 90 s / 120 s deadlines (fallback to main with a system row), the usage governor,
  `thread.session.control`, `workers.status`.
- Review fixes: cards stay with their raiser (first writer wins; `card.update`, `card_result` and `supersedes` checked
  before the ledger moves); switch-off stops `read_inbound` and hub frames at once and hands waiting messages to main;
  one Telegram send per frame after a lost ack; `card_result` with the hub down keeps the card open; a second worker on a
  thread is refused; the bridge advertises `thread-sessions/1` and sends `workers.status` only to a relay that lists it.

## Option C WP-OC0: protocol and the Own session switch (off by default)

- Protocol `thread-sessions.ts`: `Thread.session` (`shared`|`dedicated`, absent = shared) and `session_opts`,
  `AgentConfig.dedicated` (master switch off, 3 live, usage governor 80/85/95), `threadSessionMode` /
  `canBeDedicated` (default thread, `general`, `inbox`, system and archived threads are always shared),
  `checkWorkerCwd`, the `workers.json` / wake file / hub socket schemas with fixtures in `fixtures/option-c/`, and the
  shared constants (pointer text, worker tool list, forbidden launch flags, deadlines).
- Frames `thread.session.control` (signed) and `workers.status`; `ready.workers_status`; `SessionState.scope`;
  `SessionKind` `thread`; five error codes; channel meta `routed` / `reason`. `dedicated` joins the `config.patch`
  allowlist with no step-up.
- Bridge: a patch that dedicates a front-door thread, or points a thread at a folder that is missing, outside home, or
  (also through a symlink) inside `~/.claude` or `$TALOS_APP_HOME`, is refused before anything is written.
- Review fixes: the Option C check runs on the exact config that gets written and only on the threads the change
  touches, so a switch-off is never refused; archiving a thread turns its session back to shared; refusals answer
  `thread_session_refused`. The relay passes `thread.session.control` and `workers.status`, keeps per-thread
  `session.state` for `ready.thread_session_states`, and advertises `thread-sessions/1`. Hub `mod` / `controls`
  lines (P1). A compatibility test runs the new frames through `origin/main`'s real parser.
- Forward compatibility: unknown worker states, failures and governor readings become `unknown`, unreadable status
  fields are dropped, and `ready`, `workers.status` and `config.sync` can't fail on a newer value. Unknown
  `Thread.session` reads as shared, and `session_opts` and `dedicated` fall back field by field, so a newer `max_live` never
  loses the master switch; `config.patch` still refuses junk (`sessionFieldsIssue`).
- Nothing routes yet: with the bridge and supervisor unchanged, every thread is still answered by main.

## ci-local: parallel slots

- `scripts/ci-local.sh` runs up to `CI_SLOTS` (default 3) PRs at once, each in its own slot with its own worktree, temp
  dir, Playwright port, image-test port and container. The desktop job, `playwright install` and starting Docker keep a
  shared mutex for just that step. A new run waits while the 5-min load average is above `CI_MAX_LOAD` (default 14).
- Stale locks are taken over (mkdir of a takeover marker, then an owner re-check), never `rm -rf`'d, which let two runs
  hold the old single lock at once.
- A queued `--pr` run re-resolves the PR head once it has its slot and posts statuses only for the commit it tested.
  docs/CI-LOCAL.md.

## Signed reads follow-ups

- Freshness: `history.request`, `search.query` and `memory.*` must be signed within now + 2 min / now - 5 min (durable owner
  frames keep 8 days). The app signs with the relay's time (learned from `ready`), so a phone clock that is off still
  reads. A validly signed frame outside the window gets `error{stale}` "This device's clock is off", never a
  "signature check failed" reply or a forged-signature notice to the agent.
- The seen-id check runs after the signature for `history.request`, `search.query`, `memory.*` and the signed schedule
  frames; a replay gets `sig_invalid` "That request was already used.", and an unsigned `history.request` always gets one
  fixed answer.
- `device.revoked` is applied on arrival, ahead of the main queue and any read waiting behind it. A revoked device id can
  never be pinned again, so a redelivered old revoke cannot touch a re-enrolled device.
- Relay: a history request's frame id is remembered for 24 h (in memory, best-effort across restarts), so a late Mac error
  is dropped instead of stored in a thread.
- An unsigned `history.request` (old build) is answered `error{bad_frame}` "Update the Talos app", not `sig_invalid`, so old
  builds no longer show a false "failed its security check" row.

## Thread management

- Protocol: `Thread` gains optional `color` (palette key) and `topic` (max 200); `order` defaults to 0. Old configs load
  unchanged. `THREAD_COLORS`, `THREAD_TOPIC_MAX`, `THREADS_FEATURE` (`threads/2`).
- Bridge: advertises `threads/2`; `list_threads` returns `topic`, `create_thread` takes one; after an owner thread edit
  the agent gets one system notice (renamed / new / archived / restored / topic / default). No new frame or path: edits
  are the existing owner-signed `config.patch`.
- Web: sidebar **+** and edit mode, phone Threads **+** / **Edit**, a thread settings sheet (name, 60 icons with search,
  10 colors, "what goes here", notifications, default, archive), drag / keyboard / arrow reordering. docs/THREADS.md.
- Saves wait for the Mac: `config.sync` gains optional `applied` (the patch id); a bridge refusal after the relay's ack
  now reaches the UI, and `config_conflict` re-sends the current config. Thread patches are per-thread (omitted keys
  kept, `null` clears), so an older app can't wipe colors or topics. The bridge refuses archiving the default thread
  (patch and `archive_thread`). Thread notifications apply instantly again.

## WP-N0: setup-code sign-in for native shells

- Relay: `POST /api/auth/enroll/session {code_auth}` trades a live, unused setup code for an unpinned session
  (`credential_id` null); `device/verify` still burns the code and the Mac still pins. One session per code, the
  five-failures rule applies, nothing about the code is logged or stored. Migration `auth/0003` adds
  `auth_sessions.enroll_code_id`. `device.enrolled.credential_id` is `setup-code` for these sessions.
- Protocol: `native.ts` (the JS bridge messages between the page and a native shell) and the `enrollSession` route.
- Review fixes: `device/verify` needs a device-key signature over a relay nonce to re-enroll an already-pinned device (`device_proof_required`); the code is claimed before the first await; `notify.navigate` is a strict in-app path and native -> web gains `navigate {path}`.
- `scripts/native-fixtures.ts [--check]` writes and verifies the shell-facing fixtures.

## Signed history and context reads

- Protocol: `history.request` gains optional `device_id` + `osig` and `HISTORY_UPDATE_APP_MESSAGE`; no new frame type or
  error code. The bridge serves a page only for a request signed by a pinned, unrevoked device whose frame id it has not
  seen (8-day `seen_ids`); unsigned requests (old apps) get `sig_invalid` "Update the Talos app", forged, replayed,
  unpinned and revoked ones get `sig_invalid`, and none of them get data or put content in a log.
- Relay: a signed request must carry the session's own device; the `history.page` and any `error{ref}` for it go to the
  asking socket only, and such an error is no longer stored as a system message.
- Web: scroll-back, "Show more" and the search context view sign every request; an `error{ref}` ends the wait at once.

## V2 WP-V1: health alarms

- Bridge `src/health/monitor.ts`: a `health.beat` every 60 s and within 2 s of a change (mod alive / quiet / absent,
  TTS and STT configured, FTS5). No paths, names or text. `health/1` is advertised once it runs.
- Relay `core/health.ts`: the watchdog. `session_stopped` after 5 min (once per outage, minimum gap), `mac_back`,
  `mod_quiet`; Mac-side alarms are held inside the quiet window and re-checked at its end; flags survive a redeploy.
  `GET /api/status` and `POST /api/health/test`. Health pushes ignore a visible socket. Optional ntfy mirror.
- Web: Settings -> Health (rows, notes, test button, 30 s poll) and a `HealthBanner` component.
- `docs/HEALTH.md`. The hourly external check (workflow, `/api/health`, `HEALTH_TOKEN`) is not built.

## Claude Code integration C3: session panel, controls, / picker

- Bridge `src/session/controls.ts`: a signed `session.control` is checked against the command policy and the live mod
  state BEFORE it is queued for the mod; every outcome is a recorded `session.control.result`, and a replayed control gets
  the stored result back instead of running twice. A 45 s backstop answers `mac_offline` if the mod never replies.
- Relay `session` module: keeps the last `session.state` / `session.inventory` for `ready`, passes results to apps, and
  holds a signed control for the bridge until its result is recorded.
- Mod: executes Stop (`$.turn.abort`), Compact (`$.session.compact`, deferred to turn end), New conversation and the
  allowlisted built-ins (`$.command.run`), model switch with the one-shot `PreModelSwitch` pre-approval, effort; the 15 s
  `model_switch_pending` / `effort_change_pending` waits live in the mod.
- Web: session sheet (model, effort, 5-hour and weekly usage left, context), Stop / Compact / Model / Effort / New
  conversation, the composer `/` picker, and a "mod offline" / "controls need the mod" state. No cost view.

## Claude Code integration C1: permission cards + ask rules

- The bridge declares `claude/channel/permission` when `permission_relay` is on and turns each relayed prompt into a
  `permission` card; an owner-signed Allow or Deny becomes the verdict. Fails closed (no verdict) on every error.
- `talos-app install-ask-rules` (dry run, diff, y/N); `doctor` warns about other relaying channels and missing ask rules.
- Review round: version floor 2.1.234, no Allow for `[REDACTED]`, relay-off closes open cards, newlines shown as ⏎, other-channel note on the card, safer `install-ask-rules` (mode, symlink, re-read) with a headless warning.
- Web: the permission card shows the raw call first, never cuts it, and has Allow only for a whole, safe call.

## WP8: integration, end to end, deploy files, docs

- End-to-end suite (`e2e/`): the built relay, the built web app and the real bridge behind FakeClaude, driven by Playwright.
- The built relay boots in CI; its missing runtime dependencies (`rss-parser`, `fast-xml-parser`) are declared.
- Unpinned sessions can only finish pairing (new `403 device_not_pinned`).
- Default-deny route table checked when the relay starts; `/api/me` returns the push key; the relay core no longer forwards
  `voice.ask`; spoken turns no longer seed the next call; storage-nearly-full notification; rate limit on signed bridge
  requests; sandbox policy on media errors; history requests expire; token buckets survive a clock step back.
- Linear and Calendly setup keys are used once and deleted; the wizard renders the Apps Script text and the Slack link.
- Per-thread Telegram mirror setting (default on).
- `@talos-app/integrations/catalog`: a browser-safe subpath, so the web build no longer stubs `node:*`.
- `apps/relay/Dockerfile`, `railway.json`, `.dockerignore`, `.env.example`, `pnpm dev:all`.
- Docs: `SETUP.md`, `SECURITY.md`, `deploy-railway.md`, `iphone-checklist.md`, README.
## Sent Files

- Searching Sent Files for a Greek name now finds a page whatever the sigma: a capital Σ, a final ς and a middle σ all match one another.
