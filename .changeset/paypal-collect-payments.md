---
"@openprim/billing": minor
---

Take the money of a one-time PayPal payment. Until now `charge` created the order and the buyer approved it, but nothing collected it.

- `PaypalProvider.captureOrder({ chargeKey, providerRef, amount, currency })` collects an order the buyer approved. Call it on your return page and on the `CHECKOUT.ORDER.APPROVED` webhook. The README has a complete example.
- `charge` accepts `paypal: { returnUrl, cancelUrl }`, so PayPal can send the buyer back to your site.
- `parseWebhook` reports `PAYMENT.CAPTURE.COMPLETED` as a `settlement` when the order came from `charge`, and `ingestWebhook` books it. It was an `other` event before. If you call PayPal's capture yourself today, remove your own handling of this event.
- `ChargeFailedError` and `isChargeFailedError` tell you that PayPal declined a payment for good.
