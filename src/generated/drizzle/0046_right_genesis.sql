CREATE TABLE "partner_program" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"hold_days" integer DEFAULT 30 NOT NULL,
	"minimum_payout" numeric(12, 2) DEFAULT '25.00' NOT NULL,
	"etsy_shop" text,
	"buyer_discount_percent" integer DEFAULT 10 NOT NULL,
	"terms" text,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	"updated_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "partner_program_status_check" CHECK ("partner_program"."status" in ('active','paused')),
	CONSTRAINT "partner_program_currency_check" CHECK ("partner_program"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "partner_program_hold_days_check" CHECK ("partner_program"."hold_days" >= 0),
	CONSTRAINT "partner_program_minimum_payout_check" CHECK ("partner_program"."minimum_payout" >= 0),
	CONSTRAINT "partner_program_buyer_discount_check" CHECK ("partner_program"."buyer_discount_percent" between 0 and 100)
);
--> statement-breakpoint
CREATE TABLE "partner" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"program_id" uuid NOT NULL,
	"person_id" uuid,
	"company_id" uuid,
	"status" text DEFAULT 'approved' NOT NULL,
	"started_on" date DEFAULT current_date NOT NULL,
	"ended_on" date,
	"payout_method" text,
	"tax_form_status" text DEFAULT 'missing' NOT NULL,
	"own_buyer_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"level_sales" numeric(12, 2) DEFAULT '0' NOT NULL,
	"notes" text,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	"updated_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "partner_party_check" CHECK ("partner"."person_id" is not null or "partner"."company_id" is not null),
	CONSTRAINT "partner_status_check" CHECK ("partner"."status" in ('applied','approved','paused','removed')),
	CONSTRAINT "partner_tax_form_status_check" CHECK ("partner"."tax_form_status" in ('missing','requested','received')),
	CONSTRAINT "partner_dates_check" CHECK ("partner"."ended_on" is null or "partner"."ended_on" > "partner"."started_on"),
	CONSTRAINT "partner_level_sales_check" CHECK ("partner"."level_sales" >= 0)
);
--> statement-breakpoint
CREATE TABLE "commission_rule" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"program_id" uuid NOT NULL,
	"partner_id" uuid,
	"kind" text DEFAULT 'percent' NOT NULL,
	"rate" numeric(5, 4),
	"levels" jsonb,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	"updated_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "commission_rule_kind_check" CHECK ("commission_rule"."kind" = 'percent'),
	CONSTRAINT "commission_rule_one_of_check" CHECK (("commission_rule"."rate" is null) <> ("commission_rule"."levels" is null)),
	CONSTRAINT "commission_rule_rate_check" CHECK ("commission_rule"."rate" is null or ("commission_rule"."rate" > 0 and "commission_rule"."rate" <= 1)),
	CONSTRAINT "commission_rule_levels_check" CHECK ("commission_rule"."levels" is null or jsonb_typeof("commission_rule"."levels") = 'array')
);
--> statement-breakpoint
CREATE TABLE "referral_code" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"partner_id" uuid NOT NULL,
	"code" text NOT NULL,
	"channel" text DEFAULT 'etsy' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	"updated_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "referral_code_code_check" CHECK ("referral_code"."code" ~ '^[A-Z0-9]{1,20}$'),
	CONSTRAINT "referral_code_channel_check" CHECK ("referral_code"."channel" in ('etsy'))
);
--> statement-breakpoint
ALTER TABLE "partner" ADD CONSTRAINT "partner_program_id_partner_program_id_fk" FOREIGN KEY ("program_id") REFERENCES "public"."partner_program"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner" ADD CONSTRAINT "partner_person_id_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."person"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner" ADD CONSTRAINT "partner_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commission_rule" ADD CONSTRAINT "commission_rule_program_id_partner_program_id_fk" FOREIGN KEY ("program_id") REFERENCES "public"."partner_program"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commission_rule" ADD CONSTRAINT "commission_rule_partner_id_partner_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partner"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "referral_code" ADD CONSTRAINT "referral_code_partner_id_partner_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partner"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "partner_program_id_index" ON "partner_program" USING btree ("id");--> statement-breakpoint
CREATE INDEX "partner_program_organization_id_idx" ON "partner_program" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "partner_id_index" ON "partner" USING btree ("id");--> statement-breakpoint
CREATE INDEX "partner_organization_id_idx" ON "partner" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "partner_program_id_idx" ON "partner" USING btree ("program_id");--> statement-breakpoint
CREATE INDEX "partner_person_id_idx" ON "partner" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "partner_company_id_idx" ON "partner" USING btree ("company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "partner_program_person_idx" ON "partner" USING btree ("program_id","person_id");--> statement-breakpoint
CREATE UNIQUE INDEX "commission_rule_id_index" ON "commission_rule" USING btree ("id");--> statement-breakpoint
CREATE INDEX "commission_rule_organization_id_idx" ON "commission_rule" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "commission_rule_program_default_idx" ON "commission_rule" USING btree ("program_id") WHERE "commission_rule"."partner_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "commission_rule_partner_idx" ON "commission_rule" USING btree ("partner_id") WHERE "commission_rule"."partner_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "referral_code_id_index" ON "referral_code" USING btree ("id");--> statement-breakpoint
CREATE INDEX "referral_code_partner_id_idx" ON "referral_code" USING btree ("partner_id");--> statement-breakpoint
CREATE UNIQUE INDEX "referral_code_organization_code_idx" ON "referral_code" USING btree ("organization_id","code");