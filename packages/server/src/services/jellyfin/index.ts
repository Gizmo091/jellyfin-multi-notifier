import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { config } from '../../config.js'
import { logger } from '../logger/index.js'
import type { JellyfinItem } from '../../types/index.js'
import { JellyfinClient, type JellyfinAuthStatus } from './client.js'

export { JellyfinClient } from './client.js'
export type { JellyfinAuthMethod, JellyfinAuthStatus } from './client.js'

/** Fields requested on every item lookup. */
const ITEM_FIELDS = 'DateCreated,Path,ParentId'
/** Webhook bursts (a season = dozens of ItemAdded) hit the same items several times. */
const ITEM_CACHE_TTL_MS = 60 * 1000
const LIBRARIES_CACHE_TTL_MS = 10 * 60 * 1000

export interface JellyfinItemInfo {
  id: string
  name: string
  dateCreated: Date
  premiereDate?: Date
  path?: string
}

interface LibraryInfo {
  name: string
  locations: string[]
}

function readPackageVersion(): string {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url))
    // src/services/jellyfin and dist/services/jellyfin are both 3 levels below the package root
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, '../../../package.json'), 'utf8')) as { version?: string }
    return pkg.version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/**
 * Service for interacting with the Jellyfin API.
 * Every Jellyfin call of the project goes through `client`, which picks the authentication
 * method on each call (the server may be upgraded at any time).
 */
class JellyfinService {
  readonly client = new JellyfinClient({
    baseUrl: config.jellyfinUrl,
    apiKey: config.jellyfinApiKey,
    clientVersion: readPackageVersion(),
    logger: {
      debug: (msg, meta) => logger.debug('Jellyfin', msg, meta),
      info: (msg, meta) => logger.info('Jellyfin', msg, meta),
      warn: (msg, meta) => logger.warn('Jellyfin', msg, meta),
      error: (msg, meta) => logger.error('Jellyfin', msg, meta),
    },
  })

  private itemCache = new Map<string, { expiresAt: number; item: Promise<JellyfinItem | null> }>()
  private libraries: { expiresAt: number; list: LibraryInfo[] } | null = null

  isConfigured(): boolean {
    return this.client.isConfigured()
  }

  getAuthStatus(): JellyfinAuthStatus {
    return this.client.getStatus()
  }

  /**
   * Fetches the raw item from Jellyfin. `/Items?Ids=` works without a user context;
   * `/Items/{id}` (which requires one on recent servers) is only a fallback.
   */
  getItem(itemId: string): Promise<JellyfinItem | null> {
    const now = Date.now()
    const cached = this.itemCache.get(itemId)
    if (cached && cached.expiresAt > now) return cached.item

    const item = this.fetchItem(itemId)
    this.itemCache.set(itemId, { expiresAt: now + ITEM_CACHE_TTL_MS, item })
    // Only successful lookups are worth keeping
    item.then(result => { if (!result) this.itemCache.delete(itemId) }).catch(() => this.itemCache.delete(itemId))

    if (this.itemCache.size > 500) {
      for (const [key, entry] of this.itemCache) {
        if (entry.expiresAt <= now) this.itemCache.delete(key)
      }
    }
    return item
  }

  private async fetchItem(itemId: string): Promise<JellyfinItem | null> {
    if (!this.isConfigured()) return null
    try {
      const id = encodeURIComponent(itemId)
      const response = await this.client.request(`/Items?Ids=${id}&Fields=${ITEM_FIELDS}`)
      if (!response) return null // auth / network failure, already logged by the client

      if (response.ok) {
        const data = await response.json() as { Items?: JellyfinItem[] }
        const found = data.Items?.[0]
        if (found) return found
        logger.debug('Jellyfin', 'Item not found', { itemId })
        return null
      }

      logger.debug('Jellyfin', `/Items?Ids= returned HTTP ${response.status}, trying /Items/{id}`, { itemId })
      const fallback = await this.client.request(`/Items/${id}?Fields=${ITEM_FIELDS}`)
      if (fallback?.ok) return await fallback.json() as JellyfinItem
      logger.warn('Jellyfin', `Failed to get item info: HTTP ${fallback?.status ?? response.status}`, { itemId })
      return null
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error'
      logger.warn('Jellyfin', `Failed to get item info: ${errorMessage}`, { itemId })
      return null
    }
  }

