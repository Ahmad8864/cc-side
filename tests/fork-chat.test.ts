import { expect, test } from 'bun:test'
import { ForkBackend, type ForkEngine } from '../hooks/fork-chat.ts'
import { editingOff } from '../bridge/instructions.ts'
import type { StartOptions } from '../shared/protocol.ts'

const options: StartOptions = { parentSessionId: 's', cwd: '/project', model: 'claude-haiku-5-5' }

function harness(engine: Partial<ForkEngine> = {}) {
  const spawned: string[] = []
  const sent: { agentId: string; text: string }[] = []
  const backend = new ForkBackend({
    spawn: async (prompt) => (spawned.push(prompt), { agentId: `a${spawned.length}` }),
    send: async (agentId, text) => (sent.push({ agentId, text }), { isDelivered: true }),
    ...engine,
  })
  return { backend, spawned, sent }
}

test('the first message forks main with the side brief; follow-ups go to the same fork', async () => {
  const { backend, spawned, sent } = harness()
  const endpoint = backend.start(options)
  let state = await backend.request(endpoint, '/send', { id: '1', text: 'What changed?' })
  expect(state.status).toBe('working')
  expect(spawned).toHaveLength(1)
  expect(spawned[0]).toContain('separate side chat')
  expect(spawned[0]).toContain('not a one-shot task')
  expect(spawned[0]).toEndWith('What changed?')
  const chat = backend.chat('a1')!
  chat.chunk('t1', 0, { kind: 'text', index: 0, text: 'Nothing ' })
  chat.chunk('t1', 0, { kind: 'text', index: 0, text: 'yet.' })
  chat.stepDone({
    turnId: 't1',
    index: 0,
    toolUses: [],
    usage: { input_tokens: 3, cache_read_input_tokens: 900 },
  })
  chat.turnDone({ reason: 'answer', answer: 'Nothing yet.' })
  state = await backend.request(endpoint, '/state')
  expect(state.status).toBe('ready')
  expect(state.messages.map((m) => [m.role, m.text])).toEqual([
    ['user', 'What changed?'],
    ['assistant', 'Nothing yet.'],
  ])
  expect(state.requests[0].usage.cache_read_input_tokens).toBe(900)
  await backend.request(endpoint, '/send', { id: '2', text: 'And now?' })
  expect(sent).toEqual([{ agentId: 'a1', text: 'And now?' }])
  // A repeated delivery of one send is acknowledged once.
  await backend.request(endpoint, '/send', { id: '2', text: 'And now?' })
  expect(sent).toHaveLength(1)
})

test('tool calls stream into rows and take their results from the transcript', async () => {
  const { backend } = harness()
  const endpoint = backend.start(options)
  await backend.request(endpoint, '/send', { id: '1', text: 'Read it' })
  const chat = backend.chat('a1')!
  chat.chunk('t', 0, { kind: 'tool', index: 1, id: 'tu1', name: 'Read' })
  chat.chunk('t', 0, { kind: 'input', index: 1, json: '{"file_' })
  chat.chunk('t', 0, { kind: 'input', index: 1, json: 'path":"a"}' })
  chat.stepDone({
    turnId: 't',
    index: 0,
    toolUses: [{ name: 'Read', input: { file_path: 'a' } }],
    usage: null,
  })
  chat.checked('Read', 'allow')
  chat.toolResults([{ tool_use_id: 'tu1', text: 'one\r\ntwo', isError: false }])
  const [, tool] = (await backend.request(endpoint, '/state')).messages
  expect(tool).toMatchObject({ role: 'tool', toolName: 'Read', status: 'done', text: 'one\ntwo' })
  expect(JSON.parse(tool.toolInput!)).toEqual({ file_path: 'a' })
})

