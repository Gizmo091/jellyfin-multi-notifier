import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { findExclusionMatch, parsePatterns } from './matcher.js'

describe('path exclusion', () => {
  const defaults = parsePatterns('Daily Picks')

  it('excludes Daily Picks items', () => {
    const match = findExclusionMatch(['/Jellyfin Daily Picks/Luca (2021) [x]/Luca.mkv'], defaults)
    assert.deepEqual(match, { pattern: 'Daily Picks', value: '/Jellyfin Daily Picks/Luca (2021) [x]/Luca.mkv' })
  })

  it('keeps regular library items', () => {
    assert.equal(findExclusionMatch(['/volume1/Videos/Films/Luca (2021)/Luca.mkv'], defaults), null)
  })

  it('is case-insensitive', () => {
    assert.ok(findExclusionMatch(['/jellyfin DAILY PICKS/Luca.mkv'], defaults))
    assert.ok(findExclusionMatch(['/Jellyfin Daily Picks/Luca.mkv'], parsePatterns('daily picks')))
  })

  it('supports several patterns', () => {
    const patterns = parsePatterns(' Daily Picks , /Videos/Trailers/,,')
    assert.deepEqual(patterns, ['Daily Picks', '/Videos/Trailers/'])
    assert.equal(findExclusionMatch(['/volume1/Videos/Trailers/Luca.mkv'], patterns)?.pattern, '/Videos/Trailers/')
    assert.equal(findExclusionMatch(['/Jellyfin Daily Picks/Luca.mkv'], patterns)?.pattern, 'Daily Picks')
    assert.equal(findExclusionMatch(['/volume1/Videos/Films/Luca.mkv'], patterns), null)
  })

  it('checks every candidate (episode path missing, series path / library name present)', () => {
    assert.ok(findExclusionMatch([undefined, '/Jellyfin Daily Picks/The Great (2020) [9b8d4939]'], defaults))
    assert.ok(findExclusionMatch([undefined, 'Daily Picks'], defaults))
  })

  it('excludes nothing without patterns', () => {
    assert.equal(findExclusionMatch(['/Jellyfin Daily Picks/Luca.mkv'], parsePatterns('')), null)
    assert.equal(findExclusionMatch(['/Jellyfin Daily Picks/Luca.mkv'], parsePatterns(' , ')), null)
  })
})
