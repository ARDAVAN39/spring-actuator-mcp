import { describe, expect, it } from 'vitest'
import { exposedEndpoints, summariseHealth, summariseLoggers, summariseMappings } from '../src/analysis/endpoints.js'
import { summariseHttpExchanges } from '../src/analysis/http.js'
import { bytes, isoDurationSeconds, seconds, toText } from '../src/format.js'

describe('summariseHttpExchanges', () => {
  const exchange = (method: string, uri: string, status: number, timeTaken: string, timestamp: string) => ({
    timestamp,
    request: { method, uri },
    response: { status },
    timeTaken,
  })

  it('groups by path without query string and finds the slowest and failing requests', () => {
    const summary = summariseHttpExchanges([
      exchange('GET', 'http://localhost:8080/api/orders?page=1', 200, 'PT0.020S', '2026-12-19T10:00:00Z'),
      exchange('GET', 'http://localhost:8080/api/orders?page=2', 200, 'PT0.040S', '2026-12-19T10:00:01Z'),
      exchange('POST', 'http://localhost:8080/api/checkout', 500, 'PT2.5S', '2026-12-19T10:00:02Z'),
      exchange('GET', 'http://localhost:8080/api/missing', 404, 'PT0.002S', '2026-12-19T10:00:03Z'),
    ])

    expect(summary.exchanges).toBe(4)
    expect(summary.byStatus).toEqual({ '2xx': 2, '5xx': 1, '4xx': 1 })
    expect(summary.slowest[0]).toEqual({ method: 'POST', path: '/api/checkout', status: 500, time: '2.5 s' })
    expect(summary.busiestPaths[0]).toEqual({ path: 'GET /api/orders', requests: 2, errors: 0, averageTime: '30 ms' })
    expect(summary.recentErrors).toEqual([{ method: 'POST', path: '/api/checkout', status: 500, at: '2026-12-19T10:00:02Z' }])
    expect(summary.from).toBe('2026-12-19T10:00:00Z')
    expect(summary.to).toBe('2026-12-19T10:00:03Z')
  })

  it('leaves out requests to the actuator itself', () => {
    const summary = summariseHttpExchanges([
      exchange('GET', 'http://localhost:8080/actuator/metrics/jvm.memory.used', 200, 'PT0.9S', '2026-12-19T10:00:00Z'),
      exchange('GET', 'http://localhost:8080/actuator', 200, 'PT0.1S', '2026-12-19T10:00:00Z'),
      exchange('GET', 'http://localhost:8080/actuatorish', 200, 'PT0.1S', '2026-12-19T10:00:00Z'),
    ])

    expect(summary.exchanges).toBe(1)
    expect(summary.slowest[0]!.path).toBe('/actuatorish')
  })

  it('handles an empty repository', () => {
    expect(summariseHttpExchanges([])).toMatchObject({ exchanges: 0, slowest: [], busiestPaths: [] })
  })
})

describe('summariseHealth', () => {
  it('flattens nested components and names the ones that are not UP', () => {
    const result = summariseHealth({
      status: 'DOWN',
      components: {
        db: { status: 'DOWN', details: { error: 'Connection refused' } },
        diskSpace: { status: 'UP', details: { free: 1000 } },
        redis: { status: 'UP', components: { primary: { status: 'UP' }, replica: { status: 'OUT_OF_SERVICE' } } },
      },
    })

    expect(result.status).toBe('DOWN')
    expect(result.problems).toEqual(['db', 'redis.replica'])
    expect(result.components).toMatchObject({ db: { status: 'DOWN', details: { error: 'Connection refused' } } })
  })

  it('explains how to show components when the app hides them', () => {
    expect(summariseHealth({ status: 'UP' }).components).toContain('show-components')
  })
})

describe('summariseLoggers', () => {
  const response = {
    levels: ['OFF', 'ERROR', 'WARN', 'INFO', 'DEBUG', 'TRACE'],
    loggers: {
      ROOT: { configuredLevel: 'INFO', effectiveLevel: 'INFO' },
      'com.shop': { configuredLevel: 'DEBUG', effectiveLevel: 'DEBUG' },
      'com.shop.orders': { configuredLevel: null, effectiveLevel: 'DEBUG' },
      'org.hibernate.SQL': { configuredLevel: null, effectiveLevel: 'INFO' },
    },
  }

  it('shows only explicitly configured loggers by default', () => {
    expect(Object.keys(summariseLoggers(response).loggers)).toEqual(['ROOT', 'com.shop'])
  })

  it('shows every matching logger with a filter', () => {
    expect(summariseLoggers(response, 'HIBERNATE').loggers).toEqual({ 'org.hibernate.SQL': { configured: null, effective: 'INFO' } })
  })
})

describe('summariseMappings', () => {
  it('lists application routes and leaves out Spring Boot internals', () => {
    const route = (className: string, name: string, methods: string[], patterns: string[]) => ({
      handler: `${className}#${name}()`,
      details: { handlerMethod: { className, name }, requestMappingConditions: { methods, patterns } },
    })
    const result = summariseMappings({
      contexts: {
        application: {
          mappings: {
            dispatcherServlets: {
              dispatcherServlet: [
                route('com.shop.web.OrderController', 'get', ['GET'], ['/api/orders/{id}']),
                route('com.shop.web.OrderController', 'create', ['POST'], ['/api/orders']),
                route('org.springframework.boot.webmvc.autoconfigure.error.BasicErrorController', 'error', [], ['/error']),
                { handler: 'ResourceHttpRequestHandler', details: null },
              ],
            },
          },
        },
      },
    })

    expect(result.routes).toEqual(['GET /api/orders/{id} -> OrderController#get', 'POST /api/orders -> OrderController#create'])
  })
})

describe('exposedEndpoints', () => {
  it('lists endpoint names without self and templated links', () => {
    expect(
      exposedEndpoints({
        _links: {
          self: { href: 'x' },
          health: { href: 'x' },
          'health-path': { href: 'x/{*path}', templated: true },
          metrics: { href: 'x' },
        },
      }),
    ).toEqual(['health', 'metrics'])
  })
})

describe('format', () => {
  it('formats sizes and durations for people', () => {
    expect(bytes(512)).toBe('512 B')
    expect(bytes(268_435_456)).toBe('256.0 MiB')
    expect(bytes(-1)).toBeUndefined()
    expect(seconds(0.0123)).toBe('12 ms')
    expect(seconds(95)).toBe('95.0 s')
    expect(seconds(5400)).toBe('90.0 min')
    expect(isoDurationSeconds('PT1M2.5S')).toBe(62.5)
    expect(isoDurationSeconds('nonsense')).toBeUndefined()
  })

  it('caps very large results so they do not flood the context', () => {
    const text = toText('x'.repeat(30_000))
    expect(text.length).toBeLessThan(25_000)
    expect(text).toContain('truncated')
  })
})
