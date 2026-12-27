ALTER TABLE "partner" DROP CONSTRAINT "partner_dates_check";--> statement-breakpoint
ALTER TABLE "commission_rule" DROP CONSTRAINT "commission_rule_one_of_check";--> statement-breakpoint
DROP INDEX "commission_rule_program_default_idx";--> statement-breakpoint
DROP INDEX "commission_rule_partner_idx";--> statement-breakpoint
ALTER TABLE "partner" ADD COLUMN "pause_reason" text;--> statement-breakpoint
ALTER TABLE "commission_rule" ADD COLUMN "effective_on" date;--> statement-breakpoint
ALTER TABLE "payout" ADD COLUMN "statement_sent_at" timestamp(6) with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "commission_rule_program_default_idx" ON "commission_rule" USING btree ("program_id",coalesce("effective_on", ("created_at" at time zone 'UTC')::date)) WHERE "commission_rule"."partner_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "commission_rule_partner_idx" ON "commission_rule" USING btree ("partner_id",coalesce("effective_on", ("created_at" at time zone 'UTC')::date)) WHERE "commission_rule"."partner_id" is not null;--> statement-breakpoint
ALTER TABLE "partner" ADD CONSTRAINT "partner_pause_reason_check" CHECK ("partner"."status" <> 'paused' or length(trim(coalesce("partner"."pause_reason", ''))) > 0);--> statement-breakpoint
ALTER TABLE "partner" ADD CONSTRAINT "partner_dates_check" CHECK ("partner"."ended_on" is null or "partner"."ended_on" >= "partner"."started_on");--> statement-breakpoint
ALTER TABLE "commission_rule" ADD CONSTRAINT "commission_rule_one_of_check" CHECK (("commission_rule"."rate" is null) <> ("commission_rule"."levels" is null) or ("commission_rule"."partner_id" is not null and "commission_rule"."rate" is null and "commission_rule"."levels" is null));