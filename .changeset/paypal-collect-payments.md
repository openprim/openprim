---
"@openprim/billing": minor
---

Take the money of a one-time PayPal payment. Until now `charge` created the order and the buyer approved it, but nothing collected it.

- `PaypalProvider.captureOrder({ chargeKey, providerRef, amount, currency })` collects an order the buyer approved. It compares the amount and currency with what you asked for. Call it on your return page and from your webhook. The README has a complete example.
- `paypalOrderId(event)` gives you the PayPal order a webhook event is about, so you can find your own order and call `captureOrder`.
- `charge` accepts `paypal: { returnUrl, cancelUrl }`, so PayPal can send the buyer back to your site.
- `ChargeFailedError` and `isChargeFailedError` tell you that PayPal declined a payment for good.
