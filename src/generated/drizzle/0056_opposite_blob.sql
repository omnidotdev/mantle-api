CREATE TABLE "partner_application" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"program_id" uuid,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"channels" text[] DEFAULT '{}'::text[] NOT NULL,
	"audience_size" text,
	"message" text,
	"source" text,
	"status" text DEFAULT 'new' NOT NULL,
	"partner_id" uuid,
	"reviewed_at" timestamp(6) with time zone,
	"reviewed_by" text,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	"updated_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "partner_application_status_check" CHECK ("partner_application"."status" in ('new','approved','declined')),
	CONSTRAINT "partner_application_name_check" CHECK (length(trim("partner_application"."name")) between 1 and 200),
	CONSTRAINT "partner_application_email_check" CHECK (length("partner_application"."email") between 3 and 254 and "partner_application"."email" = lower("partner_application"."email")),
	CONSTRAINT "partner_application_channels_check" CHECK (cardinality("partner_application"."channels") <= 10),
	CONSTRAINT "partner_application_audience_size_check" CHECK ("partner_application"."audience_size" is null or length("partner_application"."audience_size") <= 200),
	CONSTRAINT "partner_application_message_check" CHECK ("partner_application"."message" is null or length("partner_application"."message") <= 5000)
);
--> statement-breakpoint
ALTER TABLE "referral_code" ADD COLUMN "etsy_coupon_pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "partner_application" ADD CONSTRAINT "partner_application_program_id_partner_program_id_fk" FOREIGN KEY ("program_id") REFERENCES "public"."partner_program"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner_application" ADD CONSTRAINT "partner_application_partner_id_partner_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partner"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "partner_application_id_index" ON "partner_application" USING btree ("id");--> statement-breakpoint
CREATE INDEX "partner_application_organization_id_idx" ON "partner_application" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "partner_application_program_id_idx" ON "partner_application" USING btree ("program_id");--> statement-breakpoint
CREATE INDEX "partner_application_partner_id_idx" ON "partner_application" USING btree ("partner_id");--> statement-breakpoint
CREATE INDEX "partner_application_organization_email_idx" ON "partner_application" USING btree ("organization_id","email");