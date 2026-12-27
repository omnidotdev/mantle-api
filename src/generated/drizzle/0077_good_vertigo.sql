CREATE TABLE "partner_code_request" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"partner_id" uuid NOT NULL,
	"code" text NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"reviewed_at" timestamp(6) with time zone,
	"reviewed_by" text,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	"updated_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "partner_code_request_code_check" CHECK ("partner_code_request"."code" ~ '^[A-Z0-9]{2,20}$'),
	CONSTRAINT "partner_code_request_status_check" CHECK ("partner_code_request"."status" in ('new','approved','declined','cancelled'))
);
--> statement-breakpoint
CREATE TABLE "partner_portal_code" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"partner_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp(6) with time zone NOT NULL,
	"used_at" timestamp(6) with time zone,
	"created_at" timestamp(6) with time zone DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "partner_portal_session" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"partner_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp(6) with time zone NOT NULL,
	"created_at" timestamp(6) with time zone DEFAULT now()
);
--> statement-breakpoint
ALTER TABLE "partner_program" ADD COLUMN "guide_site" text;--> statement-breakpoint
ALTER TABLE "partner_program" ADD COLUMN "guide_accent" text;--> statement-breakpoint
ALTER TABLE "partner_program" ADD COLUMN "guide_logo" text;--> statement-breakpoint
ALTER TABLE "partner_program" ADD COLUMN "guide_pages" text;--> statement-breakpoint
ALTER TABLE "partner_program" ADD COLUMN "guide_notes" text;--> statement-breakpoint
ALTER TABLE "partner_program" ADD COLUMN "guide_posting" text;--> statement-breakpoint
ALTER TABLE "partner_code_request" ADD CONSTRAINT "partner_code_request_partner_id_partner_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partner"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner_portal_code" ADD CONSTRAINT "partner_portal_code_partner_id_partner_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partner"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner_portal_session" ADD CONSTRAINT "partner_portal_session_partner_id_partner_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partner"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "partner_code_request_id_index" ON "partner_code_request" USING btree ("id");--> statement-breakpoint
CREATE UNIQUE INDEX "partner_code_request_open_idx" ON "partner_code_request" USING btree ("partner_id") WHERE "partner_code_request"."status" = 'new';--> statement-breakpoint
CREATE INDEX "partner_code_request_partner_id_idx" ON "partner_code_request" USING btree ("partner_id");--> statement-breakpoint
CREATE INDEX "partner_code_request_organization_id_idx" ON "partner_code_request" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "partner_code_request_status_idx" ON "partner_code_request" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "partner_portal_code_id_index" ON "partner_portal_code" USING btree ("id");--> statement-breakpoint
CREATE INDEX "partner_portal_code_partner_id_idx" ON "partner_portal_code" USING btree ("partner_id","created_at");--> statement-breakpoint
CREATE INDEX "partner_portal_code_organization_id_idx" ON "partner_portal_code" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "partner_portal_session_id_index" ON "partner_portal_session" USING btree ("id");--> statement-breakpoint
CREATE UNIQUE INDEX "partner_portal_session_token_hash_idx" ON "partner_portal_session" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "partner_portal_session_partner_id_idx" ON "partner_portal_session" USING btree ("partner_id");--> statement-breakpoint
CREATE INDEX "partner_portal_session_organization_id_idx" ON "partner_portal_session" USING btree ("organization_id");--> statement-breakpoint
ALTER TABLE "partner_program" ADD CONSTRAINT "partner_program_guide_site_check" CHECK ("partner_program"."guide_site" is null or "partner_program"."guide_site" ~ '^https://[a-z0-9.-]+[a-z0-9]$');--> statement-breakpoint
ALTER TABLE "partner_program" ADD CONSTRAINT "partner_program_guide_accent_check" CHECK ("partner_program"."guide_accent" is null or "partner_program"."guide_accent" ~ '^#[0-9a-f]{6}$');--> statement-breakpoint
ALTER TABLE "partner_program" ADD CONSTRAINT "partner_program_guide_logo_check" CHECK ("partner_program"."guide_logo" is null or ("partner_program"."guide_logo" like 'data:image/png_base64,%' and length("partner_program"."guide_logo") <= 150000));--> statement-breakpoint
ALTER TABLE "partner_program" ADD CONSTRAINT "partner_program_guide_text_check" CHECK (length(coalesce("partner_program"."guide_pages", '')) <= 2000 and length(coalesce("partner_program"."guide_notes", '')) <= 2000 and length(coalesce("partner_program"."guide_posting", '')) <= 4000);