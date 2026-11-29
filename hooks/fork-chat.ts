import type {
  Activity,
  ChatMessage,
  ChatState,
  Endpoint,
  SideModel,
  StartOptions,
  Usage,
} from '../shared/protocol.ts'
import { localCommands, parseCommand } from '../shared/commands.ts'
import { cleanText } from '../shared/editor.ts'
import { messageLimit } from '../shared/limits.ts'
import { effortLevels, modelLabel } from '../shared/models.ts'
import {
  earlierDiscussion,
  editingNote,
  editingOff,
  sideInstruction,
} from '../bridge/instructions.ts'
import type { BridgePath } from './side-chat.ts'

// The experimental in-engine side chat (CC_SIDE_FORK=1): a fork of main that Claude Code
// itself runs, in place of the Agent SDK helper. It answers the helper's protocol, so the
// pane and SideChat are unchanged. Nothing here calls `$`: the hook module passes the
// engine in as ForkEngine and feeds the fork's events to the chat that owns it.

/** What a side chat needs from Claude Code's engine. */
export type ForkEngine = {
  spawn: (prompt: string) => Promise<{ agentId: string } | { deny: string }>
  send: (agentId: string, text: string) => Promise<{ isDelivered: boolean; reason?: string }>
}

/** A piece of a fork's model response, as `turn.step` streams it. */
export type StepChunk =
  | { kind: 'text' | 'thinking'; index: number; text: string }
  | { kind: 'tool'; index: number; id: string; name: string }
  | { kind: 'input'; index: number; json: string }
  | { kind: 'stop' | 'engine' }

/** A finished model response of a fork, as `turn.step` resolves it. */
export type StepResult = {
  turnId: string
  index: number
  toolUses: readonly { name: string; input: unknown }[]
  usage: (Partial<Usage> & { model?: string }) | null
}

/** A tool result in a fork's transcript, as `$.session.messages` lists it. */
export type ToolResult = { tool_use_id: string; text: string; isError: boolean }

// Claude's own file-changing tools, which a read-only side chat refuses.
export const editTools = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])

// Forks run under Claude Code's one-shot worker brief; the side chat is a conversation.
const forkBrief =
  'You are running as a fork, but this is a side chat with the user, not a one-shot task: ignore the fork guidelines about restating the task, reporting once and not asking questions, and answer conversationally. Nothing you write reaches the main conversation. The user\'s later messages arrive framed as messages "from the coordinator"; they are the user\'s own follow-ups, to answer here.'
const outputLimit = 6000

// The models a fork can be switched to. A fork inherits main's, and `turn.step` sends
// another when the user picks one: the engine has no model catalog to list.
export const forkModels: SideModel[] = [
  { value: 'opus', displayName: 'Opus', description: 'Opus · Most capable' },
  { value: 'sonnet', displayName: 'Sonnet', description: 'Sonnet · Fast and capable' },
  { value: 'haiku', displayName: 'Haiku', description: 'Haiku · Fastest' },
]

/** One side chat run as a fork: the helper's ChatState, kept from the fork's events. */
export class ForkChat {
  readonly state: ChatState = {
    revision: 0,
    status: 'ready',
    messages: [],
    permissions: [],
    requests: [],
    textDeltas: 0,
    commands: localCommands,
    models: forkModels,
  }
  agentId: string | undefined
  private chosenModel: string | undefined
  private chosenEffort: (typeof effortLevels)[number] | undefined
  private earlier = ''
  private editingChanged = false
  private stopping = false
  private closed = false
  // A step's blocks by content index, and each tool call's row by its id.
  private readonly stepTools = new Map<number, ChatMessage>()
  private readonly tools = new Map<string, ChatMessage>()
  private readonly submissions = new Map<string, { text: string; result: Promise<void> }>()

