import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { tasks } from '../../tests/fixtures/heavy-worker.js'
import { heavyWork, isInHeavyObject, type HeavyNamespace } from '../heavy.js'

const on = (plan: unknown, object: HeavyNamespace | undefined = env.HEAVY_WORK) => heavyWork(tasks, { plan, object })

describe('heavy work', () => {
  it('runs in the object on a free account, and in the Worker on a paid one', async () => {
    expect(await on('free').run('where', null)).toBe(true)
    expect(await on('paid').run('where', null)).toBe(false)
    expect(isInHeavyObject()).toBe(false)
  })

  it.each(['free', 'paid'])('gives the same on %s', async (plan) => {
    expect(await on(plan).run('twice', { bytes: new Uint8Array([1, 2]) })).toEqual(new Uint8Array([2, 4]))
    const page = await on(plan).run('page', new Request('https://example.com/a', { method: 'POST', body: 'hello', headers: { 'cf-connecting-ip': '192.0.2.7' } }))
    expect([page.status, page.headers.getSetCookie(), await page.text()]).toEqual([201, ['a=1', 'b=2'], 'POST /a hello 192.0.2.7'])
    const error = await on(plan).run('fails', null).catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ name: 'SoldOut', message: 'no more of these', code: 'SOLD_OUT', publicError: { code: 'SOLD_OUT', status: 409 } })
  })

  it('goes on in the same place when a heavy task needs another one', async () => {
    expect(await on('free').run('nested', null)).toBe(true)
  })

  it('takes what the request already holds where it needs no other place', async () => {
    expect(await on('paid').run('where', null, () => true)).toBe(true)
    expect(await on('free').run('waits', 0, () => { throw new Error('ran here') })).toBeUndefined()
  })

  it('finishes what a task started, also after the answer was read', async () => {
    const answer = await on('free').run('answersFirst', 200)
    expect((await answer.text()).length).toBe(100_000)
    expect(await on('free').run('isSaved', null)).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(await on('free').run('isSaved', null)).toBe(true)
  })

  it('says so when the object is ended, and never does the work in the Worker instead', async () => {
    await expect(on('free', env.HEAVY_WORK_LOST).run('where', null, () => { throw new Error('ran here') }))
      .rejects.toMatchObject({ name: 'HeavyWorkError', task: 'where', reason: 'cpu', publicError: { status: 503 } })
  })

  it('refuses an account without a plan, and a free one without the object', async () => {
    expect(() => on(undefined)).toThrow('"free" or "paid"')
    await expect(heavyWork(tasks, { plan: 'free', object: undefined }).run('where', null)).rejects.toThrow('binding')
  })

  it('keeps one object warm, and shares the work when a lot comes at once', async () => {
    const asked: string[] = []
    const seen: HeavyNamespace<string> = {
      idFromName: (name) => name,
      get: (name) => ({
        run: async () => {
          asked.push(name)
          await new Promise((resolve) => setTimeout(resolve, 5))
          return { value: null }
        },
      }),
    }
    const work = heavyWork(tasks, { plan: 'free', object: seen, objects: 2 })
    await work.run('where', null)
    await work.run('where', null)
    await Promise.all([1, 2, 3].map(() => work.run('where', null)))
    expect(asked).toEqual(['heavy-0', 'heavy-0', 'heavy-0', 'heavy-1', 'heavy-0'])
  })
})
