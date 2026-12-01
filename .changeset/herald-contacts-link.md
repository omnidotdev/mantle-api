---
"@omnidotdev/mantle-api": minor
---

Connecting Herald now makes the workspace's contacts available to Herald audiences, read live from Mantle instead of copied. Mantle gives Herald its own read-only key, replacing (and revoking) it on every reconnect. Email sending status reports whether contacts are linked, and owners and admins can retry linking without entering the Herald key again. A new `GET /v1/views` lists the workspace's saved people views for API keys that read people
