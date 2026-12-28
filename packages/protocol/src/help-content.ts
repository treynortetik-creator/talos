// The words of Talos Help. This file is the only copy: the Help page in the app (phone, browser and the Mac app's Talos
// window) renders it, and the Mac's Help menu items open that page. Plain words for a non-engineer.
//
// Two kinds of marker keep the text honest, and `apps/web/test/help/help-truth.test.ts` checks every one against the code:
//   [[Name]]   a name on screen (a button, a switch, a menu item, a tab). It must exist in the app's own source.
//   {{talos-app logs}}   a Terminal command. Its first word after `talos-app` must be a command the CLI really has.
//   ((Settings → My agent & threads → Agent → Timezone))   a path on screen. Its first part must be a real Settings section or
//                        menu, and each later part must be a label on that very section or tab. Any other arrow in the text fails.
// They work in prose, steps, row notes, limits and key text alike.
// A row's `where` is a path (Settings, then a section, then a label). The test checks the section is a row of the real
// Settings list and that each label is in that section's own source files.

/** What the Help page says about the picture, so nobody is surprised by what it cannot show. */
const BUG_CAPTURE_LIMITS =
  'The picture is made from the page itself, so a picture from another website, a video or an embedded frame shows as a gray box, and a font may look slightly different.'

export type Place = 'settings' | 'agent' | 'mac' | 'thread' | 'menubar' | 'topmenu' | 'terminal'

/** How each place reads on the page. Test: these names are the ones the rest of this file uses. */
export const PLACE_NAME: Record<Place, string> = {
  settings: 'Settings',
  agent: 'Your agent panel',
  mac: 'Settings → This Mac',
  thread: 'Thread settings',
  menubar: 'Menu bar',
  topmenu: 'Top menu',
  terminal: 'Terminal',
}

export type Where = { place: Place; path: string[] }

export type QA = { q: string; where: Where[]; note?: string }
export type Key = { mentionsPalette?: boolean; command?: string; keys: string; what: string; when: string }
export type Fix = { id: string; q: string; steps: string[] }

export type Block =
  | { kind: 'p'; text: string }
  | { kind: 'steps'; items: string[] }
  | { kind: 'where'; rows: QA[] }
  | { kind: 'fix'; rows: Fix[] }
  | { kind: 'keys'; groups: Array<{ title: string; rows: Key[] }> }
  | { kind: 'limits'; rows: Array<{ q: string; a: string }> }

export type Section = { id: string; title: string; blocks: Block[] }

/** Where the long guide lives. Named once; the page holds no variable tables or server detail. */
export const SETUP_GUIDE = 'docs/SETUP.md'

const w = (place: Place, ...path: string[]): Where => ({ place, path })

