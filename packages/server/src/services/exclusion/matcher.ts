/**
 * Pure helpers for path-based exclusion (no I/O, unit-testable).
 */

export const DEFAULT_EXCLUDED_PATH_PATTERNS = 'Daily Picks'

/**
 * Parses a comma-separated pattern list ("Daily Picks, /tmp/") into trimmed, non-empty patterns.
 */
export function parsePatterns(raw: string | null | undefined): string[] {
  if (!raw) return []
  return raw
    .split(',')
    .map(p => p.trim())
    .filter(p => p.length > 0)
}

export interface ExclusionMatch {
  pattern: string
  value: string
}

/**
 * Returns the first pattern contained (case-insensitively) in one of the candidate values
 * (item path, parent paths, library name...), or null when nothing matches.
 */
export function findExclusionMatch(
  candidates: ReadonlyArray<string | null | undefined>,
  patterns: readonly string[],
): ExclusionMatch | null {
  const normalizedPatterns = patterns
    .map(p => ({ pattern: p, needle: p.trim().toLowerCase() }))
    .filter(p => p.needle.length > 0)
  if (normalizedPatterns.length === 0) return null

  for (const value of candidates) {
    if (!value) continue
    const haystack = value.toLowerCase()
    for (const { pattern, needle } of normalizedPatterns) {
      if (haystack.includes(needle)) return { pattern, value }
    }
  }
  return null
}
