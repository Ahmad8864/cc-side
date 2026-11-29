import { expect, test } from 'bun:test'
import { isSupportedClaude } from '../shared/claude-version.ts'

test('releases and development builds from 2.1.301 on are supported', () => {
  for (const version of ['2.1.301', '2.1.332', '2.2.0', '3.0.0', '2.1.301-dev.20261001.t1.sha1'])
    expect(isSupportedClaude(version)).toBe(true)
  for (const version of ['2.1.300', '2.1.287', '2.0.999', '1.9.400', 'unknown', ''])
    expect(isSupportedClaude(version)).toBe(false)
})
