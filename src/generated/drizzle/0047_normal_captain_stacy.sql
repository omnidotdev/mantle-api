CREATE TABLE "conversion" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"program_id" uuid NOT NULL,
	"partner_id" uuid NOT NULL,
	"referral_code_id" uuid,
	"code" text NOT NULL,
	"channel" text DEFAULT 'etsy' NOT NULL,
	"source" text DEFAULT 'csv' NOT NULL,
	"attribution" text DEFAULT 'code' NOT NULL,
	"external_order_id" text NOT NULL,
	"occurred_on" date NOT NULL,
	"base_amount" numeric(12, 2) NOT NULL,
	"currency" text NOT NULL,
	"state" text NOT NULL,
	"review_reason" text,
	"decided_by" text,
	"decided_at" timestamp(6) with time zone,
	"note" text,
	"facts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	"updated_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "conversion_channel_check" CHECK ("conversion"."channel" in ('etsy')),
	CONSTRAINT "conversion_source_check" CHECK ("conversion"."source" in ('csv')),
	CONSTRAINT "conversion_attribution_check" CHECK ("conversion"."attribution" in ('code')),
	CONSTRAINT "conversion_state_check" CHECK ("conversion"."state" in ('counted','review','excluded')),
	CONSTRAINT "conversion_review_reason_check" CHECK ("conversion"."review_reason" is null or "conversion"."review_reason" in ('adjusted','cancelled','refunded','self_referral','currency')),
	CONSTRAINT "conversion_review_has_reason_check" CHECK ("conversion"."state" <> 'review' or "conversion"."review_reason" is not null),
	CONSTRAINT "conversion_base_amount_check" CHECK ("conversion"."base_amount" >= 0),
	CONSTRAINT "conversion_currency_check" CHECK ("conversion"."currency" ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
CREATE TABLE "commission" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"conversion_id" uuid NOT NULL,
	"partner_id" uuid NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"rate" numeric(5, 4) NOT NULL,
	"currency" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"hold_until" date NOT NULL,
	"approved_at" timestamp(6) with time zone,
	"paid_at" timestamp(6) with time zone,
	"reversed_at" timestamp(6) with time zone,
	"reversal_reason" text,
	"note" text,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	"updated_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "commission_status_check" CHECK ("commission"."status" in ('pending','approved','paid','reversed')),
	CONSTRAINT "commission_reversal_reason_check" CHECK ("commission"."reversal_reason" is null or "commission"."reversal_reason" in ('refund','adjusted','fraud','self_referral','other')),
	CONSTRAINT "commission_reversed_has_reason_check" CHECK ("commission"."status" <> 'reversed' or "commission"."reversal_reason" is not null),
	CONSTRAINT "commission_amount_check" CHECK ("commission"."amount" >= 0),
	CONSTRAINT "commission_rate_check" CHECK ("commission"."rate" > 0 and "commission"."rate" <= 1),
	CONSTRAINT "commission_currency_check" CHECK ("commission"."currency" ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
ALTER TABLE "conversion" ADD CONSTRAINT "conversion_program_id_partner_program_id_fk" FOREIGN KEY ("program_id") REFERENCES "public"."partner_program"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversion" ADD CONSTRAINT "conversion_partner_id_partner_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partner"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversion" ADD CONSTRAINT "conversion_referral_code_id_referral_code_id_fk" FOREIGN KEY ("referral_code_id") REFERENCES "public"."referral_code"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commission" ADD CONSTRAINT "commission_conversion_id_conversion_id_fk" FOREIGN KEY ("conversion_id") REFERENCES "public"."conversion"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commission" ADD CONSTRAINT "commission_partner_id_partner_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partner"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "conversion_id_index" ON "conversion" USING btree ("id");--> statement-breakpoint
CREATE UNIQUE INDEX "conversion_organization_channel_order_idx" ON "conversion" USING btree ("organization_id","channel","external_order_id");--> statement-breakpoint
CREATE INDEX "conversion_partner_id_idx" ON "conversion" USING btree ("partner_id");--> statement-breakpoint
CREATE INDEX "conversion_program_id_idx" ON "conversion" USING btree ("program_id");--> statement-breakpoint
CREATE INDEX "conversion_referral_code_id_idx" ON "conversion" USING btree ("referral_code_id");--> statement-breakpoint
CREATE INDEX "conversion_occurred_on_idx" ON "conversion" USING btree ("occurred_on");--> statement-breakpoint
CREATE INDEX "conversion_state_idx" ON "conversion" USING btree ("state");--> statement-breakpoint
CREATE UNIQUE INDEX "commission_id_index" ON "commission" USING btree ("id");--> statement-breakpoint
CREATE UNIQUE INDEX "commission_conversion_id_idx" ON "commission" USING btree ("conversion_id");--> statement-breakpoint
CREATE INDEX "commission_organization_id_idx" ON "commission" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "commission_partner_id_idx" ON "commission" USING btree ("partner_id");--> statement-breakpoint
CREATE INDEX "commission_status_idx" ON "commission" USING btree ("status");--> statement-breakpoint
CREATE INDEX "commission_hold_until_idx" ON "commission" USING btree ("hold_until");