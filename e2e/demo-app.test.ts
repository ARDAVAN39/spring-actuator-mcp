/**
 * End to end: the built server, started over stdio exactly as Claude Desktop or Cursor start it,
 * diagnosing a real Spring Boot application (e2e/demo-app). Runs in CI; locally:
 *
 *   (cd e2e/demo-app && mvn -q package && java -jar target/demo-app.jar) &
 *   npm run build && DEMO_APP_URL=http://localhost:8080 npm run test:e2e
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const BASE = process.env.DEMO_APP_URL

describe.skipIf(!BASE)('against a real Spring Boot application', () => {
  const client = new Client({ name: 'e2e', version: '1.0.0' })

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args })
    const text = (result.content as { text: string }[])[0]!.text
    if (result.isError) throw new Error(`${name} failed: ${text}`)
    // printed so the CI log shows what an assistant actually receives
    console.log(`\n=== ${name} ${JSON.stringify(args)}\n${text}`)
    return JSON.parse(text)
  }

  beforeAll(async () => {
    await client.connect(
      new StdioClientTransport({ command: 'node', args: ['dist/index.js', `demo=${BASE}/actuator`, '--allow-writes'] }),
    )
    // some traffic for the metrics and httpexchanges
    for (let i = 0; i < 5; i++) await fetch(`${BASE}/api/orders`)
    await fetch(`${BASE}/api/slow?ms=600`)
    await fetch(`${BASE}/api/checkout`)
    await fetch(`${BASE}/api/checkout`)
  }, 30_000)

  afterAll(async () => {
    await client.close()
  })

  it('sees the application and its endpoints', async () => {
    const [app] = await call('list_apps')

    expect(app.reachable).toBe(true)
    expect(app.endpoints).toEqual(expect.arrayContaining(['health', 'metrics', 'threaddump', 'httpexchanges', 'loggers', 'mappings']))
  })

  it('reads health with components', async () => {
    const health = await call('get_health')

    expect(health.status).toBe('UP')
    expect(health.components.diskSpace.status).toBe('UP')
  })

  it('builds the JVM overview from real Micrometer metrics', async () => {
    const overview = await call('get_jvm_overview')

    expect(overview.memory.heapUsed).toMatch(/MiB|GiB/)
    expect(overview.threads.live).toBeGreaterThan(5)
    expect(overview.http.requests).toBeGreaterThanOrEqual(8)
    expect(overview.http.serverErrors).toBeGreaterThanOrEqual(2)
    expect(overview.findings.join(' ')).toContain('failed with 5xx')
  })

  it('finds the failing and the slow request in the HTTP traffic', async () => {
    const traffic = await call('get_http_traffic')

    expect(traffic.byStatus['5xx']).toBe(2)
    expect(traffic.recentErrors[0].path).toBe('/api/checkout')
    expect(traffic.slowest[0].path).toBe('/api/slow')
  })

  it('drills into a metric by tag', async () => {
    const metric = await call('get_metric', { name: 'http.server.requests', tags: ['uri:/api/orders'] })

    expect(metric.measurements.COUNT).toBe(5)
    expect(Object.keys(metric.availableTags)).toContain('status')
  })

  it('lists the application routes', async () => {
    const { routes } = await call('get_routes')

    expect(routes).toContain('GET /api/orders -> DemoController#orders')
    expect(routes).toContain('POST /demo/deadlock -> DemoController#deadlock')
  })

  it('detects a real deadlock', async () => {
    await fetch(`${BASE}/demo/deadlock`, { method: 'POST' })
    await new Promise((resolve) => setTimeout(resolve, 1_000))

    const summary = await call('get_thread_dump_summary')

    expect(summary.deadlocks).toHaveLength(1)
    const names = summary.deadlocks[0].threads.map((t: { name: string }) => t.name).sort()
    expect(names).toEqual(['transfer-1', 'transfer-2'])
    expect(summary.deadlocks[0].threads[0].stack[0]).toContain('DemoApplication$DemoController')
  })

  it('changes a log level at runtime and resets it', async () => {
    const logger = 'demo.DemoApplication$DemoController'

    const changed = await call('set_log_level', { logger, level: 'DEBUG' })
    expect(changed.after).toBe('DEBUG')

    const reset = await call('set_log_level', { logger, level: 'reset' })
    expect(reset.after).toBe('INFO')
  })
})
