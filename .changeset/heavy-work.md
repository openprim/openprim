---
"@openprim/util": minor
---

`@openprim/util/heavy` runs the few tasks that take more processor time than a free Cloudflare account gives a request, such as hashing a password. You write each task once. With `free` it runs in a Durable Object, and with `paid` in the Worker. `askCloudflarePlan` tells your deploy script which plan an account has.
