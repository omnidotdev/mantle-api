---
"@omnidotdev/mantle-api": minor
---

Removed Mantle's own reply and delivery tracking now that Herald owns message events: the reply mailbox poller, `connectReplyMailbox`, `checkCampaignReplies`, `emailSending.replyTracking`, and the per-workspace Herald delivery webhook. Connecting Herald no longer registers a webhook. Past campaign results are unchanged and replies can still be marked by hand.
