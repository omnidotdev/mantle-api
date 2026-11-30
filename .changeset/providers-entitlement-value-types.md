---
"@omnidotdev/mantle-api": patch
---

Plan limits are read correctly whatever form the billing service sends them in, and a plan limit of zero is enforced instead of falling back to the plan's default.
