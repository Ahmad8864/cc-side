// Pure text operations for drawn text: graphemes, their cells, and wrapping.
// UTF-16 offsets match strings; wrapping uses grapheme/cell bounds.
type Glyph = { text: string; start: number; end: number; width: number }
type Line = { start: number; end: number; glyphs: Glyph[]; width: number }

function cellWidth(value: string): number {
  if (value === '\n') return 0
  const point = value.codePointAt(0)!
  return /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(value) ||
    (point >= 0x1100 &&
      (point <= 0x115f ||
        (point >= 0x2e80 && point <= 0xa4cf) ||
        (point >= 0xac00 && point <= 0xd7a3) ||
        (point >= 0xf900 && point <= 0xfaff) ||
        (point >= 0xfe10 && point <= 0xfe6f) ||
        (point >= 0xff01 && point <= 0xff60) ||
        (point >= 0xffe0 && point <= 0xffe6) ||
        point >= 0x20000))
    ? 2
    : 1
}

export function glyphs(text: string): Glyph[] {
  const segments =
    typeof Intl !== 'undefined' && 'Segmenter' in Intl
      ? Array.from(
          new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text),
          (s) => s.segment,
        )
      : Array.from(text).reduce<string[]>((out, ch) => {
          if (out.length && (/\p{Mark}|\uFE0F|\u200D/u.test(ch) || out.at(-1)!.endsWith('\u200D')))
            out[out.length - 1] += ch
          else out.push(ch)
          return out
        }, [])
  let start = 0
  return segments.map((value) => {
    const width = cellWidth(value)
    const result = { text: value, start, end: start + value.length, width }
    start = result.end
    return result
  })
}

export function layout(text: string, columns: number): Line[] {
  const limit = Math.max(2, columns)
  const result: Line[] = []
  let row: Glyph[] = [],
    width = 0,
    start = 0
  const push = (end: number) => {
    result.push({ start, end, glyphs: row, width })
    row = []
    width = 0
    start = end
  }
  for (const glyph of glyphs(text)) {
    if (glyph.text === '\n') {
      push(glyph.start)
      start = glyph.end
      continue
    }
    if (width + glyph.width > limit) {
      const space = row.findLastIndex((g) => /\s/.test(g.text))
      const rest = row.slice(space + 1)
      if (
        space >= 0 &&
        space < row.length - 1 &&
        rest.reduce((n, g) => n + g.width, 0) + glyph.width <= limit
      ) {
        row = row.slice(0, space + 1)
        width = row.reduce((n, g) => n + g.width, 0)
        push(rest[0].start)
        row = rest
        width = rest.reduce((n, g) => n + g.width, 0)
      } else push(glyph.start)
    }
    row.push(glyph)
    width += glyph.width
  }
  push(text.length)
  // An exactly full line ends in a line of its own, as an editor's caret needs.
  if (result.at(-1)!.width === limit)
    result.push({ start: text.length, end: text.length, glyphs: [], width: 0 })
  return result
}

/** Text safe to draw: newlines normalized, tabs as spaces, other control characters removed. */
export function cleanText(text: string) {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
}
