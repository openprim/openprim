# `@openprim/billing`

More on the package page: [openprim.net/packages/billing](https://openprim.net/packages/billing)

## PayPal

A PayPal payment has two steps. The buyer approves it on PayPal's site, then you take the money with `captureOrder`.

```ts
import type { LedgerSeam } from '@openprim/billing'
import { PaypalProvider } from '@openprim/billing/paypal'
import { appendEntry } from '@openprim/ledger'

const ledger = { appendEntry: appendEntry as LedgerSeam['appendEntry'] }
const paypal = new PaypalProvider({
  clientId, clientSecret, webhookId,
  merchantId, // optional: your PayPal account, so you only take money that goes to it
})
```

Here's the whole flow with Drizzle, from the button to the paid order. Your `orders` table needs an `id`, a `total`
(1250 is 12.50), a `currency` and a `status` that says `waiting` until the order is paid. `db` is your `@openprim/db`
database, and `dedupStore` remembers the webhook events you've handled.

```ts
import { and, eq, gt, isNotNull, notInArray, sql, type SQL } from 'drizzle-orm'
import { pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { confirmRefund, confirmSettlement, ingestWebhook, isChargeFailedError } from '@openprim/billing'
import { paypalOrderId } from '@openprim/billing/paypal'

// One row for each time a buyer starts to pay. An order has one open payment at most: one that's waiting, or one that a
// person has to look at, because the money came for an order that had changed or was paid already.
export const payments = pgTable('payments', {
  key: text('key').primaryKey(),
  orderId: text('order_id').notNull().references(() => orders.id),
  paypalId: text('paypal_id').unique(),
  status: text('status').notNull().default('waiting'), // later paid, failed, refunded or review
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [uniqueIndex('one_open_payment').on(table.orderId).where(sql`status IN ('waiting', 'review')`)])

// Only a payment that is waiting, for an order that is waiting, can still be paid.
const findPayments = (where?: SQL) => db
  .select({ key: payments.key, orderId: orders.id, paypalId: payments.paypalId, total: orders.total, currency: orders.currency })
  .from(payments)
  .innerJoin(orders, eq(orders.id, payments.orderId))
  .where(and(eq(payments.status, 'waiting'), eq(orders.status, 'waiting'), where))
type Payment = Awaited<ReturnType<typeof findPayments>>[number]

// 1. The buyer clicks your button. Send them to `clientSecret`, the approval page at PayPal.
async function startPayment(orderId: string) {
  const earlier = await finishOrder(orderId)
  if (earlier && earlier.kind !== 'failed' && earlier.kind !== 'refunded') return earlier

  // Save the payment before PayPal hears of it. After a double click or a lost answer, this finds the same row again.
  await db.insert(payments).values({ key: crypto.randomUUID(), orderId }).onConflictDoNothing()
  const [payment] = await findPayments(eq(orders.id, orderId))
  if (!payment) throw new Error('This order is not waiting for a payment')
  const result = await paypal.charge({
    chargeKey: payment.key,
    amount: payment.total,
    currency: payment.currency,
    paypal: {
      returnUrl: `https://shop.example/paypal/return?order=${orderId}`,
      cancelUrl: 'https://shop.example/cart',
    },
  })
  if (result.kind !== 'requires_client_action') throw new Error('PayPal returned no approval page')
  await db.update(payments).set({ paypalId: result.providerRef }).where(eq(payments.key, payment.key))
  return result
}

// 2. PayPal sends the buyer back to `returnUrl`. Take the money and show them the result.
async function finishOrder(orderId: string) {
  const [payment] = await findPayments(and(eq(orders.id, orderId), isNotNull(payments.paypalId)))
  return payment ? finishPayment(payment) : null
}

// 3. The webhook does the same when the buyer closes the tab, or when PayPal completes the payment later.
const paypalWebhook = (request: Request) => ingestWebhook(request, {
  provider: paypal, dedupStore, ledger, db,
  dispatch: async (event) => {
    const paypalId = paypalOrderId(event)
    if (!paypalId) return
    const [payment] = await findPayments(eq(payments.paypalId, paypalId))
    if (payment) return void (await finishPayment(payment))
    const [open] = await db.select().from(payments).where(and(eq(payments.paypalId, paypalId), eq(payments.status, 'waiting')))
    if (open) console.error(`Look at payment ${open.key}: its order doesn't wait for money any more`)
  },
})

// 4. Run this every few minutes. It finishes what a crash or a lost answer left open, one payment at a time.
async function finishOpenPayments() {
  const monthAgo = new Date(Date.now() - 30 * 24 * 60 * 60_000)
  for (const payment of await findPayments(and(isNotNull(payments.paypalId), gt(payments.createdAt, monthAgo)))) {
    await finishPayment(payment).catch((error: unknown) => console.error(`Payment ${payment.key} is still open`, error))
  }
}

