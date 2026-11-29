import { expect, test } from 'bun:test'
import {
  Composer,
  focusablePositions,
  historyKey,
  type ComposerContext,
} from '../hooks/composer.tsx'
import { localCommands } from '../shared/commands.ts'
import { messageLimit } from '../shared/limits.ts'
import { nodes, type Tree } from './tree.ts'

// Exercise the composer's own logic and drawing: the field is the engine's Input, so
// typing and pastes arrive whole through onInput. Focus and paint are checked in the PTY.
function harness(text = '', paths: Record<string, string[]> = {}) {
  const context: ComposerContext = {
    busy: false,
    activity: null,
    commands: [
      ...localCommands,
      { name: 'clear', description: 'Clear context', argumentHint: '[name]' },
      { name: 'compact', description: 'Summarize', argumentHint: '<optional instructions>' },
    ],
    models: [],
    model: 'sonnet',
    effort: 'high',
    canEdit: false,
  }
  const sent: string[] = []
  const focuses: string[] = []
  const errors: string[] = []
  const lookups: string[] = []
  const timers: (() => void)[] = []
  let accept = true
  let release: (() => void) | undefined
  let hold = false
  const composer = new Composer(
    () => ({
      invalidate: () => {},
      after: (_ms, fn) => timers.push(fn),
      focus: async (key) => {
        focuses.push(key)
      },
      send: async (value) => {
        sent.push(value)
        if (hold) await new Promise<void>((resolve) => (release = resolve))
        return accept
      },
      error: (message) => errors.push(message),
      match: async (query) => {
        lookups.push(query)
        return paths[query] ?? []
      },
    }),
    () => context,
  )
  if (text) composer.input(text)
  const render = () =>
    composer.render(
      Object.fromEntries(['Box', 'Text', 'Input', 'Button'].map((name) => [name, name])) as never,
      50,
      5,
      null,
    ) as unknown as Tree
  const input = () => nodes(render()).find((n) => n.tag === 'Input')!
  const buttons = () => nodes(render()).filter((n) => n.tag === 'Button')
  return {
    composer,
    context,
    sent,
    focuses,
    errors,
    lookups,
    timers,
    flush: () => timers.splice(0).forEach((fn) => fn()),
    render,
    input,
    buttons,
    menuRows: () =>
      buttons()
        .filter((n) => n.props.key.startsWith('side-menu:'))
        .map((n) => n.children.filter((c) => typeof c === 'string').join('')),
    type: (value: string) => input().props.onInput(value),
    enter: async () => input().props.onSubmit(composer.text),
    refuse: () => {
      accept = false
    },
    hold: () => {
      hold = true
      return () => release?.()
    },
  }
}

test('a paste arrives whole, newlines kept, and the field grows to its rows', async () => {
  const h = harness()
  h.type('first line\nsecond line\nthird line')
  expect(h.composer.text).toBe('first line\nsecond line\nthird line')
  expect(h.input().props.rows).toBe(3)
  h.type(Array.from({ length: 20 }, (_, i) => `row ${i}`).join('\n'))
  expect(h.input().props.rows).toBe(5)
  await h.enter()
  expect(h.sent.at(-1)).toContain('row 19')
})

test('typing never redraws the field; a send clears it under a new key, focused', async () => {
  const h = harness()
  const before = h.input().props.key
  h.type('question')
  expect(h.input().props.key).toBe(before)
  expect(h.input().props.value).toBe('')
  await h.enter()
  expect(h.sent).toEqual(['question'])
  expect(h.input().props.key).not.toBe(before)
  expect(h.input().props.value).toBe('')
  h.flush()
  expect(h.focuses.at(-1)).toBe(h.input().props.key)
  expect(h.composer.history).toEqual(['question'])
})

test('a refused send keeps the draft, and Enter again while one is on its way sends once', async () => {
  const h = harness('question')
  h.refuse()
  await h.enter()
  expect(h.composer.text).toBe('question')
  expect(h.composer.history).toEqual([])
  const other = harness('once')
  const release = other.hold()
  const first = other.enter()
  await other.enter()
  release()
  await first
  expect(other.sent).toEqual(['once'])
})

test('text typed while a message is on its way stays in the field', async () => {
  const h = harness('first')
  const release = h.hold()
  const sending = h.enter()
  h.type('next thought')
  release()
  await sending
  expect(h.composer.text).toBe('next thought')
})

