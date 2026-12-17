ALTER TABLE "partner_program" ADD COLUMN "terms_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "partner_program" ADD COLUMN "terms_version_date" date DEFAULT current_date NOT NULL;--> statement-breakpoint
ALTER TABLE "partner" ADD COLUMN "agreement_terms_version" integer;--> statement-breakpoint
ALTER TABLE "organization_settings" ADD COLUMN "state_of_formation" text;--> statement-breakpoint
ALTER TABLE "organization_settings" ADD COLUMN "entity_type" text;--> statement-breakpoint
ALTER TABLE "organization_settings" ADD COLUMN "privacy_url" text;--> statement-breakpoint
ALTER TABLE "partner_program" ADD CONSTRAINT "partner_program_terms_version_check" CHECK ("partner_program"."terms_version" >= 1);