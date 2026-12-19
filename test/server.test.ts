import { describe, expect, it } from 'vitest'
import { config, connect, FakeActuator, ORDERS_URL, thread } from './fakeActuator.js'

/** Answers /metrics/{name}?tag=... from a table keyed by "name" or "name|tag1,tag2". */
function withMetrics(actuator: FakeActuator, values: Record<string, Record<string, number>>) {
  for (const name of new Set(Object.keys(values).map((k) => k.split('|')[0]!))) {
    actuator.on(`GET /metrics/${name}`, (url) => {
      const tags = url.searchParams.getAll('tag')
      const key = tags.length ? `${name}|${tags.join(',')}` : name
      const stats = values[key]
      if (!stats) return { status: 404 }
      return {
        body: {
          name,
          measurements: Object.entries(stats).map(([statistic, value]) => ({ statistic, value })),
          availableTags: [],
        },
      }
    })
  }
  return actuator
}

describe('tool list', () => {
  it('is read-only unless writes are allowed', async () => {
    const readOnly = await connect(new FakeActuator())
    const readOnlyTools = (await readOnly.client.listTools()).tools

    expect(readOnlyTools.map((t) => t.name)).not.toContain('set_log_level')
    expect(readOnlyTools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true)

    const writable = await connect(new FakeActuator(), config({ allowWrites: true }))
    expect((await writable.client.listTools()).tools.map((t) => t.name)).toContain('set_log_level')
  })

  it('offers the diagnose prompt', async () => {
    const { client } = await connect(new FakeActuator())

    const prompt = await client.getPrompt({ name: 'diagnose', arguments: { app: 'orders', symptom: 'checkout is slow' } })

    const text = (prompt.messages[0]!.content as { text: string }).text
    expect(text).toContain('checkout is slow')
    expect(text).toContain('get_thread_dump_summary')
    expect(text).not.toContain('set_log_level')
  })
})

describe('application selection', () => {
  const twoApps = config({
    apps: [
      { name: 'orders', url: ORDERS_URL, headers: {} },
      { name: 'billing', url: 'http://billing.test:8081/actuator', headers: { Authorization: 'Bearer t0ken' } },
    ],
  })

  it('only calls the configured application, with its headers', async () => {
    const actuator = new FakeActuator().on('GET /health', { body: { status: 'UP' } })
    const { call } = await connect(actuator, twoApps)

    await call('get_health', { app: 'billing' })

    expect(actuator.calls).toHaveLength(1)
    expect(actuator.calls[0]!.url).toBe('http://billing.test:8081/actuator/health')
    expect(actuator.calls[0]!.headers.authorization).toBe('Bearer t0ken')
  })

  it('refuses an application that is not configured', async () => {
    const actuator = new FakeActuator()
    const { call } = await connect(actuator, twoApps)

    const result = await call('get_health', { app: 'http://evil.example/actuator' })

    expect(result.isError).toBe(true)
    expect(actuator.calls).toHaveLength(0)
  })

  it('needs no app argument when only one application is configured', async () => {
    const actuator = new FakeActuator().on('GET /health', { body: { status: 'UP' } })
    const { json } = await connect(actuator)

    expect(await json('get_health')).toMatchObject({ status: 'UP' })
  })

  it('encodes path segments so a metric name cannot leave the actuator', async () => {
    const actuator = new FakeActuator()
    const { call } = await connect(actuator)

    const result = await call('get_metric', { name: '../../admin' })

    expect(result.isError).toBe(true)
    expect(actuator.calls).toHaveLength(0)
  })
})

