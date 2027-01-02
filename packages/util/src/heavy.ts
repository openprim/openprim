import { isInHeavyObject, type HeavyOutcome, type Thrown } from './heavy/inside.js'

export { isInHeavyObject } from './heavy/inside.js'

/** The plan of the Cloudflare account. On `free` a request to a Worker has 10 ms of processor time, and one to a Durable Object has 30 s. */
export type CloudflarePlan = 'free' | 'paid'

/** Work that takes more than a few milliseconds of processor time. What goes in and comes out has to be something that a Worker can send to a Durable Object. */
export type HeavyTasks = Readonly<Record<string, (input: never) => unknown>>

/** Why the place for heavy work gave no answer. `cpu`: the task itself took too long. */
export type HeavyWorkReason = 'cpu' | 'memory' | 'overloaded' | 'lost'

/** The Durable Object gave no answer. The task may have run. What a task throws itself arrives as it is, and not as this. */
export class HeavyWorkError extends Error {
  override readonly name = 'HeavyWorkError'
  readonly code = 'HEAVY_WORK_UNAVAILABLE'

  constructor(readonly task: string, readonly reason: HeavyWorkReason, options?: ErrorOptions) {
    super(`heavy work "${task}" gave no answer: ${reason}`, options)
  }

  get publicError() {
    return { code: this.code, status: 503 }
  }
}

/** Also true for the error of another copy of this package. */
export function isHeavyWorkError(error: unknown): error is HeavyWorkError {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'HEAVY_WORK_UNAVAILABLE'
}

/** Reads the setting. Anything but the two words is a mistake, because a wrong guess ends in error 1102 on a free account. */
export function cloudflarePlan(value: unknown): CloudflarePlan {
  if (value === 'free' || value === 'paid') return value
  throw new TypeError(`The plan of the Cloudflare account is "free" or "paid", not ${JSON.stringify(value)}.`)
}

export interface AskPlanOptions {
  readonly accountId: string
  /** The token you deploy with. It may edit Workers scripts. */
  readonly token: string
  readonly fetch?: typeof fetch
}

/** Cloudflare refuses a limit of processor time on the free plan, before it looks at the script. */
const NOT_ON_FREE = 100328
/** What it says about a script that is none. */
const NOT_A_SCRIPT = 10021

/**
 * Asks Cloudflare for the plan of an account. For the script that deploys: a running Worker can't find out. It offers a broken script
 * with a limit that only paid accounts can set, so Cloudflare refuses it on both plans and nothing is stored. The reason tells the plan.
 * Throws when Cloudflare gives another one, for example because the token may not edit scripts.
 */
