---
"@omnidotdev/mantle-api": minor
---

Contacts can record who referred them. A person's `referredBy` points at another contact in the same workspace, and `peopleByReferredById` lists the contacts they brought in. Deleting the referrer keeps the referred contact and clears the link, and a contact cannot refer themselves.