describe('list_apps', () => {
  it('reports exposed endpoints, and apps that cannot be reached', async () => {
    const actuator = new FakeActuator().on('GET /', {
      body: { _links: { self: { href: ORDERS_URL }, health: { href: `${ORDERS_URL}/health` }, metrics: { href: `${ORDERS_URL}/metrics` } } },
    })
    const down: typeof fetch = async (input, init) => {
      if (String(input).includes('billing')) throw new TypeError('fetch failed')
      return actuator.fetch(input, init)
    }
    const cfg = config({ apps: [{ name: 'orders', url: ORDERS_URL, headers: {} }, { name: 'billing', url: 'http://billing.test/actuator', headers: {} }] })
    const { createServer } = await import('../src/server.js')
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
    const server = createServer(cfg, down)
    const [a, b] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 't', version: '1' })
    await Promise.all([server.connect(b), client.connect(a)])

    const result = await client.callTool({ name: 'list_apps', arguments: {} })
    const apps = JSON.parse((result.content as { text: string }[])[0]!.text)

    expect(apps[0]).toMatchObject({ name: 'orders', reachable: true, endpoints: ['health', 'metrics'] })
    expect(apps[1]).toMatchObject({ name: 'billing', reachable: false })
    expect(apps[1].error).toContain('Is the application running?')
  })
})

describe('get_jvm_overview', () => {
  it('summarises the metrics and points out what stands out', async () => {
    const actuator = withMetrics(new FakeActuator(), {
      'jvm.memory.used|area:heap': { VALUE: 900 * 1024 * 1024 },
      'jvm.memory.max|area:heap': { VALUE: 1024 * 1024 * 1024 },
      'process.cpu.usage': { VALUE: 0.35 },
      'jvm.threads.live': { VALUE: 48 },
      'jvm.threads.states|state:blocked': { VALUE: 3 },
      'http.server.requests': { COUNT: 200, TOTAL_TIME: 50, MAX: 4.2 },
      'http.server.requests|outcome:SERVER_ERROR': { COUNT: 12 },
      'hikaricp.connections.active': { VALUE: 10 },
      'hikaricp.connections.pending': { VALUE: 7 },
      'hikaricp.connections.max': { VALUE: 10 },
    })
    const { json } = await connect(actuator)

    const overview = await json('get_jvm_overview')

    expect(overview.memory).toMatchObject({ heapUsed: '900.0 MiB', heapMax: '1.0 GiB', heapUsage: '87.9%' })
    expect(overview.http).toMatchObject({ requests: 200, serverErrors: 12, averageTime: '250 ms', slowestRecent: '4.2 s' })
    expect(overview.databasePool).toMatchObject({ active: 10, waiting: 7, max: 10 })
    expect(overview.findings).toEqual(
      expect.arrayContaining([
        'Heap is 87.9% full',
        '3 thread(s) BLOCKED; check get_thread_dump_summary for lock contention or deadlocks',
        '12 of 200 HTTP requests failed with 5xx',
        '7 request(s) waiting for a database connection',
        'Database connection pool is exhausted',
      ]),
    )
    // metrics the app does not publish are simply left out
    expect(overview.gc.pauses).toBeUndefined()
  })
})

describe('get_thread_dump_summary', () => {
  it('reports a deadlock from a real-shaped thread dump', async () => {
    const actuator = new FakeActuator().on('GET /threaddump', {
      body: {
        threads: [
          thread(31, 'transfer-1', 'BLOCKED', ['com.bank.TransferService.move'], { name: 'com.bank.Account@1b', ownerId: 32, ownerName: 'transfer-2' }),
          thread(32, 'transfer-2', 'BLOCKED', ['com.bank.TransferService.move'], { name: 'com.bank.Account@2c', ownerId: 31, ownerName: 'transfer-1' }),
        ],
      },
    })
    const { json } = await connect(actuator)

    const summary = await json('get_thread_dump_summary')

    expect(summary.deadlocks).toHaveLength(1)
    expect(summary.deadlocks[0].threads.map((t: { name: string }) => t.name).sort()).toEqual(['transfer-1', 'transfer-2'])
    expect(actuator.calls[0]!.headers.accept).toBe('application/json')
  })
})