export const HELP_SECTIONS: Section[] = [
  {
    id: 'which',
    title: 'Which settings is which',
    blocks: [
      {
        kind: 'p',
        text: 'Talos has three places to change things. [[Settings]] is the page inside the app. It looks the same on your phone, in a browser and in the Talos window on your Mac, and it holds everything shared by all your devices: names, notifications, voice, threads and connections. On a phone, tap Settings at the bottom. In a thread, which has no bottom bar, tap Open menu, then the gear.',
      },
      {
        kind: 'p',
        text: '[[This Mac]] in Settings holds what belongs to the Mac your agent runs on, in five tabs: [[General]], [[Agent]], [[Accounts]], [[Permissions]] and [[Setup]]. You see it only in the Talos window on that Mac. Setup is the quiet one, for how your agent starts, its folder and the address of your Talos server. [[Settings…]] (⌘,) in the Talos menu opens Settings. [[Settings in a Separate Window…]], in the same menu, opens these five tabs by themselves: use it with VoiceOver, with Voice Control or when you share the screen. Talos opens that window by itself while the page cannot help (no Talos server yet, signed out, or it cannot load).',
      },
      {
        kind: 'p',
        text: 'Many Settings are saved on your Mac and copied to every device, so those pages are read-only while your Mac is offline.',
      },
    ],
  },
  {
    id: 'where',
    title: 'Where do I change…',
    blocks: [
      {
        kind: 'where',
        rows: [
          {
            q: 'See my devices, or end one',
            where: [w('settings', 'Account & devices', 'Your devices')],
            note: '[[Remove]] ends that device’s access.',
          },
          {
            q: 'Sign out of this phone or browser',
            where: [w('settings', 'Account & devices', 'Your devices', 'Sign out of this device')],
          },
          {
            q: 'Sign out of every device',
            where: [w('settings', 'Account & devices', 'Your devices', 'Sign out everywhere')],
          },
          {
            q: 'Connect a phone',
            where: [w('settings', 'Account & devices', 'Your devices', 'Connect a phone')],
            note: 'On your Mac, in ((Settings → This Mac → Accounts)), press Connect a phone… to get a setup link. If the button there says [[Use Talos on your phone…]], press that one first: a phone needs a small Talos server on the internet, and it leads you to one. On a phone or computer browser, open that link on that device. For the iPhone app, copy the link and paste it into the app ([[Paste a setup link]], on its sign-in screen): opening the link on the iPhone opens Safari, which sets up a Home Screen copy instead. ((Settings → Account & devices → Your devices → Connect a phone)) gives the short version.',
          },
          {
            q: 'Stop chat notifications on every device',
            where: [w('settings', 'Notifications & voice', 'Notifications', 'Chat notifications')],
            note: 'Alarms about your Mac or the server still come through.',
          },
          {
            q: 'Quiet hours',
            where: [
              w('settings', 'Notifications & voice', 'Notifications', 'Quiet hours'),
              w('settings', 'Notifications & voice', 'Notifications', 'Change timezone'),
            ],
            note: 'The time zone they use is written beside the switch. To change it, choose [[Change timezone]], or go to ((Settings → My agent & threads → Agent → Timezone)).',
          },
          {
            q: 'One thread’s notifications',
            where: [
              w('thread', 'Notifications'),
              w('settings', 'Notifications & voice', 'Notifications', 'Per thread'),
            ],
          },
          {
            q: 'Hide thread names in notifications',
            where: [w('settings', 'Notifications & voice', 'Notifications', 'Show thread names')],
            note: 'This changes browser notifications. iPhone notifications always show General and Inbox by name and call every other thread “a thread”, whatever it is set to. It does not hide the message text: that has its own switch, below. To hide the names in the Lock Screen box too, choose “Never”.',
          },
          {
            q: 'Hide the message text in browser notifications',
            where: [
              w('settings', 'Notifications & voice', 'Notifications', 'Show message text in browser notifications'),
            ],
            note: 'It is on by default: a browser or Home Screen notification shows the first 80 characters of each reply, with passwords, keys and link codes hidden. Turn the switch off and it says only “New reply in” the thread. The iPhone app has its own switch for message words, also on by default: Apple never sees the words (they travel sealed, and only the phone opens them), and your Talos server can still read them, as it can your messages.',
          },
          {
            q: 'Turn notifications on for this browser',
            where: [w('settings', 'Notifications & voice', 'Notifications', 'Push on this device')],
          },
          {
            q: 'Turn notifications on for this iPhone',
            where: [w('settings', 'Notifications & voice', 'Notifications', 'iPhone notifications')],
          },
          {
            q: 'Send a test notification',
            where: [w('settings', 'Notifications & voice', 'Notifications', 'Send a test notification')],
            note: 'The [[Send a test notification]] button is in a browser once its notifications are on, and in the iPhone app once iPhone notifications are on. The Mac app has no test button. In a browser, a test ignores the switch and the thread rules, so it can arrive while real notifications are off.',
          },
          { q: 'The agent’s name, or yours', where: [w('settings', 'Account & devices', 'Names')] },
          {
            q: 'Timezone',
            where: [w('settings', 'My agent & threads', 'Agent', 'Timezone')],
            note: 'Quiet hours use it too.',
          },
          {
            q: 'Which thread new things land in',
            where: [w('settings', 'My agent & threads', 'Agent', 'Default thread')],
          },
          {
            q: 'Rename, reorder, archive or delete threads',
            where: [w('settings', 'My agent & threads', 'Agent', 'Manage threads')],
            note: 'On a phone, one thread’s own settings are the ⋯ beside its name: tap Threads at the bottom, or Open menu if you are in a thread. On a computer they are the ⋯ button at the top of the thread.',
          },
          {
            q: 'Stop the agent, compact a long chat, or start a new conversation',
            where: [
              w('agent', 'Stop'),
              w('agent', 'Compact'),
              w('agent', 'New conversation'),
              w('settings', 'Advanced', 'Models and tools', 'Stop'),
              w('settings', 'Advanced', 'Models and tools', 'Compact'),
              w('settings', 'Advanced', 'Models and tools', 'New conversation'),
            ],
            note: '[[Stop]] shows only while the agent is working. Then there is also a Stop button on the line under the newest message in the thread.',
          },
          {
            q: 'The agent’s model, or how long it thinks',
            where: [
              w('agent', 'Model'),
              w('agent', 'How long it thinks'),
              w('settings', 'Advanced', 'Models and tools', 'Model'),
              w('settings', 'Advanced', 'Models and tools', 'How long it thinks'),
            ],
            note: 'Tap the ring at the top (on a computer, the usage numbers): the first row is Model. Tap it for the models and How long it thinks.',
          },
          {
            q: 'Let a thread have its own agent',
            where: [
              w('settings', 'My agent & threads', 'Thread agents', 'Allow threads to have their own agent'),
              w('thread', 'Its own agent'),
            ],
            note: 'Agents keep running until Claude says your plan limit is reached. If you want them to hold back earlier, ask your agent.',
          },
          {
            q: 'Whether replies come with audio',
            where: [w('settings', 'Notifications & voice', 'Voice', 'Spoken replies')],
            note: 'Your Mac makes the audio.',
          },
          { q: 'Driving mode', where: [w('settings', 'Notifications & voice', 'Voice', 'Driving mode')] },
          {
            q: 'Connect an app, such as Gmail or GitHub',
            where: [
              w('settings', 'Advanced', 'Models and tools', 'Tools'),
              w('settings', 'Privacy & sharing', 'Integrations'),
            ],
            note: 'To let your agent read Gmail or Google Calendar, connect them at claude.ai/settings/connectors, with the Claude account your agent uses. If [[Tools]] lists one that isn’t connected, tap [[Connect on claude.ai]] beside it. This doesn’t work while the Extra lock is on, and may not work in a thread with its own agent. If new mail or events should come in by themselves, pick Zapier, Make or n8n under [[Integrations]].',
          },
          {
            q: 'Share into Talos from other apps',
            where: [
              w('settings', 'Privacy & sharing', 'Share from other apps', 'Use the iPhone share sheet'),
              w('settings', 'Privacy & sharing', 'Share from other apps', 'Create a share link'),
            ],
          },
          {
            q: 'How long your Mac keeps chats and files',
            where: [
              w('settings', 'Privacy & sharing', 'Chats and attachments', 'Keep chats on your Mac'),
              w('settings', 'Privacy & sharing', 'Chats and attachments', 'Keep message attachments on your Mac'),
            ],
            note: 'Both are kept for good unless you choose a time.',
          },
          {
            q: 'Check what is wrong, or send a test alert',
            where: [
              w('settings', 'Help & updates', 'Connection details', 'Send test alert'),
              w('settings', 'Help & updates', 'Connection details', 'Copy diagnostics'),
            ],
          },
          {
            q: 'Light or dark theme, and text size',
            where: [
              w('settings', 'Appearance & shortcuts', 'Appearance', 'Theme'),
              w('settings', 'Appearance & shortcuts', 'Appearance', 'Text size'),
            ],
            note: 'Both are saved on this device only.',
          },
          {
            q: 'The folder your agent lives in, and the command that starts it',
            where: [w('mac', 'Setup', 'My agent’s folder'), w('mac', 'Setup', 'Command that starts my agent')],
          },
          {
            q: 'Restart your agent if it stops by itself, or show its screen when it needs you',
            where: [
              w('mac', 'Agent', 'Restart it if it stops by itself'),
              w('mac', 'Agent', 'Show my agent’s screen when it needs me'),
            ],
          },
          {
            q: 'Have Talos unstick your agent when it stops answering',
            where: [w('mac', 'Agent', 'Unstick my agent when it stops answering')],
          },
          {
            q: 'The Talos server address, or connect this Mac',
            where: [w('mac', 'Setup', 'Talos server address'), w('mac', 'Accounts', 'Connect this Mac')],
          },
          {
            q: 'Sign out of the Talos window on this Mac',
            where: [
              w('mac', 'Accounts', 'Sign out of the Talos window'),
              w('topmenu', 'Window', 'Sign out of the Talos window…'),
            ],
          },
          { q: 'End this Mac’s access to your account', where: [w('mac', 'Accounts', 'Disconnect this Mac')] },
          { q: 'macOS permissions, such as notifications', where: [w('mac', 'Permissions')] },
          { q: 'The Quick message shortcut', where: [w('mac', 'Setup', 'Quick message shortcut')] },
          { q: 'The Screenshot shortcut', where: [w('mac', 'Setup', 'Screenshot shortcut')] },
          {
            q: 'The Talos character, the little figure on screen',
            where: [w('mac', 'General', 'Show the Talos character'), w('topmenu', 'Window', 'Show Talos character')],
          },
          {
            q: 'Start Talos at login, or show a Dock icon',
            where: [w('mac', 'General', 'Open Talos when I log in'), w('mac', 'General', 'Show Talos in the Dock')],
          },
          { q: 'What ⌘Q does: hold, press twice or quit at once', where: [w('mac', 'General', 'Quit with ⌘Q')] },
          {
            q: 'Start, stop or restart your agent',
            where: [w('menubar', 'Start Talos'), w('mac', 'Agent', 'Stop'), w('menubar', 'Restart my agent')],
          },
          {
            q: 'Quit Talos',
            where: [w('topmenu', 'Talos', 'Quit Talos')],
            note: 'With tmux your agent keeps running. Without it Talos stops your agent first, waiting at most 15 seconds. Logging out or shutting down never waits.',
          },
          {
            q: 'Check for a new version of Talos, or install one that is ready',
            where: [w('topmenu', 'Talos', 'Check for Updates…')],
          },
          {
            q: 'Answer “Allow Talos to update itself?”',
            where: [w('menubar', 'Allow updates…')],
            note: 'It shows only while Talos waits for your answer. The same question has an Allow updates button in the update window.',
          },
          {
            q: 'See your agent’s screen',
            where: [w('mac', 'Setup', 'Show my agent’s screen'), w('topmenu', 'Window', 'Show my agent’s screen…')],
          },
        ],
      },
    ],
  },
  {
    id: 'setup',
    title: 'First setup, in order',
    blocks: [
      {
        kind: 'p',
        text: `You need no invite and no server to start: without them you have the whole app on this Mac. The long guide, for people who run everything themselves, is ${SETUP_GUIDE} in the Talos folder.`,
      },
      {
        kind: 'steps',
        items: [
          'On a Mac that is not set up yet, Talos opens [[Set up Talos…]] by itself (it is also under the Talos icon in the Mac menu bar until setup is done). It gets itself ready, you sign in to Claude, and you choose whether to connect your phone. Then your agent starts and says hello. Nothing else is needed here.',
          'To use a folder you already have, choose [[Use a folder I already have…]] in ((Settings → This Mac → Setup)). Type or browse to the folder, then press Create (a new Talos agent in a new or empty folder), Adopt (a Claude Code folder you already use: a card shows what would change, and only its tool settings, plus the hooks of any tool apps you have, change) or Choose (a Talos agent folder you already have). To use your own start-up command instead, open ((Settings → This Mac → Setup → Import my start command)), paste the whole command and press Import.',
          'Connect this Mac: [[Connect this Mac…]] in the Window menu, under the Talos icon when it says this Mac isn’t connected, or in ((Settings → This Mac → Accounts)). Talos shows four words in a small Sign this Mac in window: press The words match when they are the same as the Talos window (They don\u2019t match if they differ). The button does all of it for you.',
          'Allow the macOS permissions in ((Settings → This Mac → Permissions)).',
          'Start Talos: ((Menu bar → Start Talos)). The first start of an agent folder shows a confirmation in a Talos popup that you answer yourself.',
          'Connect your phone: on your Mac, in ((Settings → This Mac → Accounts)), press Connect a phone… to get a setup link. If the button says [[Use Talos on your phone…]], press it: it leads you to a small server of your own, or takes an invite, and then shows the code for your phone. For a phone browser, open the link on the phone. For the iPhone app, copy the link and paste it into the app with [[Paste a setup link]] on its sign-in screen: opening the link on the iPhone opens Safari, which sets up a Home Screen copy instead.',
        ],
      },
      {
        kind: 'p',
        text: 'Anything you change in the settings of this Mac before step 1 is kept, and joins your setup when you Create, Adopt, Choose or Import.',
      },
    ],
  },
  {
    id: 'fix',
    title: 'Fix it',
    blocks: [
      {
        kind: 'fix',
        rows: [
          {
            id: 'no-notifications',
            q: 'I get no notifications',
            steps: [
              'Open ((Settings → Notifications & voice → Notifications)). Check [[Chat notifications]] is on, and that [[Quiet hours]] are not holding things back right now.',
              'Under [[Per thread]], make sure the thread is not set to Off.',
              'On a browser, [[Push on this device]] must read On; press [[Turn on notifications]] if it does not. On the iPhone app, open [[iPhone notifications]]; if it says it is blocked, turn notifications back on for Talos in the iPhone Settings app. On the Mac app, [[Banners on this Mac]] shows what macOS allows; if it says Blocked, allow Talos under System Settings, then Notifications.',
              'To test, press [[Send a test notification]] in a browser that has notifications on, or in the iPhone app once [[iPhone notifications]] is on. The Mac app has no test button. In a browser, if the test arrives but real ones do not, a switch, quiet hours or a thread rule is holding them back.',
            ],
          },
          {
            id: 'mac-offline',
            q: 'The app says my Mac is offline',
            steps: [
              'Look at the Talos icon in the Mac menu bar. A head with a slash through it means your agent, Talos on your Mac or the Talos server is down. Choose [[Start Talos]] there if your agent is off.',
              'A Mac that has gone to sleep cannot answer. While it is plugged in, [[Keep my Mac awake while plugged in]] in ((Settings → This Mac → General)) stops it sleeping on its own. A closed lid or Sleep from the Apple menu still puts it to sleep.',
              'In ((Settings → This Mac → Setup)), press Show next to [[Problem report]]: it opens the log file in Finder.',
              '((Settings → Help & updates → Connection details)) on your phone shows what the server can see, even while the Mac is off.',
            ],
          },
          {
            id: 'new-mac',
            q: 'My Mac died or was stolen. How do I get my agent back?',
            steps: [
              'You need a copy made earlier. On the Mac, ((Settings → This Mac → Accounts)) shows when the last one was made, and [[Make a copy…]] saves one to a drive you pick.',
              'Plug that drive into the new Mac, install Talos and open it. On the first screen, press [[I have a copy of my agent]] and choose the file whose name starts “talos”.',
              'Sign in to Claude, then sign in with your passkey in the browser page that opens. A phone or browser that was connected asks you: if it shows the same four words as the new Mac, press Yes.',
              'Your phones and browsers stay connected. If your iPhone says “This is not your Mac”, connect it again. If you have none left that is connected, the text file beside the copy has the longer way.',
              'Your schedules come back paused: turn each one on under ((Schedules)). Talos’s own keys, saved keys, sign-ins and .env files are not in the copy; your agent’s folder is, whole. You sign in to your tools again, enter saved keys again and give webhooks new secrets.',
              'If the old Mac was stolen, open ((Settings → Account & devices → Your devices)) now and press [[Remove]] on every device you don’t have with you.',
            ],
          },
          {
            id: 'locked-out',
            q: 'I am locked out on my iPhone',
            steps: [
              'The iPhone app signs in with a setup link from your Mac, not a password. On your Mac, in ((Settings → This Mac → Accounts)), press Connect a phone… to get a new one.',
              'On the iPhone, press [[Paste a setup link]] on the sign-in screen and paste the link.',
              'Signing out of the iPhone app, or removing it, always needs a new link. Nothing is deleted from your Mac.',
            ],
          },
          {
            id: 'dialog',
            q: 'The agent is stuck on a dialog',
            steps: [
              'A dot on the Talos icon in the Mac menu bar means something needs you. Open ((Settings → This Mac → Setup → Show my agent’s screen)) and answer the dialog in the pane yourself.',
              'To have Talos show it for you, turn on [[Show my agent’s screen when it needs me]] in ((Settings → This Mac → Agent)).',
            ],
          },
          {
            id: 'no-replies',
            q: 'No replies after a restart',
            steps: [
              'The first line under the Talos icon in the Mac menu bar says what is wrong. If it says your phone can’t reach your agent, or stays on checking the connection, restart your agent once ([[Restart my agent]]) so it runs the current version of Talos on your Mac.',
              'If Talos says “Another agent is already using this account”, your agent is still running in another window. Stop that one first.',
              'In ((Settings → This Mac → Setup)), press Show next to [[Problem report]]: it opens the log file in Finder.',
            ],
          },
          {
            id: 'update-not-running',
            q: 'The update didn’t work: “your agent isn’t running normally”',
            steps: [
              'Install it anyway: press [[Try again]], then [[Install]]. A new version can get your agent running again.',
              'If setup isn’t finished, finish it first. A Mac whose first setup stopped before your agent ever started (for example, Claude is not signed in yet) shows this message. Open the Talos window, finish the step it is on, and Talos installs the update by itself within an hour.',
              'If setup cannot be finished, install Talos again the way you first installed it. That installs the latest Mac app directly, and your agent folder is kept.',
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'schedules',
    title: 'Schedules: jobs that run on a timer',
    blocks: [
      {
        kind: 'p',
        text: 'A scheduled job is something your agent does on a timer, such as a morning summary. Jobs live on the [[Schedules]] tab. Press [[New]] there and pick one of the ways to make a job.',
      },
      {
        kind: 'steps',
        items: [
          'Tell your agent: opens your agent’s thread with “Set up a scheduled job:” in the message box. Finish the sentence with what to do and when, then send it.',
          '[[Fill in a form]]: you fill in the name, the time and what the job should do, and Talos shows you what it will save before it counts.',
          '[[Heartbeat]]: a check that runs several times a day and wakes your agent only when something needs it. It is offered only when you have no Heartbeat yet and your computer supports it.',
        ],
      },
      {
        kind: 'p',
        text: 'In the form, Runs in says who does the job. [[With my live agent]] hands it to your running agent, so the agent has to be running. [[In the background (no agent needed)]] runs it without your agent and with no one watching, so use it only for jobs you trust.',
      },
      {
        kind: 'p',
        text: 'Each job in the list has a switch. Turn it off to pause that one job and on to let it run again; a job that is off has its switch off, and turning it on asks you to approve the change. [[Pause all]] (on a phone, in the [[More]] menu at the top) stops every job at once, after you confirm; the banner at the top then has a [[Resume]] button. Open a job and press [[Run now]] to run it straight away.',
      },
      {
        kind: 'p',
        text: 'A job that says on hold has had its instructions changed outside the app, for example by editing its file. It will not run, and Run now and Pause are off, until you look at the change. Press [[Review]] in the banner, or open the job and press [[Review change]]. Talos shows exactly what changed, and the job runs again once you approve it.',
      },
      {
        kind: 'p',
        text: 'If your agent says Talos does not manage this scheduler yet, the scheduler on your computer was set up before Talos took it over, so Talos refuses to change its jobs. The message names the step to take on that computer, outside the app.',
      },
    ],
  },
  {
    id: 'keys',
    title: 'Keyboard shortcuts',
    blocks: [
      {
        kind: 'keys',
        groups: [
          {
            title: 'Mac app, top menu',
            rows: [
              {
                keys: '⌘,',
                what: 'Settings…',
                when: 'While Talos is the front app. The top menu appears when a Talos window is open or the Dock icon is on.',
              },
              { keys: '⌘T', what: 'Show Talos', when: 'Same as above.' },
              { keys: '⌘N', what: 'Quick message…', when: 'Same as above.' },
              { keys: '⌘R', what: 'Reload', when: 'Same as above.' },
              { keys: '⌘W', what: 'Close', when: 'Same as above.' },
              { keys: '⌘M', what: 'Minimize', when: 'Same as above.' },
              { keys: '⌘H', what: 'Hide Talos', when: 'Same as above.' },
              { keys: '⌥⌘H', what: 'Hide Others', when: 'Same as above.' },
              {
                keys: '⌘Q',
                what: 'Quit Talos',
                when: 'Hold it for about a second and let go, or press it twice quickly. One press only shows a reminder. Choose Hold, Press twice or At once in ((Settings → This Mac → General → Quit with ⌘Q)).',
              },
            ],
          },
          {
            title: 'Mac app, Terminal screen',
            rows: [
              {
                mentionsPalette: true,
                keys: 'Ctrl+1 to Ctrl+9',
                what: 'Switch to tab 1 to 9 (your agent first)',
                when: 'On the Terminal screen, while its tabs show. Show my agent’s screen… in the menu has no key: ⌘K is the command palette in the Talos window.',
              },
            ],
          },
          {
            title: 'Mac app, from anywhere',
            rows: [
              {
                keys: '⌃⌥Space',
                what: 'Quick message',
                when: 'From any app. This is the default; change it in ((Settings → This Mac → Setup)). In the box, ⌘↩ sends and Esc closes it.',
              },
              {
                keys: '⌃⌥⌘S',
                what: 'Screenshot into a thread',
                when: 'Drag over part of the screen; the picture waits in your last thread’s message box, not sent. Esc cancels. macOS asks for Screen Recording the first time.',
              },
            ],
          },
          {
            title: 'Mac app, Menu bar menu',
            rows: [
              { keys: '⌘T', what: 'Open Talos', when: 'Shown beside the item in the Talos icon’s menu.' },
              { keys: '⌘N', what: 'Send a quick message…', when: 'Shown beside the item in the Talos icon’s menu.' },
              { keys: '⌘,', what: 'Settings…', when: 'Shown beside the item in the Talos icon’s menu.' },
              { keys: '⌘Q', what: 'Quit Talos', when: 'If your agent stops with the app, the item’s name says so.' },
            ],
          },
          {
            title: 'Mac app, the Talos window',
            rows: [
              {
                keys: '⌘[',
                command: 'threadPrev',
                what: 'Previous thread',
                when: 'In the Mac app only, not while typing in a box. In a web browser these two keys stay Back and Forward.',
              },
              {
                keys: '⌘]',
                command: 'threadNext',
                what: 'Next thread',
                when: 'Same as above.',
              },
            ],
          },
          {
            title: 'In a web browser on a computer',
            rows: [
              {
                keys: '⌘1 to ⌘9, or Ctrl+1 to Ctrl+9',
                command: 'thread1',
                what: 'Open thread 1 to 9, in the order of the thread list',
                when: 'On the app’s main screens. Not on this Help page or the sign-in screen.',
              },
              {
                keys: '⌘K or Ctrl+K',
                command: 'palette',
                what: 'Open the command palette',
                when: 'On the app’s main screens, also while you type. Not on this Help page or the sign-in screen. It lists the threads you opened last first, and forgives a typing slip or a missing accent. It jumps to a thread, searches all messages, opens Schedules, Memory or Settings, starts a new thread, runs a / command and opens the top waiting card. It never answers a card.',
              },
              {
                keys: '⌘J or Ctrl+J',
                command: 'needsYou',
                what: 'Open the notifications',
                when: 'On the app’s main screens. Tab moves, Enter opens a line. The card’s own buttons are the only way to answer it.',
              },
              {
                keys: '⌘F or Ctrl+F',
                command: 'findInThread',
                what: 'Search this thread',
                when: 'In a thread. On other screens the browser keeps the key.',
              },
              {
                keys: '⌘S or Ctrl+S',
                what: 'Save the message for later',
                when: 'In the message box.',
              },
              {
                keys: '⌘. or Ctrl+.',
                command: 'sessionPanel',
                what: 'Open or close the Agent panel',
                when: 'In a thread that has an Agent panel.',
              },
              {
                keys: '⌘/ or Ctrl+/',
                command: 'shortcuts',
                what: 'Show the keyboard shortcuts',
                when: 'On the app’s main screens. The list is also in Settings.',
              },
              {
                keys: '⌘\\ or Ctrl+\\',
                command: 'sidebar',
                what: 'Fold or unfold the sidebar',
                when: 'On the main screens wide enough to show the sidebar, and not while a sheet is open.',
              },
              {
                keys: 'Esc',
                command: 'close',
                what: 'Close the side panel',
                when: 'On the app’s main screens. Not on this Help page or the sign-in screen.',
              },
              {
                keys: 'Enter',
                what: 'Send the message',
                when: 'In the message box on a computer. Shift+Enter starts a new line. You can choose Command+Enter instead in Settings, under Keyboard shortcuts. On a touch screen Enter is always a new line.',
              },
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'limits',
    title: 'What cannot be done',
    blocks: [
      {
        kind: 'limits',
        rows: [
          {
            q: 'Delete a thread that is still in use',
            a: 'Archive it first. Delete is offered only for an archived thread, never for Main, and only when your Mac is up to date.',
          },
          {
            q: 'Change the iPhone app’s server address',
            a: 'You can’t edit it. To use another Talos server, choose Add a Mac in Settings, under Account & devices (with several Macs: Your Macs, then Add a Mac), and scan its setup code. The first one stays. This needs the current iPhone app.',
          },
          { q: 'Rename a device', a: 'Your devices shows a device’s name and lets you remove it. It has no rename.' },
        ],
      },
    ],
  },
  {
    id: 'report-bug',
    title: 'Report a bug',
    blocks: [
      {
        kind: 'p',
        text: 'Something broke? Choose [[Report a bug]] at the bottom of the screen on a phone (in a thread, tap Open menu, then the gear), in the ⋯ menu at the top of a thread on a computer, in ((Settings → Help & updates → Report a problem)), at the end of this section, or in the command palette (Command-K). Talos takes a picture of the screen you were on. Mark it up with Pen, Arrow, Box or Text, and use Blur to hide anything private: Blur really pixelates that part of the picture before it is sent. Say what went wrong, then press [[Send report]]. Opening the form brings recent errors and log lines from your Mac to your screen, through your Talos server, which doesn’t store them. The report is sent only when you press the button.',
      },
      {
        kind: 'p',
        text: BUG_CAPTURE_LIMITS,
      },
      {
        kind: 'p',
        text: 'What goes with it: the versions of the app, Talos on your Mac, the Talos server and Claude Code, which thread and screen you were on, the recent errors, and the last 200 log lines. Keys, tokens and your home folder are taken out first. The last 5 messages of the thread go along only if you turn that on. [[Preview everything that will be sent]] shows every word of it.',
      },
    ],
  },
  {
    id: 'about',
    title: 'About',
    blocks: [
      {
        kind: 'p',
        text: 'Logs. The Mac app writes its log to ~/Library/Logs/Talos/supervisor.log. ((Settings → This Mac → Setup)) has [[Mac app’s log]], which opens it in Finder, and [[Settings file]] for your Talos settings file. Talos on your Mac writes bridge.log in ~/.config/talos/app (or the folder named by TALOS_APP_HOME). [[Problem report]] there opens the log file in Finder.',
      },
      {
        kind: 'p',
        text: 'Updating. The Mac app can update itself. Choose [[Check for Updates…]] in the Talos menu at the top of the screen. [[About Talos]] in the same menu opens a small Talos window with the version and a Check for Updates button; the answer (up to date, an update ready, or why it cannot update yet) shows right there, with Update now or Allow updates when one is needed. If Talos asks “Allow Talos to update itself?”, it has found a Talos code folder it has not used before: press Allow updates only if it is the folder you installed from (Not now hides it until the next update or the next time Talos starts, and [[Allow updates…]] in the Menu bar menu brings it back). A small window shows what is happening: downloading, waiting for the Talos server, waiting for a quiet moment, restarting your agent, done. If something goes wrong it says so in one line and where the log is. When an update has been downloaded and checked, [[Install update…]] appears in the Menu bar menu. Click Update now to install it as soon as your agent is not in the middle of a turn (the Return key never presses it, and it never installs while you are typing), or Later to keep it for a quiet moment (Talos then installs it by itself when no agent is working, and waits up to 2 hours for that). One update moves the app, the Talos folder and your agent together; your agent restarts and carries on its conversation. The Talos server does not follow releases by itself: if the window says it is behind, redeploy it in Railway. After an update, choose [[Restart my agent]] so it runs the new code: it keeps running the old code until you do. If you build the Mac app yourself, run apps/desktop/scripts/build-app.sh and then apps/desktop/scripts/install.sh from the Talos folder; with tmux the agent keeps running through it. The iPhone app updates through TestFlight.',
      },
      {
        kind: 'p',
        text: 'Removing Talos. In ((Settings → This Mac → Setup)), press Remove… next to [[Remove Talos from this Mac]]. Your agent, its threads and its schedules stop, and nothing of Talos starts anymore when you log in. Talos then quits and shows you the app in Finder: drag it to the Trash.',
      },
      {
        kind: 'p',
        text: 'Your agent’s folder, notes, messages and schedules stay on your Mac. Tick [[Also show my agent’s folder, messages and schedules]] before Talos quits if you want to delete them too. If you open Talos again, Talos asks once whether to turn your schedules on again. Later you can do it in Schedules, with [[Turn on]].',
      },
      {
        kind: 'p',
        text: 'If you have your own Talos server, delete it where it runs, for example the project in Railway. More is under “Uninstalling” in docs/SETUP.md.',
      },
    ],
  },
]

/** A message the Ask button puts in the box. The owner reads and sends it; Talos never sends it for them. */
export const ASK_DRAFT = 'I need help with Talos. '

/** Every sentence as plain text, markers removed: for the search box, the tests, and any other reader of this page. */
export function stripMarkers(text: string): string {
  return text
    .replace(/\[\[(.+?)\]\]/g, '$1')
    .replace(/\{\{(.+?)\}\}/g, '$1')
    .replace(/\(\((.+?)\)\)/g, '$1')
}

export function whereText(x: Where): string {
  return [PLACE_NAME[x.place], ...x.path].join(' → ')
}

/** All the text of a block, for search. */
export function blockText(b: Block): string {
  switch (b.kind) {
    case 'p':
      return stripMarkers(b.text)
    case 'steps':
      return b.items.map(stripMarkers).join(' ')
    case 'where':
      return b.rows.map(rowText).join(' ')
    case 'fix':
      return b.rows.map((r) => `${r.q} ${r.steps.map(stripMarkers).join(' ')}`).join(' ')
    case 'keys':
      return b.groups
        .map((g) => `${g.title} ${g.rows.map((r) => `${r.keys} ${r.what} ${stripMarkers(r.when)}`).join(' ')}`)
        .join(' ')
    case 'limits':
      return b.rows.map((r) => `${r.q} ${stripMarkers(r.a)}`).join(' ')
  }
}

export function rowText(r: QA): string {
  return `${r.q} ${r.where.map(whereText).join(' ')} ${stripMarkers(r.note ?? '')}`
}

export function allText(): string {
  return HELP_SECTIONS.map((s) => `${s.title}\n${s.blocks.map(blockText).join('\n')}`).join('\n')
}
