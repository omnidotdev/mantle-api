---
"@omnidotdev/mantle-api": patch
---

Hold other Omni products to a workspace's plan limits. Contacts and invoices created on a workspace's behalf by a trusted service (for example, contacts added from Omni Channel) now count against that workspace's `max_contacts` and monthly invoice limits, and are refused with `PLAN_LIMIT_REACHED` once the limit is reached, the same as a member creating them directly.
