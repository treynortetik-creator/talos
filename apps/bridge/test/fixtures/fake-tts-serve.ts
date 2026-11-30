// Test double for a voice command that can stay running (TALOS_APP_TTS_SERVE=1). `file <out> <text> <dir>` writes one file and
// exits; `file <dir> --serve` prints `ready`, then answers one JSON line {"id","out","text"} at a time with `ok <id>`, and stops
// when stdin closes. A text that starts with FAIL gets `error <id> the model refused`; HANG never gets an answer; CRASH makes
// it exit mid-piece; CHATTY gets a stray line before its answer; WRONGID an `ok` for another id; LATE gets its answer and then a stray line. <dir> gets one
// file per process start (so a test can count them) and a line per piece served; a file `no-ready` in it makes the serve mode
// never say ready; a file `spawn-child` makes it start a child process (its pid in `child-pid`).
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(3)
const serve = args[args.length - 1] === '--serve'
const log = (serve ? args[0] : args[2]) as string
writeFileSync(join(log, `start-${process.pid}`), serve ? 'serve' : 'once')
if (!serve) {
  writeFileSync(args[0] as string, `ONCE:${args[1]}`)
  process.exit(0)
}
if (existsSync(join(log, 'no-ready'))) {
  await new Promise((r) => setTimeout(r, 120_000)) // never ready; the bridge gives up and kills it
  process.exit(0)
}
// a wrapper whose model runs in a child of its own: the child must go when the bridge stops the group
if (existsSync(join(log, 'spawn-child'))) writeFileSync(join(log, 'child-pid'), String(Bun.spawn(['sleep', '60']).pid))
process.stdout.write('ready\n')
let buf = ''
for await (const chunk of process.stdin) {
  buf += new TextDecoder().decode(chunk as Uint8Array)
  let i = buf.indexOf('\n')
  while (i >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    const req = JSON.parse(line) as { id: string; out: string; text: string }
    if (req.text.startsWith('CRASH')) process.exit(1)
    if (req.text.startsWith('HANG')) {
      i = buf.indexOf('\n')
      continue
    }
    if (req.text.startsWith('CHATTY')) process.stdout.write('loading the voice...\n')
    if (req.text.startsWith('WRONGID')) {
      process.stdout.write('ok r-not-this-one\n') // an answer, but for another request
      i = buf.indexOf('\n')
      continue
    }
    if (req.text.startsWith('FAIL')) process.stdout.write(`error ${req.id} the model refused\n`)
    else {
      writeFileSync(req.out, `WARM:${req.text}`)
      appendFileSync(join(log, 'served'), `${req.text}\n`)
      process.stdout.write(`ok ${req.id}\n`)
      if (req.text.startsWith('LATE')) setTimeout(() => process.stdout.write('ok r-stale\n'), 50)
    }
    i = buf.indexOf('\n')
  }
}
