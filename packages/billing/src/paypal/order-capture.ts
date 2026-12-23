import { ChargeFailedError, InvalidRequestError, type ChargeRequest, type ChargeResult } from '../index.js'
import type { PaypalClient } from './client.js'
import {
  assertPositiveMinorUnits,
  extractApproveUrl,
  parsePositivePaypalMoney,
  PaypalApiError,
  type PaypalCaptureRecord,
  type PaypalOrder,
  PaypalPayloadError,
} from './types.js'

/** The charge to collect: what was passed to `charge`, and the order ID it returned as `providerRef`. */
export type PaypalCaptureRequest = Pick<ChargeRequest, 'chargeKey' | 'amount' | 'currency'> & { providerRef: string }

export type PaypalCaptureResult =
  | Extract<ChargeResult, { kind: 'settled' | 'requires_client_action' }>
  /** PayPal holds the payment, or its answer was lost. Ask again later with the same request. */
  | { kind: 'pending'; chargeKey: string; providerRef: string }

const ORDER_ID = /^[A-Z0-9]{1,36}$/
/** A refunded payment was settled first. Its refund is an entry of its own. */
const TOOK_MONEY = new Set(['COMPLETED', 'PARTIALLY_REFUNDED', 'REFUNDED'])
const TOOK_NOTHING = new Set(['DECLINED', 'FAILED'])
/** The buyer can still pay this order, after another visit to PayPal. */
const BUYER_MUST_ACT = new Set([
  'ORDER_NOT_APPROVED',
  'PAYER_ACTION_REQUIRED',
  'INSTRUMENT_DECLINED',
  'REDIRECT_PAYER_FOR_ALTERNATE_FUNDING',
])

export async function captureApprovedOrder(
  client: PaypalClient,
  request: PaypalCaptureRequest,
): Promise<PaypalCaptureResult> {
  const asked = {
    chargeKey: request.chargeKey,
    providerRef: request.providerRef,
    amount: request.amount,
    currency: request.currency.toUpperCase(),
  }
  assertPositiveMinorUnits(asked.amount, 'capture amount')
  if (!ORDER_ID.test(asked.providerRef)) {
    throw new InvalidRequestError('providerRef must be a PayPal order ID', { field: 'providerRef' })
  }

  // Read first. The order ID may come from the return address, where a buyer can put the ID of a cheaper order.
  const order = await client.getOrder(asked.providerRef)
  assertAskedOrder(order, asked)
  const known = readCaptures(order, asked)
  if (known) return known
  if (order.status === 'VOIDED') {
    throw new ChargeFailedError({ chargeKey: asked.chargeKey, providerRef: asked.providerRef, status: order.status })
  }
  if (order.status === 'COMPLETED') return pending(asked)
  if (order.status !== 'APPROVED') {
    const approvalUrl = extractApproveUrl(order)
    if (!approvalUrl) throw new PaypalPayloadError(`PayPal order ${asked.providerRef} is not approved and has no approval link`)
    return askBuyer(asked, approvalUrl)
  }

  let captured: PaypalOrder | null
  try {
    captured = await client.captureOrder(asked.providerRef, asked.chargeKey)
  } catch (error) {
    const issues = issuesOf(error)
    if (issues.some((issue) => BUYER_MUST_ACT.has(issue))) {
      const approvalUrl = extractApproveUrl((error as PaypalApiError).body as PaypalOrder)
      if (approvalUrl) return askBuyer(asked, approvalUrl)
    }
    if (isRefusal(error) && !issues.includes('ORDER_ALREADY_CAPTURED')) throw error
    // The money may have moved, so only the order can tell.
    return readAgain(client, asked)
  }
  return readCaptures(captured, asked) ?? readAgain(client, asked)
}

async function readAgain(client: PaypalClient, asked: PaypalCaptureRequest): Promise<PaypalCaptureResult> {
  let order: PaypalOrder
  try {
    order = await client.getOrder(asked.providerRef)
  } catch {
    return pending(asked)
  }
  return readCaptures(order, asked) ?? pending(asked)
}

/** `charge` puts one purchase unit in an order and names it after the charge. */
function assertAskedOrder(order: PaypalOrder, asked: PaypalCaptureRequest): void {
  const [unit, ...others] = order.purchase_units ?? []
  if (order.id !== asked.providerRef || !unit || others.length > 0 || unit.custom_id !== asked.chargeKey) {
    throw new PaypalPayloadError(`PayPal order ${asked.providerRef} was not made for charge "${asked.chargeKey}"`)
  }
  const { amountMinor, currency } = parsePositivePaypalMoney(unit.amount)
  if (amountMinor !== BigInt(asked.amount) || currency !== asked.currency) {
    throw new PaypalPayloadError(
      `PayPal order ${asked.providerRef} is for ${amountMinor} ${currency}, charge "${asked.chargeKey}" for ${asked.amount} ${asked.currency}`,
    )
  }
}

/** What the captures of the order say, or null when it has none. */
function readCaptures(order: PaypalOrder | null, asked: PaypalCaptureRequest): PaypalCaptureResult | null {
  const captures = (order?.purchase_units ?? []).flatMap((unit) => unit.payments?.captures ?? [])
  const paid = captures.find((capture) => TOOK_MONEY.has(capture.status ?? ''))
  if (paid) return settle(paid, asked)
  const [first] = captures
  if (!first) return null
  if (captures.every((capture) => TOOK_NOTHING.has(capture.status ?? ''))) {
    throw new ChargeFailedError({
      chargeKey: asked.chargeKey,
      providerRef: first.id ?? asked.providerRef,
      status: first.status ?? '',
    })
  }
  // PENDING, or a status added later: the money may still come.
  return pending(asked)
}

function settle(capture: PaypalCaptureRecord, asked: PaypalCaptureRequest): PaypalCaptureResult {
  const captureId = capture.id?.trim()
  if (!captureId || !capture.amount) return pending(asked)
  const { amountMinor, currency } = parsePositivePaypalMoney(capture.amount)
  if (amountMinor !== BigInt(asked.amount) || currency !== asked.currency) {
    throw new PaypalPayloadError(
      `PayPal took ${amountMinor} ${currency} in capture ${captureId}, charge "${asked.chargeKey}" is for ${asked.amount} ${asked.currency}`,
    )
  }
  return { kind: 'settled', chargeKey: asked.chargeKey, providerRef: captureId, amount: asked.amount, currency }
}

function pending({ chargeKey, providerRef }: PaypalCaptureRequest): PaypalCaptureResult {
  return { kind: 'pending', chargeKey, providerRef }
}

function askBuyer({ chargeKey, providerRef }: PaypalCaptureRequest, approvalUrl: string): PaypalCaptureResult {
  return { kind: 'requires_client_action', chargeKey, providerRef, clientSecret: approvalUrl }
}

function issuesOf(error: unknown): string[] {
  if (!(error instanceof PaypalApiError)) return []
  const details = (error.body as { details?: unknown } | null)?.details
  return Array.isArray(details) ? details.map((detail: { issue?: unknown } | null) => String(detail?.issue)) : []
}

/** PayPal refused the request and did nothing. 408 and 409 leave open what another request does. */
function isRefusal(error: unknown): boolean {
  return error instanceof PaypalApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 409
}
