import type { AppConfig } from './config.js'

/** A failed Actuator call, with a message written for the AI assistant that will read it. */
export class ActuatorError extends Error {
  readonly status: number | undefined

  constructor(message: string, status?: number) {
    super(message)
    this.name = 'ActuatorError'
    this.status = status
  }
}

export type Query = Record<string, string | string[] | undefined>

/**
 * HTTP client for one application's Actuator endpoints. It only ever calls URLs under the
 * configured base URL: tool arguments pick an endpoint, never a host.
 */
export class ActuatorClient {
  constructor(
    readonly app: AppConfig,
    private readonly timeoutMs = 10_000,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** @param segments path below the Actuator base, each segment URL-encoded here */
  async get<T>(segments: string[], query: Query = {}): Promise<T> {
    const response = await this.send('GET', segments, query)
    return (await response.json()) as T
  }

  async post(segments: string[], body: unknown): Promise<void> {
    await this.send('POST', segments, {}, body)
  }

  urlFor(segments: string[], query: Query = {}): string {
    const path = segments.map((s) => '/' + encodeURIComponent(s)).join('')
    const url = new URL(this.app.url + path)
    for (const [key, value] of Object.entries(query)) {
      for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
        url.searchParams.append(key, v)
      }
    }
    return url.toString()
  }

  private async send(method: string, segments: string[], query: Query, body?: unknown): Promise<Response> {
    const url = this.urlFor(segments, query)
    const endpoint = segments[0] ?? '(root)'
    let response: Response
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...this.app.headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (e) {
      const reason = (e as Error).name === 'TimeoutError' ? `timed out after ${this.timeoutMs} ms` : (e as Error).message
      throw new ActuatorError(`Could not reach ${this.app.name} at ${this.app.url}: ${reason}. Is the application running?`)
    }

    if (response.ok) return response
    switch (response.status) {
      case 404:
        throw new ActuatorError(
          segments.length > 1
            ? `${this.app.name}: ${segments.join('/')} was not found.`
            : `${this.app.name} does not expose the "${endpoint}" endpoint. Enable it with ` +
                `management.endpoints.web.exposure.include=${endpoint}`,
          404,
        )
      case 401:
      case 403:
        throw new ActuatorError(
          `${this.app.name} refused access to "${endpoint}" (HTTP ${response.status}). Configure credentials with --config and headers.`,
          response.status,
        )
      default:
        throw new ActuatorError(`${this.app.name} answered HTTP ${response.status} for "${endpoint}".`, response.status)
    }
  }
}