  constructor(
    options: StartOptions,
    private readonly engine: ForkEngine,
    private readonly adopt: (agentId: string, chat: ForkChat) => void,
    mainModel = options.model,
  ) {
    this.state.model = options.model
    // A refresh starts a new fork on main's model: keep the side's own choices.
    if (options.model !== mainModel) this.chosenModel = options.model
    if (options.effort) this.chosenEffort = options.effort
    this.state.cwd = options.cwd
    this.state.canEdit = options.canEdit ?? false
    // Main's own effort: a fork inherits it, so nothing is sent until the user picks one.
    this.state.effort = options.effort ?? 'auto'
    if (options.carried?.length) {
      this.earlier = earlierDiscussion(options.carried)
      this.state.messages = [
        ...options.carried,
        {
          id: `notice:${Date.now()}`,
          role: 'notice',
          text: "Refreshed with the main chat's latest context",
        },
      ]
    }
  }

  get canEdit() {
    return this.state.canEdit ?? false
  }

  get isClosed() {
    return this.closed
  }

  /** Answers one of the helper's requests. */
  async handle(path: BridgePath, body?: unknown): Promise<ChatState> {
    const input = (body ?? {}) as Record<string, unknown>
    if (path === '/send') await this.submitOnce(String(input.id), String(input.text))
    else if (path === '/edit') this.setEditing(input.canEdit === true)
    else if (path === '/stop') this.stop()
    else if (path === '/close') this.close()
    else if (path === '/permission')
      throw new Error('Approvals for this side chat are in the main chat.')
    return this.state
  }

  private submitOnce(id: string, text: string) {
    const prior = this.submissions.get(id)
    if (prior) {
      if (prior.text !== text)
        return Promise.reject(new Error('A send identifier cannot be reused for another message'))
      return prior.result
    }
    const result = this.submit(text)
    this.submissions.set(id, { text, result })
    if (this.submissions.size > 128) this.submissions.delete(this.submissions.keys().next().value!)
    return result
  }

  private async submit(text: string) {
    const command = parseCommand(text)
    if (command?.name === 'stop') return this.stop()
    this.assertIdle()
    if (!command) return this.send(text)
    if (command.name === 'model') return this.chooseModel(command.args)
    if (command.name === 'effort') return this.chooseEffort(command.args)
    if (command.name === 'edit') return this.chooseEditing(command.args)
    if (command.name === 'help') return this.local(help)
    // Claude Code's own commands and skills need a prompt of their own, which a fork has not.
    throw new Error(`Unknown side command /${command.name}. Type / to see available commands.`)
  }

  private assertIdle() {
    if (this.closed) throw new Error('Conversation is closed. Close and reopen /side.')
    if (this.state.status === 'working')
      throw new Error('Wait for the current reply, or stop it first')
  }

  private async send(text: string) {
    if (!text.trim() || text.length > messageLimit)
      throw new Error(`Enter a message of at most ${messageLimit.toLocaleString('en')} characters`)
    const first = !this.agentId
    const preface = first
      ? `${sideInstruction(this.state.canEdit, this.earlier)}\n\n${forkBrief}`
      : this.editingChanged
        ? editingNote(this.state.canEdit)
        : ''
    const content = preface ? `${preface}\n\n${text}` : text
    this.state.messages.push({
      id: `user:${this.state.messages.length}:${Date.now()}`,
      role: 'user',
      text,
    })
    this.state.status = 'working'
    this.state.activity = { phase: 'requesting', startedAt: Date.now() }
    this.state.error = undefined
    this.state.notice = undefined
    this.changed()
    try {
      if (first) {
        const spawned = await this.engine.spawn(content)
        if ('deny' in spawned) throw new Error(`Claude Code refused the side chat: ${spawned.deny}`)
        this.agentId = spawned.agentId
        this.adopt(spawned.agentId, this)
      } else {
        const sent = await this.engine.send(this.agentId!, content)
        if (!sent.isDelivered)
          throw new Error(`The side chat did not take the message: ${sent.reason ?? 'unknown'}`)
      }
      this.editingChanged = false
      this.earlier = ''
    } catch (error) {
      this.state.status = 'ready'
      this.state.activity = null
      this.changed()
      throw error
    }
  }

  private chooseModel(name: string) {
    if (!name) {
      const current = modelLabel(this.state.model ?? '', forkModels)
      return this.local(
        `**${current}**${this.chosenModel ? '' : " (the main chat's)"}\n\n` +
          forkModels.map((m) => `- /model ${m.value} — ${m.description}`).join('\n') +
          "\n\nOr give a model ID. Another model than main's reads none of main's prompt cache.",
      )
    }
    // turn.step sends any alias or ID; an unknown one fails at the next request.
    this.chosenModel = name
    this.state.model = name
    this.state.notice = undefined
    this.changed()
  }

