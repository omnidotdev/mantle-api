CREATE TABLE "payout" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"partner_id" uuid NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"currency" text NOT NULL,
	"paid_on" date NOT NULL,
	"method" text,
	"reference" text,
	"note" text,
	"recorded_by" text,
	"origin" text DEFAULT 'mantle' NOT NULL,
	"disclosure_checked" boolean DEFAULT false NOT NULL,
	"voided_at" timestamp(6) with time zone,
	"void_reason" text,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	"updated_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "payout_amount_check" CHECK ("payout"."amount" > 0),
	CONSTRAINT "payout_currency_check" CHECK ("payout"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "payout_origin_check" CHECK ("payout"."origin" in ('mantle','phase0'))
);
--> statement-breakpoint
ALTER TABLE "commission" ADD COLUMN "payout_id" uuid;--> statement-breakpoint
ALTER TABLE "payout" ADD CONSTRAINT "payout_partner_id_partner_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partner"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payout_id_index" ON "payout" USING btree ("id");--> statement-breakpoint
CREATE INDEX "payout_organization_id_idx" ON "payout" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "payout_partner_id_idx" ON "payout" USING btree ("partner_id");--> statement-breakpoint
ALTER TABLE "commission" ADD CONSTRAINT "commission_payout_id_payout_id_fk" FOREIGN KEY ("payout_id") REFERENCES "public"."payout"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "commission_payout_id_idx" ON "commission" USING btree ("payout_id");--> statement-breakpoint
ALTER TABLE "commission" ADD CONSTRAINT "commission_paid_has_payout_check" CHECK ("commission"."status" <> 'paid' or "commission"."payout_id" is not null);