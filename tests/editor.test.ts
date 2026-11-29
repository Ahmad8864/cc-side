import { expect, test } from 'bun:test'
import { cleanText, layout } from '../shared/editor.ts'

test('long lines wrap without losing characters; hard newlines and an empty last line remain', () => {
  const text = 'a'.repeat(160) + '\nline two\n'
  const lines = layout(text, 40)
  expect(lines.every((l) => l.width <= 40)).toBe(true)
  expect(
    lines
      .flatMap((l) => l.glyphs)
      .map((g) => g.text)
      .join(''),
  ).toBe(text.replaceAll('\n', ''))
  expect(lines.at(-1)?.start).toBe(text.length)
  expect(lines).toHaveLength(6)
})

test('emoji, combining marks, and wide characters wrap whole', () => {
  const text = 'a👩‍💻é界'
  expect(layout(text, 4).every((line) => line.width <= 4)).toBe(true)
  expect(layout(' aaaaaaaaa界', 10).every((line) => line.width <= 10)).toBe(true)
})

test('pasted CRLF and tabs are normalized, and other control characters removed', () => {
  expect(cleanText('alpha\r\nbeta\tend\x07')).toBe('alpha\nbeta  end')
})
