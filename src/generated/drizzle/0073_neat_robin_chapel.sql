CREATE TABLE "partner_non_cash_item" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"partner_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"description" text NOT NULL,
	"retail_value" numeric(12, 2) NOT NULL,
	"given_on" date NOT NULL,
	"note" text,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	"updated_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "partner_non_cash_item_kind_check" CHECK ("partner_non_cash_item"."kind" in ('product','plan_access')),
	CONSTRAINT "partner_non_cash_item_description_check" CHECK ("partner_non_cash_item"."description" = trim("partner_non_cash_item"."description") and length("partner_non_cash_item"."description") between 1 and 200),
	CONSTRAINT "partner_non_cash_item_retail_value_check" CHECK ("partner_non_cash_item"."retail_value" > 0)
);
--> statement-breakpoint
ALTER TABLE "partner_non_cash_item" ADD CONSTRAINT "partner_non_cash_item_partner_id_partner_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partner"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "partner_non_cash_item_id_index" ON "partner_non_cash_item" USING btree ("id");--> statement-breakpoint
CREATE INDEX "partner_non_cash_item_organization_id_idx" ON "partner_non_cash_item" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "partner_non_cash_item_partner_id_idx" ON "partner_non_cash_item" USING btree ("partner_id");