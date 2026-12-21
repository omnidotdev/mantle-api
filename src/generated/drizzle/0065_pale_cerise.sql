CREATE TABLE "referral" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"partner_id" uuid,
	"referral_code_id" uuid,
	"code" text NOT NULL,
	"email_sha256" text,
	"referred_at" timestamp(6) with time zone NOT NULL,
	"first_paid_at" timestamp(6) with time zone,
	"uncredited_reason" text,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	"updated_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "referral_code_check" CHECK ("referral"."code" ~ '^[a-z0-9-]{2,40}$'),
	CONSTRAINT "referral_email_sha256_check" CHECK ("referral"."email_sha256" is null or "referral"."email_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "referral_uncredited_reason_check" CHECK ("referral"."uncredited_reason" is null or "referral"."uncredited_reason" in ('self_referral','code_inactive','partner_paused','partner_inactive'))
);
--> statement-breakpoint
ALTER TABLE "conversion" DROP CONSTRAINT "conversion_channel_check";--> statement-breakpoint
ALTER TABLE "conversion" DROP CONSTRAINT "conversion_source_check";--> statement-breakpoint
ALTER TABLE "conversion" DROP CONSTRAINT "conversion_attribution_check";--> statement-breakpoint
ALTER TABLE "partner_program" ADD COLUMN "recurring_months" integer;--> statement-breakpoint
ALTER TABLE "partner_program" ADD COLUMN "link_site" text;--> statement-breakpoint
ALTER TABLE "referral" ADD CONSTRAINT "referral_partner_id_partner_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partner"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "referral" ADD CONSTRAINT "referral_referral_code_id_referral_code_id_fk" FOREIGN KEY ("referral_code_id") REFERENCES "public"."referral_code"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "referral_id_index" ON "referral" USING btree ("id");--> statement-breakpoint
CREATE UNIQUE INDEX "referral_organization_user_idx" ON "referral" USING btree ("organization_id","user_id");--> statement-breakpoint
CREATE INDEX "referral_partner_id_idx" ON "referral" USING btree ("partner_id");--> statement-breakpoint
CREATE INDEX "referral_referral_code_id_idx" ON "referral" USING btree ("referral_code_id");--> statement-breakpoint
ALTER TABLE "conversion" ADD CONSTRAINT "conversion_channel_check" CHECK ("conversion"."channel" in ('etsy','omni'));--> statement-breakpoint
ALTER TABLE "conversion" ADD CONSTRAINT "conversion_source_check" CHECK ("conversion"."source" in ('csv','event'));--> statement-breakpoint
ALTER TABLE "conversion" ADD CONSTRAINT "conversion_attribution_check" CHECK ("conversion"."attribution" in ('code','link'));--> statement-breakpoint
ALTER TABLE "partner_program" ADD CONSTRAINT "partner_program_recurring_months_check" CHECK ("partner_program"."recurring_months" is null or "partner_program"."recurring_months" between 1 and 120);--> statement-breakpoint
ALTER TABLE "partner_program" ADD CONSTRAINT "partner_program_link_site_check" CHECK ("partner_program"."link_site" is null or "partner_program"."link_site" ~ '^https://[a-z0-9.-]+[a-z0-9]$');