import { afterEach, describe, expect, it, vi } from '~/test/prelude'
import { makeCronJob, makeJob, makeSchedulerRunner } from './scheduler.server'

afterEach(() => {
  vi.useRealTimers()
})

function deferred() {
  let resolve: () => void = () => {}
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise
  })

  return { promise, resolve }
}

describe('makeJob', () => {
  it('describes itself with its name and its attempt cap', () => {
    const doNothing = makeJob('doNothing', async () => {})

    expect(doNothing.jobName).toBe('doNothing')
    expect(doNothing.maxAttempts).toBe(5)
  })

  it('runs an enqueued payload once the runner is started', async () => {
    const finished = deferred()
    const seen: string[] = []
    const collectPayload = makeJob(
      'collectPayload',
      async ({ value }: { value: string }) => {
        seen.push(value)
        finished.resolve()
      }
    )
    const runner = makeSchedulerRunner([collectPayload])

    collectPayload.enqueue({ value: 'enqueued before start' })
    runner.start()
    await finished.promise
    await runner.stop()

    expect(seen).toEqual(['enqueued before start'])
  })

  it('drains enqueued jobs one at a time', async () => {
    const finished = deferred()
    const events: string[] = []
    const recordEvent = makeJob(
      'recordEvent',
      async ({ value }: { value: string }) => {
        events.push(`start ${value}`)
        await new Promise((resolve) => setTimeout(resolve, 5))
        events.push(`end ${value}`)
        if (value === 'second') finished.resolve()
      }
    )
    const runner = makeSchedulerRunner([recordEvent])

    runner.start()
    recordEvent.enqueue({ value: 'first' })
    recordEvent.enqueue({ value: 'second' })
    await finished.promise
    await runner.stop()

    expect(events).toEqual([
      'start first',
      'end first',
      'start second',
      'end second',
    ])
  })

  it('retries a throwing job with a growing delay until it succeeds', async () => {
    vi.useFakeTimers()
    const attemptsAt: number[] = []
    const failTwice = makeJob(
      'failTwice',
      async () => {
        attemptsAt.push(Date.now())
        if (attemptsAt.length < 3) throw new Error('Discord said no')
      },
      { retryDelayMs: 10 }
    )
    const runner = makeSchedulerRunner([failTwice])

    runner.start()
    failTwice.enqueue(undefined)
    await vi.advanceTimersByTimeAsync(100)
    await runner.stop()

    expect(attemptsAt).toHaveLength(3)
    expect(attemptsAt[1] - attemptsAt[0]).toBe(10)
    expect(attemptsAt[2] - attemptsAt[1]).toBe(20)
  })

  it('skips a deduped enqueue while an identical one is still waiting', async () => {
    const finished = deferred()
    const seen: string[] = []
    const sweepOnce = makeJob(
      'sweepOnce',
      async ({ value }: { value: string }) => {
        seen.push(value)
        if (value === 'letting the queue drain') finished.resolve()
      },
      { dedupe: true }
    )
    const runner = makeSchedulerRunner([sweepOnce])

    sweepOnce.enqueue({ value: 'first' })
    sweepOnce.enqueue({ value: 'while the first still waits' })
    runner.start()
    sweepOnce.enqueue({ value: 'letting the queue drain' })
    await finished.promise
    await runner.stop()

    expect(seen).toEqual(['first', 'letting the queue drain'])
  })

  it('skips a deduped enqueue only while one with the same key is waiting', async () => {
    const finished = deferred()
    const seen: string[] = []
    const visitRoom = makeJob(
      'visitRoom',
      async ({ room, visit }: { room: string; visit: string }) => {
        seen.push(`${room}, ${visit}`)
        if (visit === 'last') finished.resolve()
        if (visit !== 'first') return

        visitRoom.enqueue({ room, visit: 'while the first is running' })
        visitRoom.enqueue({ room, visit: 'while the second waits' })
      },
      { dedupe: ({ room }) => room }
    )
    const runner = makeSchedulerRunner([visitRoom])

    visitRoom.enqueue({ room: 'kitchen', visit: 'first' })
    visitRoom.enqueue({ room: 'kitchen', visit: 'while the first waits' })
    visitRoom.enqueue({ room: 'attic', visit: 'only' })
    visitRoom.enqueue({ room: 'cellar', visit: 'last' })
    runner.start()
    await finished.promise
    await runner.stop()
    runner.start()
    await runner.stop()

    expect(seen).toEqual([
      'kitchen, first',
      'attic, only',
      'cellar, last',
      'kitchen, while the first is running',
    ])
  })

  it('keeps two jobs apart when they are waiting under the same key', async () => {
    const seen: string[] = []
    const keyedByRoom = (jobName: string) =>
      makeJob(
        jobName,
        async (room: string) => {
          seen.push(`${jobName} the ${room}`)
        },
        { dedupe: (room) => room }
      )
    const sweep = keyedByRoom('sweep')
    const paint = keyedByRoom('paint')
    const runner = makeSchedulerRunner([sweep, paint])

    sweep.enqueue('attic')
    paint.enqueue('attic')
    runner.start()
    await vi.waitFor(() => expect(seen).toHaveLength(2))
    await runner.stop()

    expect(seen).toEqual(['sweep the attic', 'paint the attic'])
  })

  it('drops the retry of a deduped job when a newer one is already waiting', async () => {
    vi.useFakeTimers()
    const seen: string[] = []
    const visitRoom = makeJob(
      'visitRoom',
      async ({ visit }: { room: string; visit: string }) => {
        seen.push(visit)
        if (visit === 'failing') throw new Error('Discord said no')
      },
      { dedupe: ({ room }) => room, retryDelayMs: 10 }
    )
    const runner = makeSchedulerRunner([visitRoom])

    runner.start()
    visitRoom.enqueue({ room: 'kitchen', visit: 'failing' })
    await vi.advanceTimersByTimeAsync(5)
    visitRoom.enqueue({ room: 'kitchen', visit: 'while the retry backs off' })
    await vi.advanceTimersByTimeAsync(100)
    await runner.stop()

    expect(seen).toEqual(['failing', 'while the retry backs off'])
  })

  it('still enqueues a job that does not ask to be deduped', async () => {
    const finished = deferred()
    const seen: string[] = []
    const sweepAlways = makeJob(
      'sweepAlways',
      async ({ value }: { value: string }) => {
        seen.push(value)
        if (value === 'second') finished.resolve()
      }
    )
    const runner = makeSchedulerRunner([sweepAlways])

    sweepAlways.enqueue({ value: 'first' })
    sweepAlways.enqueue({ value: 'second' })
    runner.start()
    await finished.promise
    await runner.stop()

    expect(seen).toEqual(['first', 'second'])
  })

  it('stops retrying once the attempt cap is reached', async () => {
    vi.useFakeTimers()
    let attempts = 0
    const failForever = makeJob(
      'failForever',
      async () => {
        attempts += 1
        throw new Error('Discord said no')
      },
      { maxAttempts: 2, retryDelayMs: 1 }
    )
    const runner = makeSchedulerRunner([failForever])

    runner.start()
    failForever.enqueue(undefined)
    await vi.advanceTimersByTimeAsync(60)
    await runner.stop()

    expect(attempts).toBe(2)
  })
})

