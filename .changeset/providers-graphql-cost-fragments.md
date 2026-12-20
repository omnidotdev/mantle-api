---
"@omnidotdev/mantle-api": patch
---

The GraphQL query cost check now prices each fragment once, so a request that repeats fragments many times can no longer slow the API down.
