// The PayPal example of the README. The tests run it, and readme-example.test.ts keeps the two the same.
import { integer } from 'drizzle-orm/pg-core'
import type { TransactionalDatabase } from '@openprim/db'
import type { LedgerSchema } from '@openprim/ledger'
import type { DedupStore, LedgerSeam } from '../index.js'
import type { PaypalProvider } from './index.js'
// README
import { and, eq, gt, isNotNull, sql, type SQL } from 'drizzle-orm'
import { pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { confirmSettlement, ingestWebhook, isChargeFailedError } from '../index.js'
import { paypalOrderId } from './index.js'
// README end

/** Every shop has a table like this. */
export const orders = pgTable('orders', {
  id: text('id').primaryKey(),
  total: integer('total').notNull(),
  currency: text('currency').notNull(),
  status: text('status').notNull().default('waiting'),
})

// README
// One row for each time a buyer starts to pay. An order has one waiting payment at most.
export const payments = pgTable('payments', {
  key: text('key').primaryKey(),
  orderId: text('order_id').notNull().references(() => orders.id),
  paypalId: text('paypal_id').unique(),
  status: text('status').notNull().default('waiting'), // later paid, failed or refunded
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [uniqueIndex('one_waiting_payment').on(table.orderId).where(sql`status = 'waiting'`)])
// README end

export type ShopSetup = {
  db: TransactionalDatabase<LedgerSchema>
  ledger: LedgerSeam
  paypal: PaypalProvider
  dedupStore: DedupStore
}

export function paypalShop({ db, ledger, paypal, dedupStore }: ShopSetup) {
  // README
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
      const [payment] = paypalId ? await findPayments(eq(payments.paypalId, paypalId)) : []
      if (payment) await finishPayment(payment)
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
      await confirmSettlement(key, result, { ledger, db: tx })
      await tx.update(payments).set({ status: 'paid' }).where(eq(payments.key, key))
      await tx.update(orders).set({ status: 'paid' })
        .where(and(eq(orders.id, orderId), eq(orders.status, 'waiting'), eq(orders.total, total)))
    })
    return result
  }
  // README end

  return { startPayment, finishOrder, paypalWebhook, finishOpenPayments }
}
