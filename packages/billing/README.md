# `@openprim/billing`

More on the package page: [openprim.net/packages/billing](https://openprim.net/packages/billing)

## PayPal

A PayPal payment has two steps. The buyer approves it on PayPal's site, then you take the money with `captureOrder`.

```ts
import { ingestWebhook, isChargeFailedError, reconcileCharge, settleCharge } from '@openprim/billing'
import { paypalOrderId, PaypalProvider } from '@openprim/billing/paypal'

const paypal = new PaypalProvider({ clientId, clientSecret, webhookId })

// 1. The buyer clicks "Pay with PayPal". Send them to the address this returns.
export async function startPayment(order: Order) {
  const charge = {
    chargeKey: order.id,
    amount: order.total, // 1250 is 12.50
    currency: order.currency,
    paypal: {
      returnUrl: `https://shop.example/paypal/return?order=${order.id}`,
      cancelUrl: 'https://shop.example/cart',
    },
  }
  const result = await settleCharge(charge, { provider: paypal, intentStore, ledger, db })
  if (result.kind !== 'requires_client_action') throw new Error('PayPal gave no approval page')
  await orders.savePaypalId(order.id, result.providerRef)
  return result.clientSecret
}

// 2. PayPal sends the buyer back to returnUrl. Take the money, book it and mark the order paid.
export async function finishPayment(order: Order) {
  const result = await paypal.captureOrder({
    chargeKey: order.id,
    providerRef: order.paypalId, // the ID you saved in step 1
    amount: order.total,
    currency: order.currency,
  }).catch((error: unknown) => {
    if (isChargeFailedError(error)) return { kind: 'failed' as const }
    throw error
  })
  // Both updates change only an order that still waits for its payment.
  if (result.kind === 'failed') {
    await sql`UPDATE orders SET status = 'failed' WHERE id = ${order.id} AND status = 'waiting'`
  }
  if (result.kind === 'settled') {
    await reconcileCharge(order.id, {
      intentStore, ledger, db,
      resolveChargeOutcome: async () => ({ ...result, settled: true }),
    })
    await sql`UPDATE orders SET status = 'paid' WHERE id = ${order.id} AND status = 'waiting'`
  }
  return result
}

// 3. The webhook finishes the payment when the buyer closes the tab, or when PayPal completes it later.
export function paypalWebhook(request: Request) {
  return ingestWebhook(request, {
    provider: paypal, dedupStore, ledger, db,
    dispatch: async (event) => {
      const paypalId = paypalOrderId(event)
      const order = paypalId && (await orders.findByPaypalId(paypalId))
      if (order) await finishPayment(order)
    },
  })
}

// 4. Run this every few minutes. It finishes payments that lost their answer on the way.
export async function finishOpenPayments() {
  for (const { chargeKey } of await intentStore.listUnsettledIntents(15 * 60_000)) {
    await finishPayment(await orders.find(chargeKey))
  }
}
```

`captureOrder` compares the amount and currency with your order before it takes the money, and again before it reports
`settled`. You can call it as often as you like, from all three places at once. PayPal takes the money once, and every call
returns that same payment. It returns one of these:

- `settled`: the money is yours, in the amount and currency you asked for. Keep `providerRef`, it's the
  `providerChargeId` for a refund. A payment stays `settled` after a refund, so mark an order paid only while it's still
  waiting for its payment.
- `requires_client_action`: the buyer hasn't approved yet, or has to pick another way to pay. Send them to `clientSecret`.
- `pending`: PayPal is still checking the payment. The webhook tells you when it's done.

When a buyer cancels and clicks your button again, call `finishPayment`. It returns the same approval page as `clientSecret`.

When PayPal declines the payment for good, it throws an error that `isChargeFailedError` recognizes.

Subscribe your webhook to these events at PayPal:

| Event | What to do |
| --- | --- |
| `CHECKOUT.ORDER.APPROVED` | Call `captureOrder`. You have three hours unless your PayPal account says otherwise. |
| `PAYMENT.CAPTURE.COMPLETED` | Call `captureOrder`. Mark the order paid when it returns `settled`, because it compares amount and currency. |
| `PAYMENT.CAPTURE.DENIED` | Call `captureOrder`. It throws the error that `isChargeFailedError` recognizes. |
| `CHECKOUT.PAYMENT-APPROVAL.REVERSED` | The approval ran out, so start a new payment. |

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