  async getItemInfo(itemId: string): Promise<JellyfinItemInfo | null> {
    const item = await this.getItem(itemId)
    if (!item?.Id) return null
    const dateCreated = typeof item.DateCreated === 'string' ? item.DateCreated : undefined
    const premiereDate = typeof item.PremiereDate === 'string' ? item.PremiereDate : undefined
    if (!dateCreated) {
      logger.warn('Jellyfin', `DateCreated not returned by API for "${item.Name}", using current time`, { itemId })
    }
    return {
      id: item.Id,
      name: item.Name ?? 'Unknown',
      dateCreated: dateCreated ? new Date(dateCreated) : new Date(),
      premiereDate: premiereDate ? new Date(premiereDate) : undefined,
      path: typeof item.Path === 'string' ? item.Path : undefined,
    }
  }

  /**
   * Returns the paths of an item's ancestors (season, series, library folder...).
   * Used when an episode has no path of its own.
   */
  async getAncestorPaths(itemId: string): Promise<{ paths: string[]; names: string[] }> {
    try {
      const response = await this.client.request(`/Items/${encodeURIComponent(itemId)}/Ancestors`)
      if (!response?.ok) return { paths: [], names: [] }
      const ancestors = await response.json() as Array<{ Name?: string; Path?: string; Type?: string }>
      const relevant = ancestors.filter(a => a.Type !== 'AggregateFolder')
      return {
        paths: relevant.map(a => a.Path).filter((p): p is string => !!p),
        names: relevant.map(a => a.Name).filter((n): n is string => !!n),
      }
    } catch {
      return { paths: [], names: [] }
    }
  }

  /**
   * Resolves the library a path belongs to, using the library locations (cached).
   */
  async getLibraryNameForPath(itemPath: string): Promise<string | undefined> {
    const libraries = await this.getLibraries()
    let best: { name: string; length: number } | undefined
    for (const library of libraries) {
      for (const location of library.locations) {
        const prefix = location.replace(/\/+$/, '')
        if ((itemPath === prefix || itemPath.startsWith(`${prefix}/`)) && (!best || prefix.length > best.length)) {
          best = { name: library.name, length: prefix.length }
        }
      }
    }
    return best?.name
  }

  private async getLibraries(): Promise<LibraryInfo[]> {
    if (this.libraries && this.libraries.expiresAt > Date.now()) return this.libraries.list
    try {
      const response = await this.client.request('/Library/VirtualFolders')
      if (!response?.ok) return this.libraries?.list ?? []
      const data = await response.json() as Array<{ Name?: string; Locations?: string[] }>
      const list = data
        .filter(f => f.Name)
        .map(f => ({ name: f.Name as string, locations: f.Locations ?? [] }))
      this.libraries = { expiresAt: Date.now() + LIBRARIES_CACHE_TTL_MS, list }
      return list
    } catch {
      return this.libraries?.list ?? []
    }
  }

  /**
   * Check if an item is likely an upgrade (re-import of existing media).
   * An item is considered an upgrade if it was created `thresholdMinutes` ago or more.
   *
   * @returns true if upgrade, false if new, null if unable to determine
   */
  async isUpgrade(itemId: string, thresholdMinutes = 5): Promise<boolean | null> {
    const itemInfo = await this.getItemInfo(itemId)
    if (!itemInfo) return null

    const ageMinutes = (Date.now() - itemInfo.dateCreated.getTime()) / (1000 * 60)
    const isUpgrade = ageMinutes >= thresholdMinutes
    const meta = {
      itemId,
      name: itemInfo.name,
      dateCreated: itemInfo.dateCreated.toISOString(),
      ageMinutes: Math.round(ageMinutes),
    }

    if (isUpgrade) {
      logger.info('Jellyfin', `Item "${itemInfo.name}" detected as upgrade (created ${Math.round(ageMinutes)} min ago)`, meta)
    } else {
      logger.debug('Jellyfin', `Item "${itemInfo.name}" is new (created ${Math.round(ageMinutes)} min ago)`, meta)
    }
    return isUpgrade
  }
}

// Singleton instance
export const jellyfinService = new JellyfinService()
