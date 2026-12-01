import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { JellyfinClient, type JellyfinClientLogger } from './client.js'

const BASE = 'http://jellyfin.local:8096'
const KEY = 'secret-api-key-123'

type Call = { url: string; headers: Record<string, string> }

function usesModernHeader(call: Call): boolean {
  return (call.headers.Authorization ?? '').includes(`Token="${KEY}"`)
}
function usesLegacyHeader(call: Call): boolean {
  return call.headers['X-Emby-Token'] === KEY
}
function usesQuery(call: Call): boolean {
  return call.url.includes(`api_key=${KEY}`)
}

/** Builds a mocked fetch: `accept(call)` decides between 200 and 401. */
function mockFetch(accept: (call: Call) => boolean) {
  const calls: Call[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), headers: { ...(init?.headers as Record<string, string>) } }
    calls.push(call)
    return new Response(JSON.stringify({ Items: [{ Id: 'abc', Path: '/x' }] }), {
      status: accept(call) ? 200 : 401,
    })
  }) as typeof fetch
  return { fetchImpl, calls }
}

function captureLogger() {
  const lines: Array<{ level: string; message: string }> = []
  const logger: JellyfinClientLogger = {
    debug: (message) => lines.push({ level: 'debug', message }),
    info: (message) => lines.push({ level: 'info', message }),
    warn: (message) => lines.push({ level: 'warn', message }),
    error: (message) => lines.push({ level: 'error', message }),
  }
  return { logger, lines }
}

describe('JellyfinClient auth detection', () => {
  it('picks the Authorization header when legacy headers are rejected (Jellyfin 10.11+, legacy auth off)', async () => {
    const { fetchImpl, calls } = mockFetch(usesModernHeader)
    const { logger, lines } = captureLogger()
    const client = new JellyfinClient({ baseUrl: BASE, apiKey: KEY, clientVersion: '1.2.3', fetchImpl, logger })

    assert.equal(await client.detect(), 'authorization-header')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, `${BASE}/System/Info`)
    assert.equal(
      calls[0].headers.Authorization,
      `MediaBrowser Client="jellyfin-notifier", Device="notifier", DeviceId="jellyfin-notifier", Version="1.2.3", Token="${KEY}"`,
    )
    assert.equal(client.getStatus().state, 'ok')
    assert.ok(lines.some(l => l.level === 'info' && l.message.includes('Authorization')))
  })

  it('falls back to X-Emby-Token on older servers', async () => {
    const { fetchImpl, calls } = mockFetch(usesLegacyHeader)
    const client = new JellyfinClient({ baseUrl: BASE, apiKey: KEY, clientVersion: '1', fetchImpl })

    assert.equal(await client.detect(), 'x-emby-token')
    assert.equal(calls.length, 2)
  })

  it('falls back to the api_key query parameter last', async () => {
    const { fetchImpl, calls } = mockFetch(usesQuery)
    const client = new JellyfinClient({ baseUrl: BASE, apiKey: KEY, clientVersion: '1', fetchImpl })

    assert.equal(await client.detect(), 'api-key-query')
    assert.equal(calls.length, 3)
    const { url, headers } = client.authorizeUrl(`${BASE}/Items/1/Images/Primary`)
    assert.equal(url, `${BASE}/Items/1/Images/Primary?api_key=${KEY}`)
    assert.deepEqual(headers, {})
  })

  it('reports an invalid key once and never logs the key', async () => {
    const { fetchImpl, calls } = mockFetch(() => false)
    const { logger, lines } = captureLogger()
    const client = new JellyfinClient({ baseUrl: BASE, apiKey: KEY, clientVersion: '1', fetchImpl, logger })

    assert.equal(await client.request('/Items?Ids=1'), null)
    assert.equal(await client.request('/Items?Ids=2'), null)

    assert.equal(calls.length, 6) // 3 methods tried on each call
    const status = client.getStatus()
    assert.equal(status.state, 'failed')
    assert.equal(status.reason, 'invalid_key')
    assert.match(status.message ?? '', /invalid or revoked/)
    assert.equal(lines.filter(l => l.level === 'error').length, 1)
    assert.ok(lines.every(l => !l.message.includes(KEY)))
  })

  it('returns non-auth errors as-is without trying other methods', async () => {
    const calls: string[] = []
    const fetchImpl = (async (input: string | URL | Request) => {
      calls.push(String(input))
      return new Response('Error processing request.', { status: 400 })
    }) as typeof fetch
    const client = new JellyfinClient({ baseUrl: BASE, apiKey: KEY, clientVersion: '1', fetchImpl })

    const response = await client.request('/Items/abc')
    assert.equal(response?.status, 400)
    assert.equal(calls.length, 1)
  })

  it('distinguishes DNS failures from an invalid key', async () => {
    const fetchImpl = (async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
    }) as typeof fetch
    const client = new JellyfinClient({ baseUrl: BASE, apiKey: KEY, clientVersion: '1', fetchImpl })

    assert.equal(await client.detect(), null)
    assert.equal(client.getStatus().reason, 'dns')
  })

  it('detects again on every call, so a server upgrade or downgrade is picked up immediately', async () => {
    let legacyOnly = true
    const { fetchImpl, calls } = mockFetch(call => (legacyOnly ? usesLegacyHeader(call) : usesModernHeader(call)))
    const { logger, lines } = captureLogger()
    const client = new JellyfinClient({ baseUrl: BASE, apiKey: KEY, clientVersion: '1', fetchImpl, logger })

    // Old server: Authorization rejected, X-Emby-Token accepted
    assert.equal((await client.request('/Items?Ids=abc'))?.status, 200)
    assert.equal(client.getMethod(), 'x-emby-token')
    assert.equal(calls.length, 2)

    // Upgrade with legacy authorization disabled: first method works directly
    legacyOnly = false
    calls.length = 0
    assert.equal((await client.request('/Items?Ids=abc'))?.status, 200)
    assert.equal(client.getMethod(), 'authorization-header')
    assert.deepEqual(calls.map(c => c.url), [`${BASE}/Items?Ids=abc`])

    // Method changes are logged at info level, once each
    assert.equal(lines.filter(l => l.level === 'info').length, 2)
    await client.request('/Items?Ids=abc')
    assert.equal(lines.filter(l => l.level === 'info').length, 2)
  })

  it('only authorizes URLs hosted on the configured Jellyfin', async () => {
    const { fetchImpl } = mockFetch(usesModernHeader)
    const client = new JellyfinClient({ baseUrl: `${BASE}/`, apiKey: KEY, clientVersion: '1', fetchImpl })

    const external = client.authorizeUrl('https://image.tmdb.org/t/p/w500/x.jpg')
    assert.deepEqual(external.headers, {})
    const own = client.authorizeUrl(`${BASE}/Items/1/Images/Primary`)
    assert.ok(own.headers.Authorization)
  })
})
