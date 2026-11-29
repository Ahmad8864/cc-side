import type { EffortLevel, Settings } from '@anthropic-ai/claude-agent-sdk'

export type { EffortLevel }

export type SecuritySettings = Pick<Settings, 'permissions' | 'sandbox'>

export type ChatMessage = {
  id: string
  role: 'user' | 'assistant' | 'tool' | 'notice'
  text: string
  // Output of a side command such as /help, which Claude did not write.
  local?: boolean
  toolName?: string
  toolInput?: string
  outputTruncated?: boolean
  elapsedSeconds?: number
  status?: 'running' | 'done' | 'error' | 'cancelled'
}
export type Usage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}
export type Permission = {
  id: string
  tool: string
  input: Record<string, unknown>
  title?: string
  description?: string
  decisionReason?: string
  blockedPath?: string
  mcpServer?: { name: string; source: string }
  defaultToNo?: boolean
  editStarts?: number[]
}
export type SideCommand = {
  name: string
  description: string
  argumentHint: string
  aliases?: string[]
}
export type SideModel = {
  value: string
  resolvedModel?: string
  displayName: string
  description: string
  supportedEffortLevels?: string[]
}
export type Activity = {
  phase: 'requesting' | 'thinking' | 'responding' | 'tool' | 'compacting' | 'stopping'
  startedAt: number
}
export type Submission = { id: string; text: string }
export type Receipt = { id: string; accepted: boolean }
export type ChatState = {
  revision: number
  status: 'starting' | 'ready' | 'working' | 'permission' | 'error' | 'closed'
  messages: ChatMessage[]
  permissions: Permission[]
  sessionId?: string
  error?: string
  notice?: string
  requests: { id: string; usage: Usage }[]
  textDeltas: number
  model?: string
  effort?: string
  canEdit?: boolean
  cwd?: string
  commands?: SideCommand[]
  models?: SideModel[]
  activity?: Activity | null
}
export type StartOptions = {
  parentSessionId: string
  allowEmptyParent?: boolean
  resumeSessionAt?: string
  cwd: string
  model: string
  effort?: EffortLevel
  canEdit?: boolean
  // The side's messages before a refresh, shown again and summarized for Claude.
  carried?: ChatMessage[]
  // Whether the carried messages are a closed side chat's, opened again with /side reopen.
  reopened?: boolean
  // Set by the helper as it starts: the Claude that started it, and its executable.
  ownerPid?: number
  claudePath?: string
  settingSources?: ('user' | 'project' | 'local')[]
  securitySettings?: SecuritySettings
  isolatedTest?: boolean
}
export type Endpoint = { url: string; token: string; pid: number }
export type StartupResult = Endpoint | { error: string }
