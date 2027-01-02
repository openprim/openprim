/// <reference path="./heavy-cloudflare-modules.d.ts" />
import { DurableObject } from 'cloudflare:workers'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { HeavyTasks } from '../heavy.js'
import { INSIDE, shared, type HeavyObject, type HeavyOutcome, type Thrown } from '../heavy/inside.js'

export type { HeavyObject, HeavyOutcome } from '../heavy/inside.js'

const inside = shared[INSIDE] ??= new AsyncLocalStorage<true>()

function pack(error: unknown): Thrown {
  if (!(error instanceof Error)) return { name: 'Error', message: String(error) }
  // Codes and the like. Only what is plain can cross.
  const details = Object.entries(error).filter(([, value]) => value === null || ['string', 'number', 'boolean'].includes(typeof value))
  const { publicError } = error as { publicError?: { code?: unknown; status?: unknown } | null }
  return {
    ...Object.fromEntries(details), name: error.name, message: error.message,
    ...(publicError ? { publicError: { code: publicError.code, status: publicError.status } } : {}),
  }
}

/**
 * The Durable Object for your heavy tasks: `export class HeavyWork extends heavyObject(tasks) {}`. It stores nothing, and only its binding
 * reaches it: it answers no request from outside.
 */
export function heavyObject<Env = unknown>(tasks: HeavyTasks): new (ctx: DurableObjectState, env: Env) => DurableObject<Env> & HeavyObject {
  return class extends DurableObject<Env> {
    async run(task: string, input: unknown): Promise<HeavyOutcome> {
      const work = Object.hasOwn(tasks, task) ? tasks[task] : undefined
      if (!work) throw new TypeError(`There is no heavy task "${task}".`)
      try {
        return { value: await inside.run(true, () => work(input as never)) }
      } catch (error) {
        return { thrown: pack(error) }
      }
    }
  }
}