describe('get_metric', () => {
  it('passes tags and lists what can be drilled into', async () => {
    const actuator = new FakeActuator().on('GET /metrics/http.server.requests', (url) => ({
      body: {
        name: 'http.server.requests',
        baseUnit: 'seconds',
        measurements: [{ statistic: 'COUNT', value: url.searchParams.getAll('tag').length ? 4 : 100 }],
        availableTags: [{ tag: 'uri', values: ['/api/orders', '/api/checkout'] }],
      },
    }))
    const { json } = await connect(actuator)

    const metric = await json('get_metric', { name: 'http.server.requests', tags: ['status:500', 'uri:/api/checkout'] })

    expect(metric).toEqual({
      name: 'http.server.requests',
      unit: 'seconds',
      measurements: { COUNT: 4 },
      availableTags: { uri: ['/api/orders', '/api/checkout'] },
    })
    expect(new URL(actuator.calls[0]!.url).searchParams.getAll('tag')).toEqual(['status:500', 'uri:/api/checkout'])
  })
})

describe('errors the assistant can act on', () => {
  it('explains how to expose an endpoint that is missing', async () => {
    const { call } = await connect(new FakeActuator())

    const result = await call('get_http_traffic')

    expect(result.isError).toBe(true)
    expect(result.text).toBe('orders does not expose the "httpexchanges" endpoint. Enable it with management.endpoints.web.exposure.include=httpexchanges')
  })

  it('explains an authentication failure', async () => {
    const { call } = await connect(new FakeActuator().on('GET /threaddump', { status: 401 }))

    const result = await call('get_thread_dump_summary')

    expect(result.isError).toBe(true)
    expect(result.text).toContain('refused access')
  })
})

describe('set_log_level', () => {
  it('changes the level and reports before and after', async () => {
    let level = 'INFO'
    const actuator = new FakeActuator()
      .on('GET /loggers/com.shop.orders', () => ({ body: { configuredLevel: null, effectiveLevel: level } }))
      .on('POST /loggers/com.shop.orders', (_, init) => {
        level = JSON.parse(String(init.body)).configuredLevel ?? 'INFO'
        return { status: 204 }
      })
    const { json } = await connect(actuator, config({ allowWrites: true }))

    const result = await json('set_log_level', { logger: 'com.shop.orders', level: 'DEBUG' })

    expect(result).toMatchObject({ logger: 'com.shop.orders', before: 'INFO', after: 'DEBUG' })
    expect(actuator.calls.find((c) => c.method === 'POST')!.body).toEqual({ configuredLevel: 'DEBUG' })
  })

  it('resets to the configured level with "reset"', async () => {
    const actuator = new FakeActuator()
      .on('GET /loggers/ROOT', { body: { configuredLevel: 'DEBUG', effectiveLevel: 'DEBUG' } })
      .on('POST /loggers/ROOT', { status: 204 })
    const { call } = await connect(actuator, config({ allowWrites: true }))

    await call('set_log_level', { logger: 'ROOT', level: 'reset' })

    expect(actuator.calls.find((c) => c.method === 'POST')!.body).toEqual({ configuredLevel: null })
  })
})

describe('get_routes and get_config_property', () => {
  it('lists routes', async () => {
    const actuator = new FakeActuator().on('GET /mappings', {
      body: {
        contexts: {
          application: {
            mappings: {
              dispatcherServlets: {
                dispatcherServlet: [
                  {
                    handler: 'x',
                    details: {
                      handlerMethod: { className: 'com.shop.web.OrderController', name: 'list' },
                      requestMappingConditions: { methods: ['GET'], patterns: ['/api/orders'] },
                    },
                  },
                ],
              },
            },
          },
        },
      },
    })
    const { json } = await connect(actuator)

    expect(await json('get_routes')).toEqual({ routes: ['GET /api/orders -> OrderController#list'], total: 1 })
  })

  it('reads one property and its source', async () => {
    const actuator = new FakeActuator().on('GET /env/spring.datasource.url', {
      body: { property: { source: 'Config resource \'class path resource [application.yml]\'', value: '******' }, activeProfiles: ['prod'] },
    })
    const { json } = await connect(actuator)

    expect(await json('get_config_property', { name: 'spring.datasource.url' })).toMatchObject({
      value: '******',
      activeProfiles: ['prod'],
    })
  })
})
