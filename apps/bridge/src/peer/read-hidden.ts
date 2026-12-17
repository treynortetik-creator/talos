// Reads one line from the terminal with no echo (`talos-app peer add`, `talos-app slack bot-token`).
/**
 * One line from the terminal with no echo (raw mode); falls back to a plain line when stdin is not a terminal. Echo goes off BEFORE the
 * question is written, so a program on the other end of a pty that waits for the question before it types (the Mac app) never types
 * into an echoing terminal.
 */
export async function readHidden(
  question: string,
  io: { stdin: NodeJS.ReadStream; stdout: NodeJS.WriteStream } = { stdin: process.stdin, stdout: process.stdout },
): Promise<string> {
  const { stdin, stdout } = io
  if (!stdin.isTTY) {
    stdout.write(question)
    for await (const line of console) return String(line)
    return ''
  }
  stdin.setRawMode(true)
  stdout.write(question)
  stdin.resume()
  return await new Promise<string>((resolve) => {
    let text = ''
    const on = (chunk: Buffer) => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          stdin.setRawMode(false)
          stdin.pause()
          stdin.off('data', on)
          stdout.write('\n')
          return resolve(text)
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false)
          process.exit(130)
        }
        text = ch === '\u007f' ? text.slice(0, -1) : text + ch
      }
    }
    stdin.on('data', on)
  })
}