test('a message over the limit is not sent, and says why', async () => {
  const h = harness('x'.repeat(messageLimit + 1))
  await h.enter()
  expect(h.sent).toEqual([])
  expect(h.errors.at(-1)).toContain('50,000')
})

test('Enter runs an exact slash command with optional arguments, while /model opens its picker', async () => {
  const h = harness('/clear')
  await h.enter()
  expect(h.sent.at(-1)!.trim()).toBe('/clear')
  const compact = harness('/compact')
  await compact.enter()
  expect(compact.sent.at(-1)!.trim()).toBe('/compact')
  const models = harness('/model')
  await models.enter()
  expect(models.sent).toEqual([])
  expect(models.composer.text).toBe('/model ')
  expect(models.input().props.value).toBe('/model ')
})

test('a menu item pressed completes the command, and runs one with nothing to pick', async () => {
  const h = harness('/cle')
  const clear = h.buttons().find((n) => n.props.key === 'side-menu:/clear ')!
  await clear.props.onPress()
  expect(h.sent.at(-1)!.trim()).toBe('/clear')
  const picker = harness('/mo')
  await picker
    .buttons()
    .find((n) => n.props.key === 'side-menu:/model ')!
    .props.onPress()
  expect(picker.sent).toEqual([])
  expect(picker.composer.text).toBe('/model ')
  picker.flush()
  expect(picker.focuses.at(-1)).toBe(picker.input().props.key)
})

test('while Claude works, only /stop and /close go, in any case', async () => {
  for (const [text, goes] of [
    ['/Stop', true],
    ['/close now', true],
    ['/refresh', false],
    ['and also this', false],
  ] as const) {
    const h = harness(text)
    h.context.busy = true
    await h.enter()
    expect(h.sent.length > 0).toBe(goes)
  }
})

test('an @ mention offers the matching paths, narrowing the last answer until the next; a press inserts one', async () => {
  const h = harness('', {
    gu: ['docs/guide.md', 'src/gum.ts'],
    gui: ['docs/guide.md', 'my notes/'],
  })
  h.type('see @gu')
  await Bun.sleep(0)
  expect(h.menuRows().join()).toContain('+ src/gum.ts')
  h.type('see @gui')
  // The answer for "gu" narrowed until the one for "gui" arrives.
  expect(h.menuRows().join()).not.toContain('+ src/gum.ts')
  await Bun.sleep(0)
  expect(h.menuRows().join()).toContain('+ my notes/')
  expect(h.lookups).toEqual(['gu', 'gui'])
  await h
    .buttons()
    .find((n) => n.props.key === 'side-menu:@docs/guide.md ')!
    .props.onPress()
  expect(h.composer.text).toBe('see @docs/guide.md ')
  expect(h.sent).toEqual([])
  expect(h.menuRows()).toEqual([])
})

test('a folder completes open, quoted when it has a space, and Enter sends a mention as typed', async () => {
  const h = harness('', { my: ['my notes/'] })
  h.type('@my')
  await Bun.sleep(0)
  await h
    .buttons()
    .find((n) => n.props.key === 'side-menu:@"my notes/')!
    .props.onPress()
  expect(h.composer.text).toBe('@"my notes/')
  await h.enter()
  expect(h.sent).toEqual(['@"my notes/'])
})

test('Up from the field steps back through history, Down returns to the draft', async () => {
  const h = harness()
  for (const text of ['one', 'two']) {
    h.type(text)
    await h.enter()
  }
  h.type('draft')
  const field = h.input().props.key
  h.composer.focused(field)
  // Up from the first row moves the ring to the history control above the field.
  expect(h.buttons().some((n) => n.props.key === historyKey)).toBe(true)
  expect(h.composer.redirect(historyKey)).toBe(true)
  expect(h.input().props.value).toBe('two')
  expect(h.composer.redirect(historyKey)).toBe(true)
  expect(h.input().props.value).toBe('one')
  expect(h.composer.redirect(historyKey)).toBe(true)
  expect(h.input().props.value).toBe('one')
  // Down past the last row moves it to whatever is below.
  expect(h.composer.redirect('stop-side')).toBe(true)
  expect(h.input().props.value).toBe('two')
  expect(h.composer.redirect('stop-side')).toBe(true)
  expect(h.input().props.value).toBe('draft')
  expect(h.composer.redirect('stop-side')).toBe(false)
})

