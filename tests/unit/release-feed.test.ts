import { expect, it } from 'vitest'
import { latestVersion } from '../../src/renderer/release-feed'
import { RELEASES_URL } from '../../src/shared/updates'

const tag = (version: string) => `${RELEASES_URL}/tag/${version}`

it('distinguishes an empty release feed from unrecognizable release tags', () => {
  expect(latestVersion([])).toBeNull()
  expect(() => latestVersion([tag('nightly'), tag('%xx'), tag('v1.0.x')])).toThrow()
})

it('compares numeric versions regardless of the order of releases and v prefix', () => {
  expect(latestVersion([tag('v0.9.9'), tag('0.10.0'), tag('v0.1.0')])).toBe('0.10.0')
})

it('handles prerelease ordering and encoded build metadata', () => {
  expect(latestVersion([tag('v1.0.0-rc.2'), tag('v1.0.0-rc.10')])).toBe('1.0.0-rc.10')
  expect(latestVersion([tag('1.0.0%2Bwin'), tag('1.0.0-beta')])).toBe('1.0.0+win')
})

it('ignores foreign repositories and unrelated links', () => {
  expect(latestVersion([tag('v1.0.0'), 'https://example.org/releases/tag/v9.0.0', `${RELEASES_URL}/download/9.0.0`])).toBe('1.0.0')
})
