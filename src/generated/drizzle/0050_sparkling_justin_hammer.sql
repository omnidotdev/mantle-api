ALTER TABLE "referral_code" ADD COLUMN "etsy_coupon_off_at" timestamp(6) with time zone;--> statement-breakpoint
ALTER TABLE "referral_code" ADD COLUMN "late_uses" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "referral_code" ADD CONSTRAINT "referral_code_late_uses_check" CHECK (jsonb_typeof("referral_code"."late_uses") = 'object');