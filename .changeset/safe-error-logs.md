---
"@omnidotdev/mantle-api": patch
---

Server logs and traces no longer record an API key's hash, a connected Herald API key, or customer details when a database query fails. Failures are recorded by the database's own error, without the query's parameters.