test('the ring leaving the field otherwise is not a history step', async () => {
  const h = harness()
  h.type('sent')
  await h.enter()
  h.composer.focused('allow-1')
  expect(h.composer.redirect(historyKey)).toBe(false)
  h.composer.focused(h.input().props.key)
  expect(h.composer.redirect('allow-1')).toBe(false)
  h.type('edited')
  expect(h.composer.redirect('stop-side')).toBe(false)
})

test('a long menu follows the ring, keeping one item past it, and says where it is', () => {
  const h = harness('', { '': ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] })
  h.type('@')
  return Bun.sleep(0).then(() => {
    expect(h.menuRows()).toHaveLength(6)
    h.composer.focused('side-menu:@b ')
    const texts = nodes(h.render())
      .filter((n) => n.tag === 'Text')
      .map((n) => n.children.join(''))
    const rule = texts.find((text) => /\d\/\d/.test(text))!
    expect(rule).toEndWith('─ 2/8 ─')
    expect(rule).toHaveLength(50)
    h.composer.focused('side-menu:@f ')
    expect(h.menuRows().at(-1)).toContain('+ g')
    h.composer.focused('side-menu:@g ')
    expect(h.menuRows().at(-1)).toContain('+ h')
    h.composer.focused('side-menu:@c ')
    expect(h.menuRows()[0]).toContain('+ b')
  })
})

test('the /effort menu marks the current level and lines up its descriptions', () => {
  expect(harness('/effort ').menuRows()).toEqual([
    'low    ',
    'medium ',
    'high ✓ ',
    'xhigh  ',
    'max    ',
    'auto   ',
  ])
})

test('a label too long for the description column shifts only its own row', () => {
  const h = harness()
  const long = 'a-very-long-project-skill-name'
  h.context.commands = [
    { name: 'help', description: 'Help', argumentHint: '' },
    { name: long, description: 'Skill', argumentHint: '' },
  ]
  h.type('/')
  expect(h.menuRows()).toEqual([`${'/help'.padEnd(24)} `, `/${long} `])
})

test('reset empties the field, its history and its menu', async () => {
  const h = harness('kept')
  await h.enter()
  h.type('/he')
  h.composer.reset()
  expect(h.composer.text).toBe('')
  expect(h.composer.history).toEqual([])
  expect(h.menuRows()).toEqual([])
  expect(h.buttons()).toEqual([])
})

test('a drawing lists its focusable elements in ring order, in any element shape', () => {
  const tree = {
    tag: 'Box',
    props: {},
    children: [
      { type: 'Button', props: { key: 'tool-1' } },
      [
        { tag: 'Text', props: {}, children: ['x'] },
        { tag: 'Button', props: { key: 'allow' } },
      ],
      { tag: 'Box', props: {}, children: [{ tag: 'Input', props: { key: 'field' } }] },
      { tag: 'Button', props: { key: 'stop' } },
    ],
  }
  expect([...focusablePositions(tree)]).toEqual([
    ['tool-1', 0],
    ['allow', 1],
    ['field', 2],
    ['stop', 3],
  ])
})

test('an element appearing above the ring puts the ring back on its element', () => {
  const h = harness()
  const draw = (above: number) => ({
    tag: 'Box',
    props: {},
    children: [
      ...Array.from({ length: above }, (_, i) => ({ tag: 'Button', props: { key: `b${i}` } })),
      h.input(),
    ],
  })
  h.composer.keepRing(draw(1), true)
  h.composer.focused(h.input().props.key)
  h.composer.keepRing(draw(1), true)
  expect(h.timers).toHaveLength(0)
  h.composer.keepRing(draw(2), true)
  h.flush()
  expect(h.focuses).toEqual([h.input().props.key])
  // Not while the pane does not have the keyboard.
  h.composer.keepRing(draw(3), false)
  expect(h.timers).toHaveLength(0)
  // A button holding the ring is kept too.
  h.composer.focused('b1')
  h.composer.keepRing(draw(4), true)
  expect(h.timers).toHaveLength(0)
  h.composer.keepRing(
    { tag: 'Box', props: {}, children: [{ tag: 'Button', props: { key: 'new' } }, draw(4)] },
    true,
  )
  h.flush()
  expect(h.focuses.at(-1)).toBe('b1')
})
