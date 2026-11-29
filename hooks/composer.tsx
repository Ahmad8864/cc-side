import type { Elements, RenderElement } from 'claude-code'
import type { Activity, SideCommand, SideModel } from '../shared/protocol.ts'
import { completions, worksWhileBusy, type Completion } from '../shared/commands.ts'
import { layout } from '../shared/editor.ts'
import { messageLimit } from '../shared/limits.ts'
import { mentionAt, mentionText, rankPaths } from '../shared/mentions.ts'

// The composer is Claude Code's own multiline Input, so typing, pastes, the caret and
// newlines are the engine's. The menu and history are drawn around it: Up from the
// field's first row moves the focus ring to the history control just above it, and
// Down from its last row moves into the menu below it, so the ring is what they follow.

/** What the composer shows that the side chat decides. */
export type ComposerContext = {
  busy: boolean
  activity: Activity | null
  commands: SideCommand[]
  models: SideModel[]
  model: string
  effort: string
  canEdit: boolean
}

type ComposerHost = {
  invalidate: () => void
  after: (ms: number, fn: () => void) => void
  focus: (key: string) => Promise<void>
  // Resolves to whether the side chat took the text.
  send: (text: string) => Promise<boolean>
  error: (message: string) => void
  // The project's paths matching an `@` mention, best first.
  match: (query: string) => Promise<string[]>
}

export const historyKey = 'side-history'
const menuKey = (value: string) => `side-menu:${value}`
const menuSize = 6
const historySize = 30

export class Composer {
  text = ''
  history: string[] = []
  // The entry being shown while walking the history, and the draft it replaced.
  private historyIndex = -1
  private unsent = ''
  // A new field is drawn, under a new key, whenever the text is set from here, so the
  // caret starts at its end; typing never redraws it.
  private field = 0
  private value = ''
  // The element holding the pane's focus ring, as `ui.focus` last landed it.
  private ring: string | undefined
  private selected = -1
  private menuStart = 0
  private pending: string | undefined
  // Counts resets, so a send that closed the side chat leaves the next one alone.
  private chat = 0
  private mention: { query: string; paths: string[] } | null = null
  // Where each focusable element of the pane was in the ring when last drawn.
  private positions = new Map<string, number>()

  constructor(
    private readonly host: () => ComposerHost,
    private readonly context: () => ComposerContext,
  ) {}

  get inputKey() {
    return `side-input-${this.field}`
  }

  /** Empties the composer and its history, for a new side chat. */
  reset() {
    this.chat++
    this.history = []
    this.historyIndex = -1
    this.mention = null
    this.pending = undefined
    this.set('', false)
  }

  /** The paths matching the `@` mention at the end of the text, or the matching commands. */
  menu(): Completion[] {
    const { text } = this
    const typed = mentionAt(text, text.length)
    if (!typed) return completions(text, this.context().commands, this.context())
    // Until the paths for what is typed now arrive, narrow the last answer so the menu stays put.
    const answer = this.mention
    const paths =
      answer?.query === typed.query ? answer.paths : rankPaths(answer?.paths ?? [], typed.query)
    return paths.map((path) => ({
      value: mentionText(path),
      label: `+ ${path}`,
      description: '',
      replaces: typed,
    }))
  }

  /** The field's text changed: typed, pasted or cut. */
  input(text: string) {
    if (text === this.text) return
    this.text = text
    this.ring = this.inputKey
    this.historyIndex = -1
    this.selected = -1
    this.menuStart = 0
    const typed = mentionAt(text, text.length)
    if (typed && this.mention?.query !== typed.query) void this.lookUp(typed.query)
    this.host().invalidate()
  }

  /** Enter in the field: completes a command being typed, as Claude's prompt does, and sends. */
  async submit(text: string) {
    this.text = text
    this.ring = this.inputKey
    if (this.pending !== undefined) return
    const first = this.menu()[0]
    // An `@` mention is sent as typed; Tab or Down then Enter picks a path.
    if (first && !first.replaces) {
      this.choose(first)
      if (first.opensPicker) return
    }
    await this.send()
  }

  /** A menu item was pressed: Enter on it, or a click. */
  async pick(item: Completion) {
    this.choose(item)
    if (!item.replaces && !item.opensPicker) await this.send()
  }

  /**
   * Takes the person's move of the focus ring, when it means a history step instead.
   * Returns whether it did, so the ring stays in the field.
   */
  redirect(target: string | undefined) {
    if (this.ring !== this.inputKey) return false
    if (target === historyKey) return this.step(-1)
    // Down past the last row, while walking the history, goes toward the draft.
    if (this.historyIndex >= 0 && !this.menu().length && target !== this.inputKey)
      return this.step(1)
    return false
  }

  /** Where `ui.focus` landed the ring. */
  focused(element: string | undefined) {
    this.ring = element
    const menu = this.menu()
    this.selected = menu.findIndex((item) => menuKey(item.value) === element)
    if (this.selected < 0) return
    // Keep one item drawn past the selected one, so Up and Down reach the rest.
    const lowest = Math.max(0, Math.min(menu.length - menuSize, this.selected - menuSize + 2))
    const highest = Math.max(0, this.selected - 1)
    this.menuStart = Math.min(highest, Math.max(lowest, this.menuStart))
    this.host().invalidate()
  }

