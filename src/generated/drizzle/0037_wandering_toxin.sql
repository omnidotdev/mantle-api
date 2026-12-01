ALTER TABLE "email_campaign" DROP CONSTRAINT "email_campaign_status_check";--> statement-breakpoint
ALTER TABLE "email_campaign" ADD COLUMN "scheduled_at" timestamp(6) with time zone;--> statement-breakpoint
ALTER TABLE "email_campaign" ADD CONSTRAINT "email_campaign_status_check" CHECK ("email_campaign"."status" in ('draft', 'scheduled', 'sending', 'sent'));