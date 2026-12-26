# Voice input (archived 2026-11-19)

Talos used to take the owner's voice in three ways: dictation into the message box, the microphone for voice notes, and a
live call with the agent. The code is **removed from main**, not hidden: nothing
reaches it and nothing in the build loads it.

- **Archive tag:** `archive/voice-2026-11-19`, the commit `d92f4285` ("Sub-threads: a folder of its own under a parent with
  none"). Everything described here is in that tree, and this page's long form (every part, file and commit) is in git history.
- **What stays:** reading replies aloud (the bridge's TTS service, the Speak button, `reply` voice attachments), driving
  mode and the /drive screen as a listen-only screen, the agent's own `kit/scripts/stt.sh`, and the display of old voice
  notes, call records and transcripts already in a thread's history.

## What the code still carries for it

- `reply_with_voice` "when I send a voice note" (`when_voice`): dropped from the UI and from what the agent may set. A config
  that still says `when_voice` reads as `never` (`wantVoiceReply` in `packages/protocol/src/driving.ts`). The schema still
  accepts it. The default is `never`.
- Queued `voice_note` and `voice.ask` outbox entries on devices are dropped on load with one line, "An unsent voice note was
  removed (voice notes are off)".
- Config keys `thread.voice_context`, `agent.voice` and `agent.voice_persona`: the schema still **accepts** them in an old
  `config.json` and ignores them.
- Relay tables `voice_usage` and `voice_dictation_usage`: left in place. The migration files `apps/relay/migrations/voice/`
  still run (`MODULE_ORDER` in `apps/relay/src/migrate.ts` still lists `voice`), so a restored module finds them.
- The `health.beat` field `stt` (the bridge's own speech-to-text command) is always sent as `false`, because a relay from
  before this change refuses a beat without it; nothing reads it.
- The Mac app's `device.audio-input` entitlement and its Info.plist microphone text: the agent's own microphone use. The web
  page never gets the microphone, on the Mac or on iOS, and the relay sends `microphone=()`.

## How to restore

1. Decide the scope (dictate, notes, call, the /drive Talk button). `git diff archive/voice-2026-11-19 HEAD --stat` shows what changed; check the paths out of the tag with
   `git checkout archive/voice-2026-11-19 -- <paths>`. The whole folders: `apps/relay/src/voice/`, `apps/relay/src/dictate/`,
   `apps/web/src/features/voice/`, and `stt.ts` in `apps/bridge/src/`.
2. Put the wiring back by hand: the frames and settings in `packages/protocol/src`, the relay's modules, routes and
   variables, the bridge's inbound and notify code and its instructions, and the composer and /drive in the web app.
3. Set the variables, all unset or ignored now. Relay: `OPENAI_API_KEY` (live call and dictation; without it both answered
   "off"), `OPENAI_BASE_URL`, `TRANSCRIBE_MODEL`, `DICTATE_DAILY_MAX_MB`, `DICTATE_TIMEOUT_S`, `VOICE_MODEL`, `VOICE_DAILY_MAX_MIN`,
   `VOICE_SESSION_MAX_MIN`. Bridge: `TALOS_APP_STT_CMD` (JSON argv, `{in}` is the audio file, transcript on stdout),
   `TALOS_APP_STT_LONG_CMD`, `TALOS_APP_STT_LONG_AFTER_S`, `TALOS_APP_STT_TIMEOUT_S`. The relay needs the `openai` package again.
4. Put `microphone=(self)` back in the relay's `Permissions-Policy`.
5. Swift: the media-capture grant in `apps/mobile/ios/App/App/WebViewGuards.swift` and in the Mac's `WebWindow` (both always
   `.deny` now), `NSMicrophoneUsageDescription` for iOS, and `TalosAudio`'s `playAndRecord` and `record` modes. The commit "Swift: the iOS and Mac web
   views never grant the page the microphone" removed them.
6. Regenerate the fixtures (`pnpm --filter @talos-app/protocol gen:fixtures`, `node scripts/native-fixtures.ts`), then run the
   relay, bridge, protocol and web suites.
