import Database from 'better-sqlite3'
import { config, DB_PATH, ensureDataDirectory } from '../../config.js'
import { logger } from '../logger/index.js'
import { settingsService } from '../settings/index.js'
import { findExclusionMatch, parsePatterns, type ExclusionMatch } from './matcher.js'

export { parsePatterns, findExclusionMatch, DEFAULT_EXCLUDED_PATH_PATTERNS } from './matcher.js'
export type { ExclusionMatch } from './matcher.js'

const SETTING_PATTERNS = 'excluded_path_patterns'
const SETTING_EXCLUDE_ON_UNKNOWN = 'exclude_on_unknown_path'
/** Excluded items are remembered so that their later ItemRemoved is skipped too. */
const RETENTION_DAYS = 30
/** A burst is considered over after this much silence; a summary line is then logged. */
const BURST_SUMMARY_DELAY_MS = 60 * 1000

export interface ExclusionSettings {
  patterns: string[]
  excludeOnUnknownPath: boolean
  /** Where the values come from: admin UI override or environment variables. */
  source: { patterns: 'settings' | 'env'; excludeOnUnknownPath: 'settings' | 'env' }
}

/**
 * Path-based exclusion of Jellyfin items (e.g. the virtual "Daily Picks" library,
 * which recreates ~10 items with new IDs every night).
 */
class ExclusionService {
  private db: Database.Database
  private burst: { count: number; patterns: Set<string>; timer: NodeJS.Timeout | null } = {
    count: 0,
    patterns: new Set(),
    timer: null,
  }

  constructor() {
    ensureDataDirectory()
    this.db = new Database(DB_PATH)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS excluded_media (
        jellyfin_id TEXT PRIMARY KEY,
        title TEXT,
        pattern TEXT,
        excluded_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `)
    const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000)
    this.db.prepare('DELETE FROM excluded_media WHERE excluded_at < ?').run(cutoff.toISOString())
  }

  getSettings(): ExclusionSettings {
    const storedPatterns = settingsService.get(SETTING_PATTERNS)
    const storedUnknown = settingsService.get(SETTING_EXCLUDE_ON_UNKNOWN)
    return {
      patterns: parsePatterns(storedPatterns ?? config.excludedPathPatterns),
      excludeOnUnknownPath: storedUnknown !== null ? storedUnknown === 'true' : config.excludeOnUnknownPath,
      source: {
        patterns: storedPatterns !== null ? 'settings' : 'env',
        excludeOnUnknownPath: storedUnknown !== null ? 'settings' : 'env',
      },
    }
  }

  /**
   * Overrides the environment values. `null` removes the override (back to env value).
   */
  updateSettings(update: { patterns?: string[] | null; excludeOnUnknownPath?: boolean | null }): ExclusionSettings {
    if (update.patterns === null) settingsService.delete(SETTING_PATTERNS)
    else if (update.patterns !== undefined) settingsService.set(SETTING_PATTERNS, update.patterns.map(p => p.trim()).filter(Boolean).join(','))

    if (update.excludeOnUnknownPath === null) settingsService.delete(SETTING_EXCLUDE_ON_UNKNOWN)
    else if (update.excludeOnUnknownPath !== undefined) settingsService.set(SETTING_EXCLUDE_ON_UNKNOWN, String(update.excludeOnUnknownPath))

    const settings = this.getSettings()
    logger.info('Exclusion', `Exclusion settings updated: [${settings.patterns.join(', ')}], excludeOnUnknownPath=${settings.excludeOnUnknownPath}`)
    return settings
  }

  match(candidates: ReadonlyArray<string | null | undefined>): ExclusionMatch | null {
    return findExclusionMatch(candidates, this.getSettings().patterns)
  }

  /** Remembers an excluded item so its future removal is excluded as well. */
  remember(jellyfinId: string, title: string, pattern: string): void {
    if (!jellyfinId || jellyfinId === 'unknown') return
    this.db.prepare(`
      INSERT OR REPLACE INTO excluded_media (jellyfin_id, title, pattern, excluded_at)
      VALUES (?, ?, ?, ?)
    `).run(jellyfinId, title, pattern, new Date().toISOString())
  }

  /** Returns the pattern an item was previously excluded with, if any. */
  getRememberedPattern(jellyfinId: string): string | null {
    const row = this.db.prepare('SELECT pattern FROM excluded_media WHERE jellyfin_id = ?').get(jellyfinId) as { pattern: string } | undefined
    return row?.pattern ?? null
  }

  /**
   * Logs a skipped item at debug level and aggregates bursts into a single info line,
   * so the nightly Daily Picks refresh (~80 webhooks) doesn't flood the logs.
   */
  recordSkip(title: string, pattern: string, eventType: 'added' | 'removed'): void {
    logger.debug('Webhook', `Skipping excluded item "${title}" (matched "${pattern}")`, { eventType })

    this.burst.count++
    this.burst.patterns.add(pattern)
    if (this.burst.timer) clearTimeout(this.burst.timer)
    this.burst.timer = setTimeout(() => {
      const patterns = [...this.burst.patterns].map(p => `"${p}"`).join(', ')
      logger.info('Webhook', `Skipped ${this.burst.count} excluded item(s) (matched ${patterns})`)
      this.burst = { count: 0, patterns: new Set(), timer: null }
    }, BURST_SUMMARY_DELAY_MS)
    this.burst.timer.unref()
  }
}

export const exclusionService = new ExclusionService()
