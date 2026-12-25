---
"@openprim/auth": patch
---

Needs `better-auth` 1.7.32 or later and `@better-auth/oauth-provider` 1.7.32. Older versions let an attacker sign in as another user through OAuth state or the OAuth proxy, and claim a phone number that nobody verified.