  private chooseEffort(level: string) {
    const levels = [...effortLevels, 'auto']
    const choices = new Intl.ListFormat('en', { type: 'disjunction' }).format(levels)
    if (!level) return this.local(`Effort: ${this.state.effort}. Use /effort ${choices}.`)
    if (!levels.includes(level)) throw new Error(`Choose ${choices}.`)
    this.state.effort = level
    this.chosenEffort = level === 'auto' ? undefined : (level as (typeof effortLevels)[number])
    this.changed()
  }

  private chooseEditing(setting: string) {
    if (setting === 'on' || setting === 'off') return this.setEditing(setting === 'on')
    if (setting) throw new Error('Choose on or off.')
    this.local(
      `File edits are ${this.canEdit ? 'on' : 'off'}. Use /edit on or /edit off; new side chats start the same way.`,
    )
  }

  private setEditing(canEdit: boolean) {
    if (this.state.canEdit === canEdit) return
    this.state.canEdit = canEdit
    this.editingChanged = !!this.agentId
    this.changed()
  }

  private local(text: string) {
    this.state.messages.push({
      id: `local:${this.state.messages.length}`,
      role: 'assistant',
      text,
      local: true,
    })
    this.state.notice = undefined
    this.changed()
  }

  private stop() {
    if (this.state.status !== 'working') return
    this.stopping = true
    this.activity('stopping')
    this.changed()
  }

  private close() {
    if (this.closed) return
    this.closed = true
    // A running turn ends at its next model request; the fork is then left at rest.
    this.stopping = this.state.status === 'working'
    this.state.status = 'closed'
    this.state.activity = null
    this.state.messages = []
    this.tools.clear()
    this.submissions.clear()
    this.changed()
  }

  // Engine events, in the order a turn raises them.

  /** Whether the fork's next model request should be skipped, ending its turn. */
  get shouldStop() {
    return this.stopping || this.closed
  }

  /** The model and effort the fork's next request should carry, where the user chose one. */
  stepOptions(): { model?: string; effort?: (typeof effortLevels)[number] } {
    return {
      ...(this.chosenModel ? { model: this.chosenModel } : {}),
      ...(this.chosenEffort ? { effort: this.chosenEffort } : {}),
    }
  }

  /** Takes one streamed piece; true when the user stopped the reply and the step should end. */
  chunk(turnId: string, step: number, chunk: StepChunk): boolean {
    if (this.shouldStop) return true
    if (chunk.kind === 'thinking') this.activity('thinking')
    else if (chunk.kind === 'text') {
      this.activity('responding')
      this.block(`${turnId}:${step}:${chunk.index}`, 'assistant').text += chunk.text
      this.state.textDeltas++
    } else if (chunk.kind === 'tool') {
      this.activity('tool')
      const tool = this.block(chunk.id, 'tool', chunk.name)
      tool.toolInput = ''
      this.stepTools.set(chunk.index, tool)
    } else if (chunk.kind === 'input') {
      const tool = this.stepTools.get(chunk.index)
      if (tool) tool.toolInput = (tool.toolInput ?? '') + chunk.json
    } else return false
    this.changed()
    return false
  }

  /** Takes a finished model response: its usage, and its tool calls' whole arguments. */
  stepDone(result: StepResult) {
    const tools = [...this.stepTools.values()]
    result.toolUses.forEach((use, i) => {
      if (tools[i]) tools[i].toolInput = JSON.stringify(use.input)
    })
    this.stepTools.clear()
    if (result.usage)
      this.state.requests.push({
        id: `${result.turnId}:${result.index}`,
        usage: {
          input_tokens: result.usage.input_tokens ?? 0,
          output_tokens: result.usage.output_tokens ?? 0,
          cache_read_input_tokens: result.usage.cache_read_input_tokens ?? 0,
          cache_creation_input_tokens: result.usage.cache_creation_input_tokens ?? 0,
        },
      })
    if (this.chosenModel && result.usage?.model) this.state.model = result.usage.model
    this.changed()
  }

