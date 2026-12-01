---
"@omnidotdev/mantle-api": minor
---

Workspace API keys let another service read a workspace's people live instead of copying them. Owners and admins create a key (shown once) and can revoke it; any member sees the workspace's keys, never their secrets. `GET /v1/people` returns the key's workspace's people, optionally narrowed by a saved view, paged, and filtered to people with an email, email consent, or outside the team. Saved view filters now also run on the server, matching the people list exactly. Needs `API_KEY_PEPPER`; without it API keys stay disabled
