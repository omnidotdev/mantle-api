---
"@omnidotdev/mantle-api": patch
---

Fix lists failing to load: the GraphQL cost limit fell back to 5,000 instead of the intended 1,700,000 when `GRAPHQL_MAX_COMPLEXITY_COST` is unset, so companies, invoices, quotes and campaigns were refused once lists were priced by the rows they read