  /** Notes the engine's verdict on a tool call: an ask is answered in main's dialog. */
  checked(tool: string, decision: string) {
    if (decision !== 'ask' || this.closed) return
    this.state.notice = `Claude is asking to use ${tool}. Answer in the main chat.`
    this.changed()
  }

  /** Takes the fork's transcript tail: the outcome of its tool calls so far. */
  toolResults(results: readonly ToolResult[]) {
    for (const result of results) {
      const tool = this.tools.get(result.tool_use_id)
      if (!tool || tool.status !== 'running') continue
      const refused = result.isError && result.text.includes(editingOff)
      tool.status = refused ? 'cancelled' : result.isError ? 'error' : 'done'
      const text = refused ? 'Blocked: this side chat is read-only.' : cleanText(result.text)
      tool.outputTruncated = text.length > outputLimit
      tool.text = tool.outputTruncated
        ? `${text.slice(0, outputLimit / 2)}\n… output truncated …\n${text.slice(-outputLimit / 2)}`
        : text
      if (this.state.notice?.startsWith('Claude is asking')) this.state.notice = undefined
    }
    this.changed()
  }

  /** Takes the end of a fork turn. */
  turnDone(turn: { reason: string; answer: string }) {
    if (this.closed) return
    this.state.activity = null
    this.state.status = 'ready'
    if (this.stopping || turn.reason === 'aborted') {
      this.state.notice = 'Stopped'
      for (const tool of this.tools.values())
        if (tool.status === 'running') {
          tool.status = 'cancelled'
          tool.text = 'Stopped by you.'
        }
    } else if (turn.reason === 'error' || turn.reason === 'refusal') {
      this.state.error = turn.answer || 'The side turn ended without a reply'
    } else if (this.state.notice?.startsWith('Claude is asking')) this.state.notice = undefined
    this.stopping = false
    this.changed()
  }

  private block(id: string, role: 'assistant' | 'tool', toolName?: string): ChatMessage {
    let block = role === 'tool' ? this.tools.get(id) : this.state.messages.find((m) => m.id === id)
    if (!block) {
      block = { id, role, text: '', ...(toolName ? { toolName, status: 'running' as const } : {}) }
      if (role === 'tool') this.tools.set(id, block)
      this.state.messages.push(block)
    }
    return block
  }

  private activity(phase: Activity['phase']) {
    this.state.activity = { phase, startedAt: this.state.activity?.startedAt ?? Date.now() }
  }

  private changed() {
    this.state.revision++
  }
}

const help =
  '**Side chat** (in-engine preview)\n\nThis side chat runs as a fork inside Claude Code. Enter sends; Shift+Enter or Alt+Enter adds a newline. Esc returns to main.\n\nWhen Claude asks to run something, the approval appears in the main chat.\n\n' +
  localCommands.map((c) => `- **/${c.name}** ${c.argumentHint} — ${c.description}`).join('\n')

/** The side chats run as forks, addressed by the endpoints SideChat holds. */
export class ForkBackend {
  private readonly chats = new Map<string, ForkChat>()
  // Every fork this session's side chats started, so a closed one's report stays out of main.
  private readonly agents = new Map<string, ForkChat>()
  private sequence = 0

  constructor(private readonly engine: ForkEngine) {}

  start(options: StartOptions, mainModel?: string): Endpoint {
    const token = `fork-${++this.sequence}`
    const adopt = (agentId: string, chat: ForkChat) => this.agents.set(agentId, chat)
    this.chats.set(token, new ForkChat(options, this.engine, adopt, mainModel))
    return { url: 'fork:', token, pid: 0 }
  }

  async request(endpoint: Endpoint, path: BridgePath, body?: unknown): Promise<ChatState> {
    const chat = this.chats.get(endpoint.token)
    if (!chat) throw new Error('This side chat has closed. Close and reopen /side.')
    const state = await chat.handle(path, body)
    if (path === '/close') this.chats.delete(endpoint.token)
    // A copy, as the helper's JSON was: SideChat must not hold the live state.
    return JSON.parse(JSON.stringify(state)) as ChatState
  }

  /** The side chat a fork belongs to; closed ones too, until the session ends. */
  chat(agentId: string | undefined) {
    return agentId === undefined ? undefined : this.agents.get(agentId)
  }
}
