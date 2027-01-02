import { waitUntil } from 'cloudflare:workers'
import { heavyObject } from '../../src/adapters/heavy-cloudflare.js'
import { heavyWork, isInHeavyObject, type HeavyNamespace } from '../../src/heavy.js'

declare global {
  namespace Cloudflare {
    interface Env {
      HEAVY_WORK: HeavyNamespace
      HEAVY_WORK_LOST: HeavyNamespace
    }
  }
}

class SoldOut extends Error {
  override readonly name = 'SoldOut'
  readonly code = 'SOLD_OUT'
  get publicError() {
    return { code: this.code, status: 409 }
  }
}

let isSaved = false

export const tasks = {
  where: (_: null) => isInHeavyObject(),
  twice: ({ bytes }: { bytes: Uint8Array }) => bytes.map((byte) => byte * 2),
  page: async (request: Request) => new Response(`${request.method} ${new URL(request.url).pathname} ${await request.text()} ${request.headers.get('cf-connecting-ip')}`, {
    status: 201, headers: [['set-cookie', 'a=1'], ['set-cookie', 'b=2']],
  }),
  fails: (_: null): string => {
    throw new SoldOut('no more of these')
  },
  /** Asks for heavy work while it is heavy work itself. */
  nested: async (_: null): Promise<boolean> => heavyWork(tasks, { plan: 'free', object: undefined }).run('where', null),
  /** A large answer, and work that goes on after it. */
  answersFirst: (ms: number) => {
    isSaved = false
    waitUntil(new Promise<void>((resolve) => setTimeout(resolve, ms)).then(() => { isSaved = true }))
    return new Response('x'.repeat(100_000))
  },
  isSaved: (_: null) => isSaved,
  waits: async (ms: number) => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  },
}

export class HeavyWork extends heavyObject(tasks) {}

/** An object that Cloudflare ends. */
export class LostWork extends heavyObject(tasks) {
  override async run(): Promise<never> {
    throw new Error('Durable Object exceeded its CPU time limit and was reset.')
  }
}

export default {
  fetch: () => new Response(null, { status: 404 }),
}
