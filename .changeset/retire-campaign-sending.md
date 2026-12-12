---
"@omnidotdev/mantle-api": minor
---

Email campaigns are now read-only history: email is written and sent in Herald. Removed `sendEmailCampaign`, `addEmailCampaignRecipients`, `cancelScheduledEmailCampaign`, the generated create and update mutations for campaigns, the delete for recipients, and the scheduled-send worker. Reply marking (`updateEmailRecipient` on `repliedAt`), `checkCampaignReplies`, deleting a campaign, the Herald connection, and Herald's delivery webhook keep working.
