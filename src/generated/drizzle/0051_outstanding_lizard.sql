ALTER TABLE "partner_program" ADD COLUMN "last_import_at" timestamp(6) with time zone;--> statement-breakpoint
ALTER TABLE "partner_program" ADD COLUMN "last_imported_order_on" date;