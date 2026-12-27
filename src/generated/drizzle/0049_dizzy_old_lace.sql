ALTER TABLE "conversion" DROP CONSTRAINT "conversion_review_reason_check";--> statement-breakpoint
DROP INDEX "commission_conversion_id_idx";--> statement-breakpoint
ALTER TABLE "partner" ADD COLUMN "paused_on" date;--> statement-breakpoint
CREATE UNIQUE INDEX "commission_live_conversion_id_idx" ON "commission" USING btree ("conversion_id") WHERE "commission"."status" <> 'reversed';--> statement-breakpoint
CREATE INDEX "commission_conversion_idx" ON "commission" USING btree ("conversion_id");--> statement-breakpoint
ALTER TABLE "conversion" ADD CONSTRAINT "conversion_review_reason_check" CHECK ("conversion"."review_reason" is null or "conversion"."review_reason" in ('adjusted','cancelled','refunded','self_referral','currency','partner_paused'));