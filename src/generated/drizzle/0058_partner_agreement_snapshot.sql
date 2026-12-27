ALTER TABLE "partner" ADD COLUMN "agreement_text" text;--> statement-breakpoint
ALTER TABLE "partner" ADD COLUMN "agreement_sha256" text;--> statement-breakpoint
ALTER TABLE "partner" ADD COLUMN "agreement_version" text;--> statement-breakpoint
ALTER TABLE "partner" ADD COLUMN "agreement_sent_at" timestamp(6) with time zone;--> statement-breakpoint
ALTER TABLE "partner" ADD COLUMN "onboarding_request_key" text;