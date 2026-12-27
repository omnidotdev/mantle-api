CREATE TABLE "unreferred_invoice" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"owner_sha256" text NOT NULL,
	"invoice_id" text NOT NULL,
	"commissionable_amount" bigint NOT NULL,
	"currency" text NOT NULL,
	"paid_at" timestamp(6) with time zone NOT NULL,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "unreferred_invoice_commissionable_amount_check" CHECK ("unreferred_invoice"."commissionable_amount" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "unreferred_invoice_organization_invoice_idx" ON "unreferred_invoice" USING btree ("organization_id","invoice_id");--> statement-breakpoint
CREATE INDEX "unreferred_invoice_organization_owner_idx" ON "unreferred_invoice" USING btree ("organization_id","owner_sha256");--> statement-breakpoint
CREATE INDEX "unreferred_invoice_created_at_idx" ON "unreferred_invoice" USING btree ("created_at");