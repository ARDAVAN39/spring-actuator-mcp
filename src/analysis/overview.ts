import type { ActuatorClient } from '../actuator.js'
import { ActuatorError } from '../actuator.js'
import { bytes, percent, seconds } from '../format.js'

export interface Metric {
  name: string
  baseUnit?: string | null
  measurements: { statistic: string; value: number }[]
  availableTags?: { tag: string; values: string[] }[]
}

/** Reads one statistic of a metric, or undefined if the app does not have that metric. */
export async function readMetric(
  client: ActuatorClient,
  name: string,
  tags: string[] = [],
  statistic = 'VALUE',
): Promise<number | undefined> {
  try {
    const metric = await client.get<Metric>(['metrics', name], { tag: tags })
    return metric.measurements.find((m) => m.statistic === statistic)?.value
  } catch (e) {
    if (e instanceof ActuatorError && (e.status === 404 || e.status === 400)) return undefined
    throw e
  }
}

/**
 * One call that answers "how is this JVM doing?": memory, CPU, GC, threads, HTTP traffic,
 * database pool and error logs. Metrics the app does not publish are left out.
 */
export async function jvmOverview(client: ActuatorClient) {
  const m = (name: string, tags: string[] = [], statistic = 'VALUE') => readMetric(client, name, tags, statistic)

  const [
    heapUsed, heapMax, nonHeapUsed,
    processCpu, systemCpu, cpuCount, uptime,
    gcCount, gcTotal, gcMax,
    threadsLive, threadsPeak, threadsBlocked,
    httpCount, httpTotal, httpMax, httpServerErrors, httpClientErrors,
    poolActive, poolIdle, poolPending, poolMax,
    errorLogs, warnLogs,
  ] = await Promise.all([
    m('jvm.memory.used', ['area:heap']), m('jvm.memory.max', ['area:heap']), m('jvm.memory.used', ['area:nonheap']),
    m('process.cpu.usage'), m('system.cpu.usage'), m('system.cpu.count'), m('process.uptime'),
    m('jvm.gc.pause', [], 'COUNT'), m('jvm.gc.pause', [], 'TOTAL_TIME'), m('jvm.gc.pause', [], 'MAX'),
    m('jvm.threads.live'), m('jvm.threads.peak'), m('jvm.threads.states', ['state:blocked']),
    m('http.server.requests', [], 'COUNT'), m('http.server.requests', [], 'TOTAL_TIME'), m('http.server.requests', [], 'MAX'),
    m('http.server.requests', ['outcome:SERVER_ERROR'], 'COUNT'), m('http.server.requests', ['outcome:CLIENT_ERROR'], 'COUNT'),
    m('hikaricp.connections.active'), m('hikaricp.connections.idle'), m('hikaricp.connections.pending'), m('hikaricp.connections.max'),
    m('logback.events', ['level:error'], 'COUNT'), m('logback.events', ['level:warn'], 'COUNT'),
  ])

  const findings: string[] = []
  if (heapUsed !== undefined && heapMax !== undefined && heapMax > 0 && heapUsed / heapMax > 0.85) {
    findings.push(`Heap is ${percent(heapUsed / heapMax)} full`)
  }
  if (processCpu !== undefined && processCpu > 0.8) findings.push(`Process CPU is high (${percent(processCpu)})`)
  if (threadsBlocked !== undefined && threadsBlocked > 0) {
    findings.push(`${threadsBlocked} thread(s) BLOCKED; check get_thread_dump_summary for lock contention or deadlocks`)
  }
  if (httpCount && httpServerErrors) findings.push(`${httpServerErrors} of ${httpCount} HTTP requests failed with 5xx`)
  if (poolPending !== undefined && poolPending > 0) findings.push(`${poolPending} request(s) waiting for a database connection`)
  if (poolActive !== undefined && poolMax !== undefined && poolMax > 0 && poolActive >= poolMax) {
    findings.push('Database connection pool is exhausted')
  }
  if (errorLogs) findings.push(`${errorLogs} ERROR log event(s) since start`)

  return {
    app: client.app.name,
    findings: findings.length ? findings : ['Nothing stands out in the metrics'],
    memory: {
      heapUsed: bytes(heapUsed),
      heapMax: bytes(heapMax),
      heapUsage: heapUsed !== undefined && heapMax ? percent(heapUsed / heapMax) : undefined,
      nonHeapUsed: bytes(nonHeapUsed),
    },
    cpu: { process: percent(processCpu), system: percent(systemCpu), cores: cpuCount },
    uptime: seconds(uptime),
    gc: { pauses: gcCount, totalPauseTime: seconds(gcTotal), longestRecentPause: seconds(gcMax) },
    threads: { live: threadsLive, peak: threadsPeak, blocked: threadsBlocked },
    http:
      httpCount === undefined
        ? undefined
        : {
            requests: httpCount,
            serverErrors: httpServerErrors ?? 0,
            clientErrors: httpClientErrors ?? 0,
            averageTime: httpCount && httpTotal !== undefined ? seconds(httpTotal / httpCount) : undefined,
            slowestRecent: seconds(httpMax),
          },
    databasePool:
      poolMax === undefined ? undefined : { active: poolActive, idle: poolIdle, waiting: poolPending, max: poolMax },
    logs: errorLogs === undefined ? undefined : { errors: errorLogs, warnings: warnLogs },
  }
}
