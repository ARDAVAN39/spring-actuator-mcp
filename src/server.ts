import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { ActuatorClient, ActuatorError } from './actuator.js'
import type { Config } from './config.js'
import { exposedEndpoints, summariseHealth, summariseLoggers, summariseMappings } from './analysis/endpoints.js'
import type { ActuatorLinks, HealthComponent, LoggersResponse, MappingsResponse } from './analysis/endpoints.js'
import { summariseHttpExchanges } from './analysis/http.js'
import type { HttpExchange } from './analysis/http.js'
import { jvmOverview } from './analysis/overview.js'
import type { Metric } from './analysis/overview.js'
import { findThreads, summariseThreadDump } from './analysis/threads.js'
import type { ThreadDump } from './analysis/threads.js'
import { toText } from './format.js'

export const VERSION = '0.1.0'

const LOG_LEVELS = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL', 'OFF'] as const
const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const

/**
 * Builds the MCP server. Every tool takes the name of a configured application, never a URL,
 * so the assistant can only reach the Actuator endpoints the user listed.
 */
export function createServer(config: Config, fetchImpl: typeof fetch = fetch): McpServer {
  const clients = new Map(config.apps.map((app) => [app.name, new ActuatorClient(app, config.timeoutMs, fetchImpl)]))
  const names = config.apps.map((a) => a.name) as [string, ...string[]]
  const single = names.length === 1

  const server = new McpServer(
    { name: 'spring-actuator-mcp', version: VERSION },
    {
      instructions:
        `Inspects running Spring Boot applications through Spring Boot Actuator. Configured applications: ${names.join(', ')}. ` +
        'Start a diagnosis with get_health and get_jvm_overview; use get_thread_dump_summary for hangs or slowness, ' +
        'get_http_traffic for failing or slow requests. ' +
        (config.allowWrites ? 'set_log_level can change log levels at runtime.' : 'This server is read-only.'),
    },
  )

  // With one application the argument is optional, so the assistant does not have to guess its name.
  const appArg = single
    ? z.enum(names).optional().describe(`Application name. Only one is configured: ${names[0]}`)
    : z.enum(names).describe(`Application name, one of: ${names.join(', ')}`)

  // Second line of defence behind the enum in the input schema: only configured names resolve.
  const clientFor = (app: string | undefined): ActuatorClient => {
    const client = clients.get(app ?? names[0])
    if (!client) throw new ActuatorError(`Unknown application "${app}". Configured: ${names.join(', ')}`)
    return client
  }

  /** Runs a tool body; Actuator failures become tool errors the assistant can read and act on. */
  const run = async (body: () => Promise<unknown>): Promise<CallToolResult> => {
    try {
      return { content: [{ type: 'text', text: toText(await body()) }] }
    } catch (e) {
      if (e instanceof ActuatorError) return { isError: true, content: [{ type: 'text', text: e.message }] }
      throw e
    }
  }

  server.registerTool(
    'list_apps',
    {
      title: 'List applications',
      description: 'Lists the configured Spring Boot applications, whether each one is reachable, and which Actuator endpoints it exposes.',
      annotations: READ_ONLY,
    },
    () =>
      run(async () =>
        Promise.all(
          [...clients.values()].map(async (client) => {
            try {
              const root = await client.get<ActuatorLinks>([])
              return { name: client.app.name, url: client.app.url, reachable: true, endpoints: exposedEndpoints(root) }
            } catch (e) {
              if (!(e instanceof ActuatorError)) throw e
              return { name: client.app.name, url: client.app.url, reachable: false, error: e.message }
            }
          }),
        ),
      ),
  )

  server.registerTool(
    'get_health',
    {
      title: 'Health',
      description: 'Overall health and the status of each health component (database, disk space, message brokers, ...). Components that are not UP are listed under "problems".',
      inputSchema: { app: appArg },
      annotations: READ_ONLY,
    },
    ({ app }) => run(async () => summariseHealth(await clientFor(app).get<HealthComponent>(['health']))),
  )

  server.registerTool(
    'get_jvm_overview',
    {
      title: 'JVM overview',
      description:
        'One-call dashboard: heap and CPU usage, GC pauses, threads, HTTP request count, error rate and latency, ' +
        'database connection pool and error log count, with a list of findings that stand out. Best first step for "the app is slow or failing".',
      inputSchema: { app: appArg },
      annotations: READ_ONLY,
    },
    ({ app }) => run(() => jvmOverview(clientFor(app))),
  )

  server.registerTool(
    'get_info',
    {
      title: 'Build and app info',
      description: 'Contents of the info endpoint: usually version, git commit and build time.',
      inputSchema: { app: appArg },
      annotations: READ_ONLY,
    },
    ({ app }) => run(() => clientFor(app).get(['info'])),
  )

  server.registerTool(
    'list_metrics',
    {
      title: 'List metrics',
      description: 'Names of the Micrometer metrics the application publishes, optionally only those containing a text (e.g. "http", "jvm.gc", "hikari").',
      inputSchema: { app: appArg, filter: z.string().max(100).optional().describe('Only names containing this text') },
      annotations: READ_ONLY,
    },
    ({ app, filter }) =>
      run(async () => {
        const { names: all } = await clientFor(app).get<{ names: string[] }>(['metrics'])
        const matching = filter ? all.filter((n) => n.toLowerCase().includes(filter.toLowerCase())) : all
        return { metrics: matching.sort(), total: matching.length }
      }),
  )

  server.registerTool(
    'get_metric',
    {
      title: 'Read a metric',
      description:
        'Current value of one metric, optionally narrowed by tags such as "uri:/api/orders" or "status:500". ' +
        'The response lists the tags and values available for drilling down.',
      inputSchema: {
        app: appArg,
        name: z.string().regex(/^[A-Za-z0-9._-]+$/).describe('Metric name, e.g. http.server.requests'),
        tags: z.array(z.string().regex(/^[^:]+:.+$/)).max(10).optional().describe('Tags as "key:value"'),
      },
      annotations: READ_ONLY,
    },
    ({ app, name, tags }) =>
      run(async () => {
        const metric = await clientFor(app).get<Metric>(['metrics', name], { tag: tags })
        return {
          name: metric.name,
          unit: metric.baseUnit ?? undefined,
          measurements: Object.fromEntries(metric.measurements.map((m) => [m.statistic, m.value])),
          availableTags: Object.fromEntries((metric.availableTags ?? []).map((t) => [t.tag, t.values.slice(0, 30)])),
        }
      }),
  )

  server.registerTool(
    'get_thread_dump_summary',
    {
      title: 'Thread dump summary',
      description:
        'Takes a thread dump and condenses it: deadlocks (with the locks involved), BLOCKED threads and who holds their lock, ' +
        'stack frames many busy threads share (hotspots), and thread pool sizes. Use for hangs, timeouts and high latency.',
      inputSchema: { app: appArg },
      annotations: READ_ONLY,
    },
    ({ app }) => run(async () => summariseThreadDump(await clientFor(app).get<ThreadDump>(['threaddump']))),
  )

  server.registerTool(
    'get_thread_stacks',
    {
      title: 'Thread stacks',
      description: 'Full stack traces of the threads whose name contains a text, after the summary pointed at them.',
      inputSchema: {
        app: appArg,
        nameContains: z.string().min(1).max(100).describe('Part of the thread name, e.g. "http-nio" or "scheduling"'),
      },
      annotations: READ_ONLY,
    },
    ({ app, nameContains }) => run(async () => findThreads(await clientFor(app).get<ThreadDump>(['threaddump']), nameContains)),
  )

  server.registerTool(
    'get_http_traffic',
    {
      title: 'Recent HTTP traffic',
      description:
        'Summarises the recent requests recorded by the httpexchanges endpoint: status codes, slowest requests, busiest paths and recent 5xx errors. ' +
        'Needs an HttpExchangeRepository bean in the application.',
      inputSchema: { app: appArg },
      annotations: READ_ONLY,
    },
    ({ app }) =>
      run(async () => {
        const { exchanges } = await clientFor(app).get<{ exchanges: HttpExchange[] }>(['httpexchanges'])
        return summariseHttpExchanges(exchanges ?? [])
      }),
  )

  server.registerTool(
    'get_routes',
    {
      title: 'HTTP routes',
      description: 'The HTTP endpoints the application defines, as "GET /api/orders/{id} -> OrderController#get".',
      inputSchema: { app: appArg, filter: z.string().max(100).optional().describe('Only routes containing this text') },
      annotations: READ_ONLY,
    },
    ({ app, filter }) => run(async () => summariseMappings(await clientFor(app).get<MappingsResponse>(['mappings']), filter)),
  )

  server.registerTool(
    'get_loggers',
    {
      title: 'Log levels',
      description: 'Log levels that are explicitly configured, or every logger whose name contains a text with its effective level.',
      inputSchema: { app: appArg, filter: z.string().max(200).optional().describe('Only loggers containing this text, e.g. "org.hibernate"') },
      annotations: READ_ONLY,
    },
    ({ app, filter }) => run(async () => summariseLoggers(await clientFor(app).get<LoggersResponse>(['loggers']), filter)),
  )

  server.registerTool(
    'get_config_property',
    {
      title: 'Configuration property',
      description:
        'Resolved value of one configuration property and where it comes from (application.yml, environment variable, ...). ' +
        'Spring Boot masks values unless the app sets management.endpoint.env.show-values.',
      inputSchema: {
        app: appArg,
        name: z.string().regex(/^[A-Za-z0-9._\-[\]]+$/).max(200).describe('Property name, e.g. spring.datasource.url'),
      },
      annotations: READ_ONLY,
    },
    ({ app, name }) =>
      run(async () => {
        const result = await clientFor(app).get<{ property?: { source: string; value: unknown }; activeProfiles?: string[] }>(['env', name])
        return { name, value: result.property?.value, source: result.property?.source, activeProfiles: result.activeProfiles }
      }),
  )

  if (config.allowWrites) {
    server.registerTool(
      'set_log_level',
      {
        title: 'Change a log level',
        description:
          'Changes the level of one logger at runtime, for example to DEBUG while investigating. Use "reset" to go back to the configured level. ' +
          'The change lasts until the application restarts.',
        inputSchema: {
          app: appArg,
          logger: z.string().regex(/^[A-Za-z0-9._$-]+$/).max(200).describe('Logger name, e.g. com.example.orders or ROOT'),
          level: z.enum([...LOG_LEVELS, 'reset']),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      ({ app, logger, level }) =>
        run(async () => {
          const client = clientFor(app)
          const before = await client
            .get<{ configuredLevel?: string | null; effectiveLevel?: string | null }>(['loggers', logger])
            .catch(() => undefined)
          await client.post(['loggers', logger], { configuredLevel: level === 'reset' ? null : level })
          const after = await client.get<{ configuredLevel?: string | null; effectiveLevel?: string | null }>(['loggers', logger])
          return {
            app: client.app.name,
            logger,
            before: before?.effectiveLevel ?? null,
            after: after.effectiveLevel ?? null,
            note: 'Lasts until the application restarts. Remember to reset it when done.',
          }
        }),
    )
  }

  server.registerPrompt(
    'diagnose',
    {
      title: 'Diagnose a Spring Boot application',
      description: 'A step-by-step investigation of a symptom such as slowness, errors or a hang.',
      argsSchema: {
        app: z.string().describe(`Application name: ${names.join(', ')}`),
        symptom: z.string().describe('What is wrong, e.g. "checkout requests time out since 10:00"'),
      },
    },
    ({ app, symptom }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              `Investigate the Spring Boot application "${app}". Reported symptom: ${symptom}\n\n` +
              'Work through it like an experienced on-call engineer:\n' +
              '1. get_health, then get_jvm_overview: note anything DOWN and every finding.\n' +
              '2. For slowness, timeouts or hangs: get_thread_dump_summary. Look for deadlocks, BLOCKED threads and hotspots; ' +
              'use get_thread_stacks on the threads involved.\n' +
              '3. For errors: get_http_traffic for failing paths, then get_metric on http.server.requests with uri/status tags.\n' +
              '4. Check the database pool, GC pauses and heap in the overview before blaming application code.\n' +
              (config.allowWrites
                ? '5. Only if needed, raise one specific logger to DEBUG with set_log_level, and reset it afterwards.\n'
                : '') +
              '\nEnd with: the most likely cause, the evidence for it, what to check next, and a concrete fix if the evidence supports one. ' +
              'Say clearly when the data is not enough to be sure.',
          },
        },
      ],
    }),
  )

  return server
}
