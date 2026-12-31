import { join } from 'node:path'
import { loadEnv } from '../src/config.ts'
import { repairAgentFolder } from '../src/repair-agent-folder.ts'
import { talosPython } from '../src/talos-python.ts'
import { tmp } from './apps/helpers.ts'
import { realPython } from './python.ts'

export function repairHome() {
  return { dir: tmp('repair-agent-'), home: tmp('repair-home-'), userHome: tmp('repair-user-') }
}

export function repair({ dir, home, userHome }: ReturnType<typeof repairHome>, apply: boolean) {
  const env = loadEnv({ TALOS_APP_HOME: home, PATH: process.env.PATH, HOME: userHome })
  const run = () => repairAgentFolder(env, dir, apply, { userHome, kitHome: join(userHome, 'no-kit') })
  // Resolve the version manager once for the plan and write, only if the bridge would use it.
  return talosPython()?.endsWith('/shims/python3') ? withEnv('TALOS_PYTHON', realPython(), run) : run()
}

export function withEnv<T>(key: string, value: string | undefined, fn: () => T): T {
  const saved = process.env[key]
  const set = (v?: string) => {
    if (v === undefined) delete process.env[key]
    else process.env[key] = v
  }
  try {
    set(value)
    return fn()
  } finally {
    set(saved)
  }
}
