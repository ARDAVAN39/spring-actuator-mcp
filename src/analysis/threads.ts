/**
 * Condenses an Actuator thread dump (often hundreds of KB) into what matters for a diagnosis:
 * deadlocks, blocked threads, what busy threads are doing, and how the thread pools look.
 */

export interface StackFrame {
  className: string
  methodName: string
  fileName?: string | null
  lineNumber?: number
  nativeMethod?: boolean
}

export interface ThreadInfo {
  threadName: string
  threadId: number
  threadState: string
  daemon?: boolean
  lockName?: string | null
  lockOwnerId?: number
  lockOwnerName?: string | null
  stackTrace?: StackFrame[]
}

export interface ThreadDump {
  threads: ThreadInfo[]
}

export interface ThreadSummary {
  totalThreads: number
  byState: Record<string, number>
  deadlocks: Deadlock[]
  blocked: BlockedThread[]
  hotspots: Hotspot[]
  pools: Pool[]
}

export interface Deadlock {
  threads: { name: string; waitsFor: string | null; heldBy: string | null; stack: string[] }[]
}

export interface BlockedThread {
  name: string
  waitsFor: string | null
  heldBy: string | null
  at: string | null
}

export interface Hotspot {
  /** The top stack frame several threads share. */
  frame: string
  threads: number
  states: Record<string, number>
  examples: string[]
}

export interface Pool {
  name: string
  threads: number
  states: Record<string, number>
}

const STACK_DEPTH = 6

export function frameToString(frame: StackFrame): string {
  const location = frame.nativeMethod
    ? 'Native Method'
    : frame.fileName
      ? `${frame.fileName}${frame.lineNumber && frame.lineNumber > 0 ? `:${frame.lineNumber}` : ''}`
      : 'Unknown Source'
  return `${frame.className}.${frame.methodName}(${location})`
}

function topFrames(thread: ThreadInfo, depth = STACK_DEPTH): string[] {
  return (thread.stackTrace ?? []).slice(0, depth).map(frameToString)
}

function hasOwner(thread: ThreadInfo): boolean {
  return thread.lockOwnerId !== undefined && thread.lockOwnerId >= 0
}

function count<T>(items: T[], key: (item: T) => string): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const item of items) counts[key(item)] = (counts[key(item)] ?? 0) + 1
  return counts
}

/**
 * Finds cycles in the "waits for a lock held by" graph. Each thread waits for at most one owner,
 * so following owners from any thread either ends or loops; every loop is a deadlock.
 */
export function findDeadlocks(threads: ThreadInfo[]): Deadlock[] {
  const byId = new Map(threads.map((t) => [t.threadId, t]))
  const seen = new Set<number>()
  const deadlocks: Deadlock[] = []

  for (const start of threads) {
    if (seen.has(start.threadId)) continue
    const path: ThreadInfo[] = []
    const onPath = new Map<number, number>()
    let current: ThreadInfo | undefined = start
    while (current && !seen.has(current.threadId) && !onPath.has(current.threadId)) {
      onPath.set(current.threadId, path.length)
      path.push(current)
      current = hasOwner(current) ? byId.get(current.lockOwnerId!) : undefined
    }
    if (current && onPath.has(current.threadId)) {
      const cycle = path.slice(onPath.get(current.threadId))
      deadlocks.push({
        threads: cycle.map((t) => ({
          name: t.threadName,
          waitsFor: t.lockName ?? null,
          heldBy: t.lockOwnerName ?? null,
          stack: topFrames(t),
        })),
      })
    }
    for (const t of path) seen.add(t.threadId)
  }
  return deadlocks
}

/** "http-nio-8080-exec-7" and "http-nio-8080-exec-12" belong to pool "http-nio-8080-exec". */
export function poolName(threadName: string): string {
  return threadName.replace(/[-_ #]?\d+$/, '') || threadName
}

export function summariseThreadDump(dump: ThreadDump): ThreadSummary {
  const threads = dump.threads ?? []
  const deadlocks = findDeadlocks(threads)
  const deadlocked = new Set(deadlocks.flatMap((d) => d.threads.map((t) => t.name)))

  const blocked = threads
    .filter((t) => t.threadState === 'BLOCKED' && !deadlocked.has(t.threadName))
    .map((t) => ({
      name: t.threadName,
      waitsFor: t.lockName ?? null,
      heldBy: t.lockOwnerName ?? null,
      at: t.stackTrace?.[0] ? frameToString(t.stackTrace[0]) : null,
    }))
    .slice(0, 20)

  // Threads parked in the same place in large numbers are usually idle pool workers; threads
  // that are RUNNABLE or BLOCKED in the same frame are where the application spends its time.
  const groups = new Map<string, ThreadInfo[]>()
  for (const t of threads) {
    const top = t.stackTrace?.[0]
    if (!top || deadlocked.has(t.threadName)) continue // already reported as a deadlock
    const key = frameToString({ ...top, lineNumber: undefined })
    groups.set(key, [...(groups.get(key) ?? []), t])
  }
  const hotspots = [...groups.entries()]
    .filter(([, members]) => members.length >= 2 && members.some((m) => m.threadState === 'RUNNABLE' || m.threadState === 'BLOCKED'))
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, 8)
    .map(([frame, members]) => ({
      frame,
      threads: members.length,
      states: count(members, (m) => m.threadState),
      examples: members.slice(0, 3).map((m) => m.threadName),
    }))

  const pools = [...Object.entries(count(threads, (t) => poolName(t.threadName)))]
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([name, n]) => ({
      name,
      threads: n,
      states: count(threads.filter((t) => poolName(t.threadName) === name), (t) => t.threadState),
    }))

  return {
    totalThreads: threads.length,
    byState: count(threads, (t) => t.threadState),
    deadlocks,
    blocked,
    hotspots,
    pools,
  }
}

/** Full stacks for threads whose name contains the text, for a closer look after the summary. */
export function findThreads(dump: ThreadDump, nameContains: string, limit = 10): { name: string; state: string; stack: string[] }[] {
  const needle = nameContains.toLowerCase()
  return (dump.threads ?? [])
    .filter((t) => t.threadName.toLowerCase().includes(needle))
    .slice(0, limit)
    .map((t) => ({ name: t.threadName, state: t.threadState, stack: topFrames(t, 40) }))
}
