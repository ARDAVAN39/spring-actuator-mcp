import { describe, expect, it } from 'vitest'
import { findDeadlocks, poolName, summariseThreadDump } from '../src/analysis/threads.js'
import { thread } from './fakeActuator.js'

describe('findDeadlocks', () => {
  it('finds two threads waiting for each other', () => {
    const threads = [
      thread(1, 'transfer-a', 'BLOCKED', ['com.bank.Account.withdraw'], { name: 'java.lang.Object@b', ownerId: 2, ownerName: 'transfer-b' }),
      thread(2, 'transfer-b', 'BLOCKED', ['com.bank.Account.deposit'], { name: 'java.lang.Object@a', ownerId: 1, ownerName: 'transfer-a' }),
      thread(3, 'main', 'RUNNABLE', ['java.lang.Thread.sleep']),
    ]

    const deadlocks = findDeadlocks(threads)

    expect(deadlocks).toHaveLength(1)
    expect(deadlocks[0]!.threads.map((t) => t.name).sort()).toEqual(['transfer-a', 'transfer-b'])
    expect(deadlocks[0]!.threads.find((t) => t.name === 'transfer-a')).toMatchObject({
      waitsFor: 'java.lang.Object@b',
      heldBy: 'transfer-b',
      stack: ['com.bank.Account.withdraw(Account.java:42)'],
    })
  })

  it('finds a three-thread cycle once, not three times', () => {
    const threads = [
      thread(1, 'a', 'BLOCKED', ['x.A.run'], { name: 'L2', ownerId: 2, ownerName: 'b' }),
      thread(2, 'b', 'BLOCKED', ['x.B.run'], { name: 'L3', ownerId: 3, ownerName: 'c' }),
      thread(3, 'c', 'BLOCKED', ['x.C.run'], { name: 'L1', ownerId: 1, ownerName: 'a' }),
    ]

    expect(findDeadlocks(threads)).toHaveLength(1)
    expect(findDeadlocks(threads)[0]!.threads).toHaveLength(3)
  })

  it('does not call a chain of waiting threads a deadlock', () => {
    // a waits for b, b waits for c, c is running: slow, but it will resolve
    const threads = [
      thread(1, 'a', 'BLOCKED', ['x.A.run'], { name: 'L2', ownerId: 2, ownerName: 'b' }),
      thread(2, 'b', 'BLOCKED', ['x.B.run'], { name: 'L3', ownerId: 3, ownerName: 'c' }),
      thread(3, 'c', 'RUNNABLE', ['x.C.run']),
    ]

    expect(findDeadlocks(threads)).toEqual([])
  })
})

describe('summariseThreadDump', () => {
  it('reports blocked threads, shared hot frames and pools', () => {
    const slowQuery = ['org.postgresql.core.v3.QueryExecutorImpl.processResults', 'com.shop.OrderRepository.findAll']
    const dump = {
      threads: [
        thread(10, 'http-nio-8080-exec-1', 'RUNNABLE', slowQuery),
        thread(11, 'http-nio-8080-exec-2', 'RUNNABLE', slowQuery),
        thread(12, 'http-nio-8080-exec-3', 'RUNNABLE', slowQuery),
        thread(13, 'http-nio-8080-exec-4', 'BLOCKED', ['com.shop.Cache.refresh'], { name: 'Cache@1', ownerId: 20, ownerName: 'scheduling-1' }),
        thread(14, 'http-nio-8080-exec-5', 'WAITING', ['jdk.internal.misc.Unsafe.park']),
        thread(20, 'scheduling-1', 'RUNNABLE', ['com.shop.Cache.rebuild']),
      ],
    }

    const summary = summariseThreadDump(dump)

    expect(summary.totalThreads).toBe(6)
    expect(summary.byState).toEqual({ RUNNABLE: 4, BLOCKED: 1, WAITING: 1 })
    expect(summary.deadlocks).toEqual([])
    expect(summary.blocked).toEqual([
      { name: 'http-nio-8080-exec-4', waitsFor: 'Cache@1', heldBy: 'scheduling-1', at: 'com.shop.Cache.refresh(Cache.java:42)' },
    ])
    expect(summary.hotspots[0]).toMatchObject({
      frame: 'org.postgresql.core.v3.QueryExecutorImpl.processResults(QueryExecutorImpl.java)',
      threads: 3,
      states: { RUNNABLE: 3 },
    })
    expect(summary.pools[0]).toMatchObject({ name: 'http-nio-8080-exec', threads: 5 })
  })

  it('does not repeat deadlocked threads as a hotspot', () => {
    const dump = {
      threads: [
        thread(1, 'transfer-1', 'BLOCKED', ['com.bank.Transfer.run'], { name: 'B', ownerId: 2, ownerName: 'transfer-2' }),
        thread(2, 'transfer-2', 'BLOCKED', ['com.bank.Transfer.run'], { name: 'A', ownerId: 1, ownerName: 'transfer-1' }),
      ],
    }

    const summary = summariseThreadDump(dump)

    expect(summary.deadlocks).toHaveLength(1)
    expect(summary.hotspots).toEqual([])
  })

  it('does not list idle threads parked in the same place as a hotspot', () => {
    const park = ['jdk.internal.misc.Unsafe.park', 'java.util.concurrent.locks.LockSupport.park']
    const dump = { threads: [1, 2, 3, 4].map((i) => thread(i, `worker-${i}`, 'WAITING', park)) }

    expect(summariseThreadDump(dump).hotspots).toEqual([])
  })
})

describe('poolName', () => {
  it.each([
    ['http-nio-8080-exec-12', 'http-nio-8080-exec'],
    ['ForkJoinPool.commonPool-worker-3', 'ForkJoinPool.commonPool-worker'],
    ['HikariPool-1 housekeeper', 'HikariPool-1 housekeeper'],
    ['main', 'main'],
  ])('%s belongs to %s', (name, pool) => {
    expect(poolName(name)).toBe(pool)
  })
})
