import { isoDurationSeconds, seconds } from '../format.js'

/** One entry of Actuator's /httpexchanges. */
export interface HttpExchange {
  timestamp?: string
  request?: { uri?: string; method?: string }
  response?: { status?: number }
  timeTaken?: string
}

export interface HttpTrafficSummary {
  exchanges: number
  from: string | undefined
  to: string | undefined
  byStatus: Record<string, number>
  slowest: { method: string; path: string; status: number | undefined; time: string | undefined }[]
  busiestPaths: { path: string; requests: number; errors: number; averageTime: string | undefined }[]
  recentErrors: { method: string; path: string; status: number | undefined; at: string | undefined }[]
}

/** Path without query string, so /orders?page=1 and /orders?page=2 count together. */
function pathOf(uri: string | undefined): string {
  if (!uri) return '(unknown)'
  try {
    return new URL(uri, 'http://localhost').pathname
  } catch {
    return uri.split('?')[0] ?? uri
  }
}

/**
 * Requests to /actuator itself (including the ones this server makes) are left out, so the
 * summary describes the application's real traffic.
 */
export function summariseHttpExchanges(exchanges: HttpExchange[]): HttpTrafficSummary {
  const rows = exchanges
    .filter((e) => !/^\/actuator(\/|$)/.test(pathOf(e.request?.uri)))
    .map((e) => ({
    method: e.request?.method ?? '?',
    path: pathOf(e.request?.uri),
    status: e.response?.status,
    seconds: isoDurationSeconds(e.timeTaken),
    at: e.timestamp,
  }))

  const byStatus: Record<string, number> = {}
  for (const r of rows) {
    const key = r.status === undefined ? 'unknown' : `${Math.floor(r.status / 100)}xx`
    byStatus[key] = (byStatus[key] ?? 0) + 1
  }

  const byPath = new Map<string, typeof rows>()
  for (const r of rows) {
    const key = `${r.method} ${r.path}`
    byPath.set(key, [...(byPath.get(key) ?? []), r])
  }

  const timestamps = rows.map((r) => r.at).filter((t): t is string => !!t).sort()

  return {
    exchanges: rows.length,
    from: timestamps[0],
    to: timestamps[timestamps.length - 1],
    byStatus,
    slowest: [...rows]
      .filter((r) => r.seconds !== undefined)
      .sort((a, b) => b.seconds! - a.seconds!)
      .slice(0, 5)
      .map((r) => ({ method: r.method, path: r.path, status: r.status, time: seconds(r.seconds) })),
    busiestPaths: [...byPath.entries()]
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, 10)
      .map(([key, group]) => {
        const times = group.map((g) => g.seconds).filter((s): s is number => s !== undefined)
        return {
          path: key,
          requests: group.length,
          errors: group.filter((g) => (g.status ?? 0) >= 500).length,
          averageTime: times.length ? seconds(times.reduce((a, b) => a + b, 0) / times.length) : undefined,
        }
      }),
    recentErrors: rows
      .filter((r) => (r.status ?? 0) >= 500)
      .sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''))
      .slice(0, 5)
      .map((r) => ({ method: r.method, path: r.path, status: r.status, at: r.at })),
  }
}
