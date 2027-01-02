---
"@openprim/auth": minor
---

`createCustomAuth` and `createFirstAdmin` take `deriveBits`, which does the slow part of every password somewhere else, for example in a Durable Object on a free Cloudflare account. `hashPassword` and `verifyPassword` already took it. `deriveBits` is exported, too, so that the other place can run the same. Passwords that are stored already go on working.