describe('makeCronJob', () => {
  it('enqueues its work on every interval until the runner stops', async () => {
    vi.useFakeTimers()
    let ticks = 0
    const sweepSomething = makeCronJob('sweepSomething', 5, async () => {
      ticks += 1
    })
    const runner = makeSchedulerRunner([sweepSomething])

    runner.start()
    await vi.advanceTimersByTimeAsync(12)
    const ticksWhileRunning = ticks
    await runner.stop()
    await vi.advanceTimersByTimeAsync(30)

    expect(ticksWhileRunning).toBe(2)
    expect(ticks).toBe(2)
  })
})

describe('makeSchedulerRunner', () => {
  it('refuses to start when two jobs share a name', () => {
    const runner = makeSchedulerRunner([
      makeJob('doTheSameThing', async () => {}),
      makeJob('doTheSameThing', async () => {}),
    ])

    expect(() => runner.start()).toThrow(
      'Two jobs are registered under the same name: doTheSameThing'
    )
  })

  it('leaves no interval timer behind when it stops', async () => {
    vi.useFakeTimers()
    const runner = makeSchedulerRunner([
      makeCronJob('sweepUntilShutdown', 5, async () => {}),
    ])

    runner.start()
    await vi.advanceTimersByTimeAsync(12)
    await runner.stop()

    expect(vi.getTimerCount()).toBe(0)
  })

  it('lets the running job finish before shutdown resolves', async () => {
    const started = deferred()
    let finishedWork = false
    const finishSlowly = makeJob('finishSlowly', async () => {
      started.resolve()
      await new Promise((resolve) => setTimeout(resolve, 20))
      finishedWork = true
    })
    const runner = makeSchedulerRunner([finishSlowly])

    runner.start()
    finishSlowly.enqueue(undefined)
    await started.promise
    await runner.stop()

    expect(finishedWork).toBe(true)
  })
})
