---
"@openprim/db": minor
---

`/pglite` needs `@electric-sql/pglite` 0.6.3 or a later 0.6, which runs Postgres 19 instead of 18: `npm install @openprim/db @electric-sql/pglite@^0.6.3`.

**A database that PGlite 0.5 saved in a `dataDir` does not open anymore.** To keep it, write it to a file with `pgDump` from `@electric-sql/pglite-tools` 0.4 before you update, and run that file with `db.$client.exec` in a new `dataDir` afterwards. A database in memory, as in most tests, needs nothing, and neither do the other clients.
