---
"@openprim/ai": minor
---

`withRetry` / `callWithRetry` try a passing failure again (`unavailable`, `network`, `timeout`; `quota` and `rate_limit` when the provider asked for a short wait) within one budget. Before every try, the first included, the cancel (`RetryPolicy.signal`, or the request's `signal` through `withRetry`) and the time left are checked: no call starts once the caller has cancelled or less than `minAttemptMs` is left, so a zero budget makes no call. The wait between tries is cancellable and is checked again after it ends. Google failures carry `retryAfterMs`, the wait Google asked for.
