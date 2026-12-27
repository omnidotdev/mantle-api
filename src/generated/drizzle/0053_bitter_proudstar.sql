ALTER TABLE "partner" ADD COLUMN "onboarding_document_id" text;--> statement-breakpoint
ALTER TABLE "partner" ADD COLUMN "onboarding_sent_on" date;--> statement-breakpoint
ALTER TABLE "partner" ADD COLUMN "tax_form_received_on" date;--> statement-breakpoint
ALTER TABLE "partner" ADD COLUMN "tax_form_url" text;--> statement-breakpoint
CREATE INDEX "partner_onboarding_document_id_idx" ON "partner" USING btree ("onboarding_document_id");