  /**
   * Keeps the focus ring on its element when a new drawing moves that element: a tool
   * row or an approval appearing above the field, or the menu scrolling. The engine's ring
   * keeps its place by position, so it would land on a neighbor, and keys typed on a
   * Button go to the main prompt.
   */
  keepRing(tree: unknown, paneFocused: boolean) {
    const positions = focusablePositions(tree)
    const key = this.ring
    const before = key === undefined ? undefined : this.positions.get(key)
    const now = key === undefined ? undefined : positions.get(key)
    this.positions = positions
    if (!paneFocused || before === undefined || now === undefined || before === now) return
    this.refocus(key!)
  }

  render(
    elements: Elements['terminal'],
    columns: number,
    maxRows: number,
    activity: RenderElement | null,
  ) {
    const { Box, Text, Input, Button } = elements
    const menu = this.menu()
    const start = Math.min(this.menuStart, Math.max(0, menu.length - menuSize))
    const visible = menu.slice(start, start + menuSize)
    // Line descriptions up in a column; a longer label only shifts its own row.
    const labelColumn = Math.min(24, Math.max(0, ...visible.map((item) => item.label.length)))
    const rows = Math.max(1, Math.min(maxRows, layout(this.text, columns - 3).length))
    const rule = (width: number) => '─'.repeat(Math.max(0, width))
    // A menu longer than it shows says where its selection is, set into the rule above it.
    const counter =
      menu.length > visible.length ? ` ${Math.max(0, this.selected) + 1}/${menu.length} ` : ''
    const recall = this.history.length ? ' ↑ history ' : ''
    return (
      <Box flexDirection="column" width={columns}>
        {activity}
        <Box>
          <Text dimColor>{rule(columns - recall.length - 1)}</Text>
          {recall ? (
            <Button
              key={historyKey}
              plain
              dimColor
              label={recall}
              onPress={() => {
                this.step(-1)
              }}
            />
          ) : null}
          <Text dimColor>─</Text>
        </Box>
        <Input
          key={this.inputKey}
          value={this.value}
          rows={rows}
          autoFocus
          placeholder="Ask anything…"
          submitLabel="send"
          onInput={(text) => this.input(text)}
          onSubmit={(text) => this.submit(text)}
        />
        <Text dimColor>{rule(columns - counter.length - 1) + counter + '─'}</Text>
        {visible.map((item) => (
          <Button key={menuKey(item.value)} plain onPress={() => this.pick(item)}>
            {item.label.padEnd(labelColumn)} <Text dimColor>{item.description}</Text>
          </Button>
        ))}
      </Box>
    )
  }

  private async send() {
    const text = this.text
    const { busy } = this.context()
    if (!text.trim() || (busy && !worksWhileBusy(text))) return
    if (text.length > messageLimit) {
      this.host().error(
        `That message is ${text.length.toLocaleString('en-US')} characters; the side chat takes ${messageLimit.toLocaleString('en-US')}.`,
      )
      return
    }
    const chat = this.chat
    this.pending = text
    let accepted = false
    try {
      accepted = await this.host().send(text)
    } finally {
      if (chat === this.chat) this.pending = undefined
    }
    if (!accepted || chat !== this.chat) return
    this.history = [...this.history.filter((entry) => entry !== text), text].slice(-historySize)
    // Keep anything typed while the message was on its way.
    if (this.text === text) this.set('')
    else this.host().invalidate()
  }

  private choose(item: Completion) {
    const { start, end } = item.replaces ?? { start: 0, end: this.text.length }
    this.set(this.text.slice(0, start) + item.value + this.text.slice(end))
  }

  // Shows the history entry `by` steps older (-1) or newer (1); past the newest, the draft.
  private step(by: -1 | 1) {
    if (!this.history.length) return false
    if (this.historyIndex < 0) {
      if (by > 0) return false
      this.unsent = this.text
      this.historyIndex = this.history.length
    }
    const index = Math.max(0, Math.min(this.history.length, this.historyIndex + by))
    const text = index === this.history.length ? this.unsent : this.history[index]!
    this.set(text)
    this.historyIndex = index === this.history.length ? -1 : index
    return true
  }

  // Draws a new field holding `text`, and gives it the ring.
  private set(text: string, focus = true) {
    this.text = text
    this.value = text
    this.field++
    this.selected = -1
    this.menuStart = 0
    const host = this.host()
    host.invalidate()
    if (!focus) return
    this.ring = this.inputKey
    this.refocus(this.inputKey)
  }

  // Lands the ring on `key` once the engine has drawn it; focusing sooner lands on the
  // drawing before.
  private refocus(key: string) {
    this.host().after(50, () => {
      if (this.ring === key)
        void this.host()
          .focus(key)
          .catch(() => {})
    })
  }

  private async lookUp(query: string) {
    const paths = await this.host()
      .match(query)
      .catch(() => [])
    if (mentionAt(this.text, this.text.length)?.query !== query) return
    this.mention = { query, paths }
    this.host().invalidate()
  }
}

const focusable = new Set(['Button', 'Input', 'Select', 'Client'])

/** Where each keyed focusable element of a drawing is in its focus ring, in drawing order. */
export function focusablePositions(tree: unknown): Map<string, number> {
  const positions = new Map<string, number>()
  let count = 0
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk)
    if (!node || typeof node !== 'object') return
    const element = node as {
      type?: string
      tag?: string
      props?: { key?: string }
      children?: unknown
    }
    const type = element.type ?? element.tag
    if (type && focusable.has(type)) {
      if (element.props?.key !== undefined) positions.set(element.props.key, count)
      count++
    }
    walk(element.children)
  }
  walk(tree)
  return positions
}
