/**
 * Low-level Jellyfin HTTP client with authentication auto-detection.
 *
 * Jellyfin 10.11+ can be configured with `EnableLegacyAuthorization=false`, which rejects
 * the historical `X-Emby-Token` / `X-MediaBrowser-Token` headers and the `api_key` query
 * parameter, while older servers (10.8 / 10.9 / 10.10) rely on them. The server can be
 * upgraded (or downgraded) at any time, so nothing is cached: every call tries the methods
 * in order of preference and stops at the first response that is not a 401/403. On a
 * modern server this costs a single request.
 *
 * This module is intentionally free of side effects (no config, no logger singleton) so it
 * can be unit-tested with a mocked `fetch`.
 */

export type JellyfinAuthMethod = 'authorization-header' | 'x-emby-token' | 'api-key-query'

/** Methods tried during detection, in order of preference. */
export const AUTH_METHODS: readonly JellyfinAuthMethod[] = [
  'authorization-header',
  'x-emby-token',
  'api-key-query',
]

export type JellyfinFailureReason = 'invalid_key' | 'dns' | 'network' | 'http_error'

export interface JellyfinAuthStatus {
  state: 'unconfigured' | 'pending' | 'ok' | 'failed'
  method: JellyfinAuthMethod | null
  reason?: JellyfinFailureReason
  message?: string
  checkedAt?: string
}

export interface JellyfinClientLogger {
  debug(message: string, meta?: Record<string, unknown>): void
  info(message: string, meta?: Record<string, unknown>): void
  warn(message: string, meta?: Record<string, unknown>): void
  error(message: string, meta?: Record<string, unknown>): void
}

export interface JellyfinClientOptions {
  baseUrl: string
  apiKey: string
  /** Reported in the `Authorization` header (`Version="..."`). */
  clientVersion: string
  fetchImpl?: typeof fetch
  logger?: JellyfinClientLogger
  now?: () => number
}

const CLIENT_NAME = 'jellyfin-notifier'
const DEVICE_NAME = 'notifier'
const DEVICE_ID = 'jellyfin-notifier'

const DNS_ERROR_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME', 'EAI_FAIL'])

const METHOD_LABELS: Record<JellyfinAuthMethod, string> = {
  'authorization-header': 'Authorization: MediaBrowser header',
  'x-emby-token': 'X-Emby-Token header (legacy)',
  'api-key-query': 'api_key query parameter (legacy)',
}

const noopLogger: JellyfinClientLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

interface Attempt {
  method: JellyfinAuthMethod
  status?: number
  reason: JellyfinFailureReason
  detail?: string
}

/**
 * Extracts a network error code (ENOTFOUND, ECONNREFUSED...) from a fetch failure.
 * undici wraps the system error in `error.cause`.
 */
function getErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const direct = (error as { code?: unknown }).code
  if (typeof direct === 'string') return direct
  const cause = (error as { cause?: unknown }).cause
  if (cause && typeof cause === 'object') {
    const code = (cause as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}

export function describeAuthMethod(method: JellyfinAuthMethod): string {
  return METHOD_LABELS[method]
}

export class JellyfinClient {
  readonly baseUrl: string
  private readonly apiKey: string
  private readonly clientVersion: string
  private readonly fetchImpl: typeof fetch
  private readonly log: JellyfinClientLogger
  private readonly now: () => number

  /** Method that worked on the last call: informational only (status, logs, image URLs). */
  private lastMethod: JellyfinAuthMethod | null = null
  private status: JellyfinAuthStatus
  /** Last failure signature logged, so a persistent failure is only reported once. */
  private lastLoggedFailure: string | null = null

  constructor(options: JellyfinClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.apiKey = options.apiKey
    this.clientVersion = options.clientVersion
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args))
    this.log = options.logger ?? noopLogger
    this.now = options.now ?? Date.now
    this.status = { state: this.isConfigured() ? 'pending' : 'unconfigured', method: null }
  }

  isConfigured(): boolean {
    return !!(this.baseUrl && this.apiKey)
  }

  getStatus(): JellyfinAuthStatus {
    return { ...this.status }
  }

  /** Method accepted by the server on the last call (null if none yet / last call failed). */
  getMethod(): JellyfinAuthMethod | null {
    return this.lastMethod
  }

  /**
   * Returns the URL and headers to use for a request authenticated with `method`.
   * The API key never appears in logs: callers must not log the returned values.
   */
  private authorize(url: string, method: JellyfinAuthMethod, headers: Record<string, string> = {}): { url: string; headers: Record<string, string> } {
    switch (method) {
      case 'authorization-header':
        return {
          url,
          headers: {
            ...headers,
            Authorization:
              `MediaBrowser Client="${CLIENT_NAME}", Device="${DEVICE_NAME}", DeviceId="${DEVICE_ID}", ` +
              `Version="${this.clientVersion}", Token="${this.apiKey}"`,
          },
        }
      case 'x-emby-token':
        return { url, headers: { ...headers, 'X-Emby-Token': this.apiKey } }
      case 'api-key-query': {
        const separator = url.includes('?') ? '&' : '?'
        return { url: `${url}${separator}api_key=${encodeURIComponent(this.apiKey)}`, headers }
      }
    }
  }

  /**
   * Performs an authenticated GET on a Jellyfin API path (e.g. `/Items?Ids=...`), trying each
   * authentication method in order until the server accepts one.
   * Returns null when Jellyfin is not configured, unreachable, or rejects every method
   * (logged once while the failure persists). Other HTTP errors (400, 404...) are returned as-is.
   */
  async request(path: string, init: { headers?: Record<string, string> } = {}): Promise<Response | null> {
    if (!this.isConfigured()) return null

    const target = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`
    const attempts: Attempt[] = []

    for (const method of AUTH_METHODS) {
      const { url, headers } = this.authorize(target, method, { Accept: 'application/json', ...init.headers })
      let response: Response
      try {
        response = await this.fetchImpl(url, { method: 'GET', headers, signal: AbortSignal.timeout(15_000) })
      } catch (error) {
        const code = getErrorCode(error)
        const message = error instanceof Error ? error.message : String(error)
        const reason: JellyfinFailureReason = code && DNS_ERROR_CODES.has(code) ? 'dns' : 'network'
        attempts.push({ method, reason, detail: code ? `${code} (${message})` : message })
        // Network / DNS failures do not depend on the auth method: no point trying the others.
        break
      }

      if (response.status === 401 || response.status === 403) {
        attempts.push({ method, status: response.status, reason: 'invalid_key' })
        await response.body?.cancel().catch(() => {})
        continue
      }

      this.recordSuccess(method)
      return response
    }

    this.recordFailure(attempts)
    return null
  }

  /** Checks the credentials against `/System/Info` and returns the accepted method. */
  async detect(): Promise<JellyfinAuthMethod | null> {
    const response = await this.request('/System/Info')
    if (!response) return null
    await response.body?.cancel().catch(() => {})
    return response.ok ? this.lastMethod : null
  }

  private recordSuccess(method: JellyfinAuthMethod): void {
    if (this.lastMethod !== method || this.status.state !== 'ok') {
      const recovered = this.status.state === 'failed'
      this.log.info(
        `${recovered ? 'Jellyfin reachable again, a' : 'A'}uthenticated against ${this.baseUrl} using ${describeAuthMethod(method)}`,
        { method },
      )
    }
    this.lastMethod = method
    this.lastLoggedFailure = null
    this.status = { state: 'ok', method, checkedAt: new Date(this.now()).toISOString() }
  }

  private recordFailure(attempts: Attempt[]): void {
    const last = attempts[attempts.length - 1]
    const reason: JellyfinFailureReason = last?.reason ?? 'http_error'

    let message: string
    switch (reason) {
      case 'invalid_key':
        message = `Jellyfin rejected the API key with every authentication method (HTTP ${attempts.map(a => a.status).join('/')}): API key invalid or revoked. Check JELLYFIN_API_KEY.`
        break
      case 'dns':
        message = `Cannot resolve Jellyfin host for ${this.baseUrl}: ${last?.detail ?? 'DNS error'}. Check JELLYFIN_URL.`
        break
      case 'network':
        message = `Cannot reach Jellyfin at ${this.baseUrl}: ${last?.detail ?? 'network error'}.`
        break
      default:
        message = `Unexpected Jellyfin failure on ${this.baseUrl}.`
    }

    this.lastMethod = null
    this.status = { state: 'failed', method: null, reason, message, checkedAt: new Date(this.now()).toISOString() }

    // Network messages embed variable details (timeouts...): dedupe on the reason for those
    const signature = reason === 'invalid_key' ? message : reason
    if (signature !== this.lastLoggedFailure) {
      this.lastLoggedFailure = signature
      this.log.error(message, { reason })
    }
  }

  /**
   * Returns fetch options to download a Jellyfin-hosted URL (e.g. a cover image) with the
   * method that worked last (Authorization header by default). Image endpoints are usually
   * anonymous, so this is best effort. URLs not hosted on the configured Jellyfin are returned untouched.
   */
  authorizeUrl(url: string): { url: string; headers: Record<string, string> } {
    if (!this.isConfigured() || !url.startsWith(`${this.baseUrl}/`)) return { url, headers: {} }
    return this.authorize(url, this.lastMethod ?? 'authorization-header')
  }
}