async function finishPayment({ key, orderId, paypalId, total, currency }: Payment) {
  const result = await paypal
    .captureOrder({ chargeKey: key, providerRef: paypalId!, amount: total, currency })
    .catch((error: unknown) => {
      if (isChargeFailedError(error)) return { kind: 'failed' as const }
      throw error
    })
  if (result.kind === 'pending' || result.kind === 'requires_client_action') return result

  // All of this is saved or none of it. After a crash the order still waits, and the timer comes back to it.
  await db.transaction(async (tx) => {
    if (result.kind !== 'settled') {
      await tx.update(payments).set({ status: result.kind }).where(and(eq(payments.key, key), eq(payments.status, 'waiting')))
      return
    }
    const [news] = await tx.update(payments).set({ status: 'paid' })
      .where(and(eq(payments.key, key), notInArray(payments.status, ['paid', 'review']))).returning()
    if (!news) return
    await confirmSettlement(key, result, { ledger, db: tx })
    if (result.refundedAmount) {
      await confirmRefund(`refund:${key}`, { chargeKey: key, amount: result.refundedAmount, currency }, { ledger, db: tx })
    }
    const [paid] = await tx.update(orders).set({ status: 'paid' })
      .where(and(eq(orders.id, orderId), eq(orders.status, 'waiting'), eq(orders.total, total))).returning()
    if (!paid) await tx.update(payments).set({ status: 'review' }).where(eq(payments.key, key))
  })
  return result
}
```

`captureOrder` compares the amount and currency with your order before it takes the money, and again before it reports
`settled`. Call it as often as you like, from all these places at once. PayPal takes the money once, and every call returns
that same payment:

- `settled`: the money is yours, in the amount and currency you asked for. Keep `providerRef`, it's the
  `providerChargeId` for a refund. If you've refunded a part in PayPal's dashboard already, `refundedAmount` says how much.
- `refunded`: the buyer paid and got everything back, so the order isn't paid.
- `requires_client_action`: the buyer hasn't approved yet, or has to pick another way to pay. Send them to `clientSecret`.
- `pending`: PayPal is still checking the payment. The webhook tells you when it's done.

It throws an error that `isChargeFailedError` recognizes when this payment can't succeed any more and no money was taken.
The next click starts a new one with a new key. It throws other errors as they are, and the payment stays open.

Before you cancel an order or take the money in another way, call `finishOrder`. Go ahead unless it returns `settled` or
`pending`.

Subscribe your webhook to these events at PayPal. `paypalOrderId` finds the order in all of them:

| Event | What it means |
| --- | --- |
| `CHECKOUT.ORDER.APPROVED` | The buyer approved. You have three hours to take the money, unless your PayPal account says otherwise. |
| `PAYMENT.CAPTURE.COMPLETED` | PayPal took the money. `captureOrder` compares amount and currency before you mark the order paid. |
| `PAYMENT.CAPTURE.DENIED` | PayPal refused a payment it was checking. |
| `CHECKOUT.PAYMENT-APPROVAL.REVERSED` | The approval ran out. |

## Morning

Call `getProvider('morning', { apiUser, apiPass, webhookSecret, baseUrl })`; the core factory
registers the built-in adapter. Production uses
`https://api.greeninvoice.co.il/api/v1`; sandbox uses
`https://sandbox.d.greeninvoice.co.il/api/v1`.

Pass host URLs through `request.morning.successUrl`, `failureUrl`, and `notifyUrl`.
On `requires_redirect`, navigate the buyer to `redirectUrl`; do not mark the order paid.
Configure Morning's `payment/received` webhook to reach the host endpoint, preserving the
raw body and all `x-webhook-*` headers. Feed it through `ingestWebhook`; the authenticated
settlement webhook recovers `chargeKey` and is the only path that confirms settlement.
Pass `settlementPreflight` to `ingestWebhook` and return `'reject'` when `event.amount` or
`event.currency` differs from your order. It runs before anything is booked.
Morning creates the paid document automatically, so `emitsInvoiceOnCharge` is `true`.

Morning has no documented refund API. Catch `isUnsupportedOperation(error)` and show a
refund-unavailable/manual-support state; never report a successful reversal.

### Observe an original Stripe payment without creating one

`readOriginalStripeCharge(stripeClient, {chargeKey, providerRef, amountMinor, currency, livemode})`
on `/stripe` retrieves the original known PaymentIntent, or performs one bounded exact-key
search and then retrieves the unique candidate. All tuple inputs must come from the host's
original server-owned payment source. It returns `not_observed` or validated provider facts;
missing or ambiguous observations never authorize another create. API failures are typed
redacted errors. The operation invokes no Stripe mutation.

`createdAt` is the provider object's creation timestamp, not payment settlement time. The
host must use its separately verified settlement evidence. `clientSecret` appears only for
actionable original intents; handle it as sensitive buyer-only confirmation data, never log
it, put it in a URL or save it in public evidence. Offline SDK tests do not establish live
provider readiness or configured sandbox acceptance.

### Stripe platform-charge refund routing

For a platform PaymentIntent with separately reviewed beneficiary payouts, construct the
existing Stripe adapter with `refundRouting: 'platform'`. Refund submission omits Connect
transfer and application-fee reversal flags. Omission or `'legacy-connect'` preserves the
legacy request exactly. The captured configuration cannot be changed by a refund body or
later object mutation. Platform mode rejects a charge-time Connect extension and a Connect
authorizer configuration before any provider call. It never routes beneficiary payouts.

The existing immediate refund result retains its provider-event identity. Modern reviewed
refunds reconcile using their original `refundKey` against `platformRefundKey` metadata and
the exact original amount/currency/PaymentIntent; a lookup never resubmits the refund.
