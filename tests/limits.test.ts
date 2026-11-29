import { expect, test } from 'bun:test'
import { clip } from '../shared/limits.ts'

test('clipped text keeps its start and says how much was left out', () => {
  expect(clip('short', 10)).toBe('short')
  expect(clip('x'.repeat(25), 10)).toBe(`${'x'.repeat(10)}\n… 15 more characters`)
})
