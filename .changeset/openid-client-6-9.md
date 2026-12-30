---
"@openprim/auth": patch
---

`/oidc-client` needs `openid-client` 6.9.1 instead of 6.8.8. If your app uses it, update both together: `npm install @openprim/auth openid-client@6.9.1`. Nothing changes in your code.
