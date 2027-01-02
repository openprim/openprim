import { describe, expect, it } from 'vitest'
import { askCloudflarePlan, cloudflarePlan, HeavyWorkError, isHeavyWorkError } from './heavy.js'
import { errorResponse } from './errors.js'

const answers = (body: unknown, status = 200) => async () => Response.json(body, { status })
const ask = (fetch: typeof globalThis.fetch) => askCloudflarePlan({ accountId: 'an-account', token: 'a-token', fetch })

describe('the plan', () => {
  it('is one of two words, and never a guess', () => {
    expect([cloudflarePlan('free'), cloudflarePlan('paid')]).toEqual(['free', 'paid'])
    for (const other of [undefined, '', 'Free', 'production', true]) expect(() => cloudflarePlan(other)).toThrow(TypeError)
  })

  const refuses = (code: number, status = 400) => answers({ success: false, errors: [{ code, message: 'No.' }], result: null }, status)

  it('is told by why Cloudflare refuses a limit that only paid accounts can set', async () => {
    expect(await ask(refuses(100328))).toBe('free')
    expect(await ask(refuses(10021))).toBe('paid')
  })

  it('is asked with a script that Cloudflare can never store', async () => {
    let sent: FormData | undefined
    await ask(async (_url, init) => {
      sent = init?.body as FormData
      return refuses(100328)()
    })
    expect(JSON.parse(await (sent?.get('metadata') as Blob).text())).toMatchObject({ limits: { cpu_ms: 30_000 } })
    const script = await (sent?.get('plan.mjs') as Blob).text()
    expect(() => new Function(script)).toThrow(SyntaxError)
  })

  it('is not made up when Cloudflare says something else', async () => {
    await expect(ask(refuses(10000, 403))).rejects.toThrow('HTTP 403')
    await expect(ask(answers({ success: true, errors: [], result: {} }))).rejects.toThrow('HTTP 200')
    await expect(ask(async () => new Response('<html>', { status: 502 }))).rejects.toThrow('HTTP 502')
  })
})

it('a place without an answer is a 503 for the visitor', () => {
  const error = new HeavyWorkError('page', 'cpu')
  expect(isHeavyWorkError(error) && !isHeavyWorkError(new Error('other'))).toBe(true)
  expect(errorResponse(error, { INTERNAL: 'Please try again.' }, { report: () => {} }).status).toBe(503)
})
