import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { Config } from '../src/config.js'
import { createServer } from '../src/server.js'

type Route = { status?: number; body?: unknown } | ((url: URL, init: RequestInit) => { status?: number; body?: unknown })

/**
 * A fetch replacement that answers like Spring Boot Actuator from a table of routes, keyed by
 * "METHOD /path" (path below /actuator). Unknown paths get 404, like an endpoint that is not exposed.
 */
export class FakeActuator {
  readonly calls: { method: string; url: string; body?: unknown; headers: Record<string, string> }[] = []
  private readonly routes = new Map<string, Route>()

  on(key: string, route: Route): this {
    this.routes.set(key, route)
    return this
  }

  readonly fetch: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input))
    const method = init.method ?? 'GET'
    const headers = Object.fromEntries(new Headers(init.headers).entries())
    this.calls.push({ method, url: url.toString(), body: init.body ? JSON.parse(String(init.body)) : undefined, headers })
    const path = decodeURIComponent(url.pathname.replace(/^\/actuator/, '')) || '/'
    const route = this.routes.get(`${method} ${path}`)
    if (!route) return new Response(null, { status: 404 })
    const { status = 200, body } = typeof route === 'function' ? route(url, init) : route
    return new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })
  }
}

export const ORDERS_URL = 'http://orders.test:8080/actuator'

export function config(overrides: Partial<Config> = {}): Config {
  return {
    apps: [{ name: 'orders', url: ORDERS_URL, headers: {} }],
    allowWrites: false,
    timeoutMs: 1000,
    ...overrides,
  }
}

/** A real MCP client connected to the server in memory, exactly as an AI assistant would be. */
export async function connect(actuator: FakeActuator, cfg: Config = config()) {
  const server = createServer(cfg, actuator.fetch)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test-client', version: '1.0.0' })
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  /** Calls a tool and returns its text, and whether it was reported as an error. */
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args })
    const content = result.content as { type: string; text: string }[]
    return { text: content[0]!.text, isError: result.isError === true }
  }
  /** Calls a tool that must succeed and parses its JSON answer. */
  const json = async (name: string, args: Record<string, unknown> = {}) => {
    const { text, isError } = await call(name, args)
    if (isError) throw new Error(`tool ${name} failed: ${text}`)
    return JSON.parse(text)
  }
  return { client, call, json }
}

/** A thread as Actuator's /threaddump JSON describes it. */
export function thread(
  id: number,
  name: string,
  state: string,
  frames: string[],
  lock?: { name: string; ownerId: number; ownerName: string },
) {
  return {
    threadName: name,
    threadId: id,
    threadState: state,
    daemon: false,
    lockName: lock?.name ?? null,
    lockOwnerId: lock?.ownerId ?? -1,
    lockOwnerName: lock?.ownerName ?? null,
    stackTrace: frames.map((f) => {
      const [cls, method] = [f.slice(0, f.lastIndexOf('.')), f.slice(f.lastIndexOf('.') + 1)]
      return { className: cls, methodName: method, fileName: `${cls.split('.').pop()}.java`, lineNumber: 42, nativeMethod: false }
    }),
  }
}
