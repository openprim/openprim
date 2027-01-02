/** An error as it crosses from the object. Of one that is thrown there, only the message would arrive. */
export type Thrown = { readonly name: string; readonly message: string; readonly [detail: string]: unknown }
export type HeavyOutcome = { readonly value: unknown } | { readonly thrown: Thrown }

/** What `heavyWork` asks of the object. */
export interface HeavyObject {
  run(task: string, input: unknown): Promise<HeavyOutcome>
}

/*
 * Whether this code runs inside of the object already. A Worker and its objects can share one process, so a plain variable would say the
 * wrong thing to one of them. The object puts its storage here, by name, because a bundle can hold this file twice.
 */
export const INSIDE: unique symbol = Symbol.for('@openprim/util/heavy/inside')
export const shared = globalThis as { [INSIDE]?: { getStore(): true | undefined; run<T>(inside: true, work: () => T): T } }

/** Whether this code runs as heavy work in the Durable Object. */
export const isInHeavyObject = (): boolean => shared[INSIDE]?.getStore() === true
