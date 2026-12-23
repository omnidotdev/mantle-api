ALTER TABLE "conversion" DROP CONSTRAINT "conversion_channel_check";--> statement-breakpoint
ALTER TABLE "referral_code" DROP CONSTRAINT "referral_code_channel_check";--> statement-breakpoint
ALTER TABLE "partner_program" ADD COLUMN "halo_store_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "partner_program_organization_halo_store_idx" ON "partner_program" USING btree ("organization_id","halo_store_id");--> statement-breakpoint
ALTER TABLE "conversion" ADD CONSTRAINT "conversion_channel_check" CHECK ("conversion"."channel" in ('etsy','omni','halo'));--> statement-breakpoint
ALTER TABLE "referral_code" ADD CONSTRAINT "referral_code_channel_check" CHECK ("referral_code"."channel" in ('etsy','halo'));