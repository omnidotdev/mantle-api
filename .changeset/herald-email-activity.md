---
"@omnidotdev/mantle-api": minor
---

Read contacts' email activity from Herald. The new `heraldEmailActivity` query returns the email Herald sent the workspace's contacts (from a Mantle audience), newest first, with each email's state, opens, and reply, for one contact or all of them. Mantle keeps no copy; it reads Herald with the workspace's connected Herald key.
