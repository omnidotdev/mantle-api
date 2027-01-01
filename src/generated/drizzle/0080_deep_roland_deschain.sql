ALTER TABLE "partner_application" DROP CONSTRAINT "partner_application_status_check";--> statement-breakpoint
ALTER TABLE "partner_application" ADD COLUMN "expires_at" timestamp(6) with time zone;--> statement-breakpoint
ALTER TABLE "partner_application" ADD COLUMN "confirmed_at" timestamp(6) with time zone;--> statement-breakpoint
ALTER TABLE "partner_application" ADD COLUMN "invited_email" text;--> statement-breakpoint
ALTER TABLE "partner_application" ADD COLUMN "wanted_code" text;--> statement-breakpoint
ALTER TABLE "partner_application" ADD COLUMN "payout_method" text;--> statement-breakpoint
ALTER TABLE "partner_application" ADD COLUMN "review_notified_at" timestamp(6) with time zone;--> statement-breakpoint
ALTER TABLE "partner_application" ADD CONSTRAINT "partner_application_invite_check" CHECK ("partner_application"."status" <> 'invited' or "partner_application"."expires_at" is not null);--> statement-breakpoint
ALTER TABLE "partner_application" ADD CONSTRAINT "partner_application_wanted_code_check" CHECK ("partner_application"."wanted_code" is null or "partner_application"."wanted_code" ~ '^[A-Z0-9]{2,20}$');--> statement-breakpoint
ALTER TABLE "partner_application" ADD CONSTRAINT "partner_application_payout_method_check" CHECK ("partner_application"."payout_method" is null or length("partner_application"."payout_method") between 1 and 60);--> statement-breakpoint
ALTER TABLE "partner_application" ADD CONSTRAINT "partner_application_status_check" CHECK ("partner_application"."status" in ('invited','new','approved','declined'));