---
"@omnidotdev/mantle-api": minor
---

Workspace API keys now work on GraphQL with five new scopes (`catalog:read`, `channels:read`, `orders:read`, `orders:write`, `partners:read`), each limited to its own workspace and to what its scopes allow. A fulfillment service can use one in place of the all-workspaces service key.