export async function askCloudflarePlan({ accountId, token, fetch: ask = fetch }: AskPlanOptions): Promise<CloudflarePlan> {
  const body = new FormData()
  body.set('metadata', new Blob([JSON.stringify({ main_module: 'plan.mjs', limits: { cpu_ms: 30_000 } })], { type: 'application/json' }))
  body.set('plan.mjs', new Blob(['this is not a script ('], { type: 'application/javascript+module' }), 'plan.mjs')
  const response = await ask(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/workers/scripts/openprim-plan-check`, {
    method: 'PUT', headers: { authorization: `Bearer ${token}` }, body,
  })
  const answer = (await response.json().catch(() => null)) as { errors?: unknown } | null
  const codes = Array.isArray(answer?.errors) ? answer.errors.map((error: { code?: unknown } | null) => error?.code) : []
  if (codes.includes(NOT_ON_FREE)) return 'free'
  if (codes.includes(NOT_A_SCRIPT)) return 'paid'
  throw new Error(`Cloudflare did not say which plan the account has (HTTP ${response.status}).`)
}

/** The binding of your object, such as `env.HEAVY_WORK`. */
export interface HeavyNamespace<Id = unknown> {
  idFromName(name: string): Id
  get(id: Id): { run(task: string, input: unknown): Promise<unknown> }
}

export interface HeavyWorkOptions<Id = unknown> {
  /** `free` or `paid`, as a variable of your Worker. Anything else throws. */
  readonly plan: unknown
  readonly object: HeavyNamespace<Id> | undefined
  /** So many objects share the work when a lot comes at once. 4 unless you say otherwise. */
  readonly objects?: number
}

export interface HeavyWork<Tasks extends HeavyTasks> {
  /**
   * Runs the task: in this Worker on a paid account, and in the Durable Object on a free one. `here` runs instead of the task where it needs
   * no other place, for work that this request is in the middle of.
   */
  run<Name extends keyof Tasks & string>(
    task: Name, input: Parameters<Tasks[Name]>[0], here?: () => ReturnType<Tasks[Name]>,
  ): Promise<Awaited<ReturnType<Tasks[Name]>>>
}

/** When this Worker gave each object the work that is not back yet. */
const waiting = new WeakMap<object, Set<{ readonly since: number }>[]>()
/** A visitor who leaves can end a request before its work is back. An object has 30 s, so older work counts no more. */
const LONGEST_MS = 30_000

function unpack({ message, ...details }: Thrown): Error {
  return Object.defineProperties(new Error(message), Object.fromEntries(
    Object.entries(details).map(([name, value]) => [name, { value, configurable: true, writable: true, enumerable: name !== 'name' }])))
}

function reasonOf(error: unknown): HeavyWorkReason {
  const { message = '', overloaded } = (error ?? {}) as { message?: string; overloaded?: boolean }
  if (/CPU time limit/i.test(message)) return 'cpu'
  if (/memory limit/i.test(message)) return 'memory'
  return overloaded || /overloaded/i.test(message) ? 'overloaded' : 'lost'
}

/**
 * Runs the few tasks that take more than a few milliseconds of processor time where the account has room for them. Everything else
 * stays in your Worker. Cheap enough to make for each request.
 */
export function heavyWork<const Tasks extends HeavyTasks, Id = unknown>(
  tasks: Tasks, { plan: given, object: namespace, objects = 4 }: HeavyWorkOptions<Id>,
): HeavyWork<Tasks> {
  const plan: CloudflarePlan = cloudflarePlan(given)
  if (!Number.isInteger(objects) || objects < 1) throw new TypeError('heavyWork: objects must be an integer of at least 1')

  async function away(task: string, input: unknown): Promise<unknown> {
    if (!namespace) throw new TypeError('heavyWork: a free account needs the binding of the Durable Object')
    const load = waiting.get(namespace) ?? []
    waiting.set(namespace, load)
    const mine = { since: Date.now() }
    for (let each = 0; each < objects; each += 1) {
      const given = load[each] ??= new Set()
      for (const work of given) if (mine.since - work.since > LONGEST_MS) given.delete(work)
    }
    // The first one that is free: with few visitors one object does it all, and stays warm.
    let chosen = 0
    for (let each = 0; each < objects; each += 1) if (load[each]!.size < load[chosen]!.size) chosen = each
    load[chosen]!.add(mine)
    try {
      const outcome = (await namespace.get(namespace.idFromName(`heavy-${chosen}`)).run(task, input).catch((error: unknown) => {
        throw new HeavyWorkError(task, reasonOf(error), { cause: error })
      })) as HeavyOutcome
      if ('thrown' in outcome) throw unpack(outcome.thrown)
      return outcome.value
    } finally {
      load[chosen]!.delete(mine)
    }
  }

  return {
    async run<Name extends keyof Tasks & string>(task: Name, input: Parameters<Tasks[Name]>[0], here?: () => ReturnType<Tasks[Name]>): Promise<Awaited<ReturnType<Tasks[Name]>>> {
      const isHere = plan === 'paid' || isInHeavyObject()
      return (await (isHere ? (here ? here() : tasks[task]!(input as never)) : away(task, input))) as Awaited<ReturnType<Tasks[Name]>>
    },
  }
}
