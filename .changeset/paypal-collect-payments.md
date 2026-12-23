---
"@openprim/billing": minor
---

Take the money of a one-time PayPal payment. Until now `charge` created the order and the buyer approved it, but nothing collected it.

- `PaypalProvider.captureOrder({ chargeKey, providerRef, amount, currency })` collects an order the buyer approved. It compares the amount and currency with what you asked for, and tells you when the payment was refunded. The README has a complete example, from the button to the paid order.
- `paypalOrderId(event)` gives you the PayPal order a webhook event is about, so you can find your own payment and call `captureOrder`.
- `charge` accepts `paypal: { returnUrl, cancelUrl }`, so PayPal can send the buyer back to your site.
- `merchantId` in the PayPal credentials makes `captureOrder` take money only for your own account.
- `ChargeFailedError` and `isChargeFailedError` tell you that no money was taken and this payment can't succeed any more.
