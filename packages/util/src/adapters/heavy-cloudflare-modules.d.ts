// What these files use of Cloudflare, and no more. The types of Cloudflare itself replace those of a browser in every file that sees them,
// also in the rest of this package. An app on Workers has them.
interface DurableObjectState {
  readonly id: unknown
}

declare module 'cloudflare:workers' {
  export const env: Cloudflare.Env
  export function waitUntil(promise: Promise<unknown>): void
  export abstract class DurableObject<Env = unknown> {
    protected readonly ctx: DurableObjectState
    protected readonly env: Env
    constructor(ctx: DurableObjectState, env: Env)
  }
}
