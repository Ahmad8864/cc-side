import type { EngineInterface, ProcessRunResult } from 'claude-code'
import type {
  ChatState,
  Endpoint,
  SecuritySettings,
  StartOptions,
  StartupResult,
} from '../shared/protocol.ts'
import { errorMessage } from '../shared/errors.ts'
import {
  coveredPrompt,
  type BridgePath,
  type Host,
  type SideChat,
  type StartChoices,
} from './side-chat.ts'

// The engine calls behind the side chat's Host. The hook module hands `$` to these function
// declarations, which Claude Code 2.1.299 and later allow from another file of the mod.

export const PANE = 'side'
// The open side chat's helper, which a hot reload of the hook module would otherwise lose.
const CONNECTION = { plugin: 'cc-side', key: 'connection' } as const

/** The helper a previous load of the hook module saved, if one is still recorded. */
export async function savedConnection($: EngineInterface) {
  return (await $.state.get(CONNECTION)).value
}

/** What the side chat reaches Claude through, for the session `$` belongs to. */
export function createHost($: EngineInterface, chat: SideChat): Host {
  return {
    ...createBridgeClient($),
    write: (path, text) => $.fs.write(path, text),
    invalidate: () => {
      $.ui.invalidate('ui.render')
    },
    after: (ms, fn) => {
      $.clock.after(ms, fn)
    },
    scroll: () => {
      void $.ui.scroll({ in: PANE, to: 'end' })
    },
    reveal: (key) => {
      void $.ui.scroll({ in: PANE, to: { key } })
    },
    focus: async (key) => {
      await $.ui.focus({ requestId: PANE, key })
    },
    // Discard explicitly: hiding the host pane is not our state lifecycle.
    closePane: async () => {
      await chat.close()
      await $.ui.close({ id: PANE })
    },
    insertInMain: async (text) => fillRefusal(await $.prompt.fill({ text, mode: 'insert' })),
    copy: async (text) => (await $.ui.copy({ text })).isCopied,
    notify: (text, key) => {
      void $.ui.notify(text, { title: 'Side chat', key }).catch(() => {})
    },
    listFiles: async () => {
      const listing = await $.process.run(['git', 'ls-files', '-z', '-co', '--exclude-standard'])
      return listing.exitCode === 0 ? listing.stdout.split('\0').filter(Boolean) : []
    },
    readEditing: async () => (await $.store.get('canEdit')) === true,
    saveEditing: async (canEdit) => {
      await $.store.set('canEdit', canEdit)
    },
    saveConnection: async (endpoint) => {
      await $.state.set(CONNECTION, endpoint)
    },
  }
}

// The engine's version; engines before 2.1.284 cannot say.
export async function claudeVersion($: EngineInterface) {
  try {
    return (await $.session.version()).version
  } catch {
    return undefined
  }
}

// Why the main prompt did not take text, in words the person can act on.
function fillRefusal({ isFilled, refusal }: { isFilled: boolean; refusal?: string }) {
  if (isFilled) return undefined
  return refusal === 'dialog' ? coveredPrompt : 'The main prompt is not available right now.'
}

function createBridgeClient($: EngineInterface) {
  let helper: string[] | undefined
  return {
    async options(choices: StartChoices): Promise<StartOptions> {
      const isolatedTest = !!(await $.env.get('CC_SIDE_TEST'))
      const { permissions, sandbox } = await $.settings.read()
      return {
        parentSessionId: await $.session.id(),
        cwd: await $.session.cwd(),
        model: await $.session.model(),
        ...choices,
        allowEmptyParent: (await $.session.messages()).length === 0,
        securitySettings: { permissions, sandbox } as SecuritySettings,
        ...(isolatedTest ? { isolatedTest, settingSources: ['project', 'local'] } : {}),
      }
    },

    async start(options: StartOptions): Promise<Endpoint> {
      helper ??= await helperCommand($)
      const failed = (cause: string) =>
        new Error(
          `Could not start the side helper: ${cause.replace(/\.$/, '')}. Reinstall cc-side, or check the development setup if running from source.`,
        )
      let output: ProcessRunResult
      try {
        output = await $.process.run(helper, { stdin: JSON.stringify(options), timeoutMs: 15000 })
      } catch (error) {
        throw failed(errorMessage(error))
      }
      let startup: StartupResult
      try {
        startup = JSON.parse(output.stdout)
      } catch {
        throw failed(crashCause(output.stderr))
      }
      if ('error' in startup) throw new Error(startup.error)
      return startup
    },

    async request(endpoint: Endpoint, path: BridgePath, body?: unknown): Promise<ChatState> {
      const response = await $.http.fetch(endpoint.url + path, {
        method: path === '/state' ? 'GET' : 'POST',
        headers: {
          Authorization: `Bearer ${endpoint.token}`,
          'Content-Type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      if (!response.ok) {
        let message = response.text
        try {
          message = JSON.parse(response.text).error ?? message
        } catch {
          /* Plain-text errors also occur before the bridge accepts a request. */
        }
        throw new Error(message)
      }
      return JSON.parse(response.text)
    },
  }
}

// What a crashed runtime said went wrong: the first line naming an error, since Node ends
// its report with its version.
function crashCause(stderr: string) {
  const lines = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const cause = lines.find((line) => /error/i.test(line)) ?? lines[0] ?? 'it exited without a reply'
  return cause.slice(0, 300)
}

// The runtimes that run the helper, in the order tried, with the oldest major of each.
const runtimes = { node: 18, bun: 1 }

// The helper on the first runtime on PATH; CC_SIDE_BUN runs the source in development.
async function helperCommand($: EngineInterface) {
  const bun = await $.env.get('CC_SIDE_BUN')
  if (bun) return [bun, `${$.plugin.root}/bridge/main.ts`]
  for (const [runtime, oldest] of Object.entries(runtimes)) {
    const version = await $.process.run([runtime, '--version']).then(
      (result) => result.stdout,
      () => '',
    )
    if (Number(/\d+/.exec(version)?.[0]) >= oldest) return [runtime, `${$.plugin.root}/helper.mjs`]
  }
  throw new Error('Node.js 18 or later, or Bun, was not found. Install one before using cc-side.')
}