test('an approval is answered in main, and a read-only refusal says so', async () => {
  const { backend } = harness()
  const endpoint = backend.start(options)
  await backend.request(endpoint, '/send', { id: '1', text: 'Edit it' })
  const chat = backend.chat('a1')!
  expect(chat.canEdit).toBe(false)
  chat.chunk('t', 0, { kind: 'tool', index: 0, id: 'b', name: 'Bash' })
  chat.checked('Bash', 'ask')
  expect((await backend.request(endpoint, '/state')).notice).toContain('Answer in the main chat')
  await expect(backend.request(endpoint, '/permission', { id: 'x', allow: true })).rejects.toThrow(
    'main chat',
  )
  chat.chunk('t', 0, { kind: 'tool', index: 1, id: 'w', name: 'Write' })
  chat.toolResults([
    { tool_use_id: 'b', text: 'ok', isError: false },
    { tool_use_id: 'w', text: `Denied: ${editingOff}`, isError: true },
  ])
  const state = await backend.request(endpoint, '/state')
  expect(state.notice).toBeUndefined()
  expect(state.messages.at(-1)).toMatchObject({
    status: 'cancelled',
    text: 'Blocked: this side chat is read-only.',
  })
})

test('/model and /effort apply to the fork’s requests; a refresh keeps them', async () => {
  const { backend } = harness()
  const endpoint = backend.start(options, options.model)
  await backend.request(endpoint, '/send', { id: '1', text: '/model sonnet' })
  await backend.request(endpoint, '/send', { id: '2', text: '/effort high' })
  let state = await backend.request(endpoint, '/state')
  expect([state.model, state.effort]).toEqual(['sonnet', 'high'])
  await backend.request(endpoint, '/send', { id: '3', text: 'Hi' })
  expect(backend.chat('a1')!.stepOptions()).toEqual({ model: 'sonnet', effort: 'high' })
  state = await backend.request(endpoint, '/state')
  // SideChat refreshes with the side's model and effort, and what it said so far.
  const refreshed = backend.start(
    { ...options, model: 'sonnet', effort: 'high', carried: state.messages },
    options.model,
  )
  await backend.request(refreshed, '/send', { id: '1', text: 'Again' })
  expect(backend.chat('a2')!.stepOptions()).toEqual({ model: 'sonnet', effort: 'high' })
  state = await backend.request(refreshed, '/state')
  expect(state.messages.some((m) => m.text.includes('Refreshed'))).toBe(true)
  // A fork left on main's model sends none of its own.
  const plain = backend.start(options, options.model)
  await backend.request(plain, '/send', { id: '1', text: 'Hi' })
  expect(backend.chat('a3')!.stepOptions()).toEqual({})
})

test('stop ends the reply at its next piece; close keeps the fork owned so its report stays out', async () => {
  const { backend } = harness()
  const endpoint = backend.start(options)
  await backend.request(endpoint, '/send', { id: '1', text: 'Long story' })
  const chat = backend.chat('a1')!
  expect(chat.chunk('t', 0, { kind: 'text', index: 0, text: 'Once' })).toBe(false)
  await backend.request(endpoint, '/send', { id: '2', text: '/stop' })
  expect(chat.chunk('t', 0, { kind: 'text', index: 0, text: ' upon' })).toBe(true)
  chat.turnDone({ reason: 'answer', answer: '' })
  let state = await backend.request(endpoint, '/state')
  expect([state.status, state.notice]).toEqual(['ready', 'Stopped'])
  expect(state.messages.at(-1)!.text).toBe('Once')
  await backend.request(endpoint, '/send', { id: '3', text: 'Again' })
  state = await backend.request(endpoint, '/close')
  expect(state.status).toBe('closed')
  expect(chat.shouldStop).toBe(true)
  expect(backend.chat('a1')).toBe(chat)
  await expect(backend.request(endpoint, '/state')).rejects.toThrow('closed')
})

test('busy sends, unknown commands and refused forks are errors the pane shows', async () => {
  const { backend } = harness({ spawn: async () => ({ deny: 'at the agent limit' }) })
  const endpoint = backend.start(options)
  await expect(backend.request(endpoint, '/send', { id: '1', text: '/compact' })).rejects.toThrow(
    'Unknown side command /compact',
  )
  await expect(backend.request(endpoint, '/send', { id: '2', text: 'Hi' })).rejects.toThrow(
    'at the agent limit',
  )
  expect((await backend.request(endpoint, '/state')).status).toBe('ready')
  const working = harness().backend
  const second = working.start(options)
  await working.request(second, '/send', { id: '1', text: 'Hi' })
  await expect(working.request(second, '/send', { id: '2', text: 'Hi again' })).rejects.toThrow(
    'Wait for the current reply',
  )
})
