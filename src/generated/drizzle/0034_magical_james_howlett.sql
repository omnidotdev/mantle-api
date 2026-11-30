CREATE TABLE "saved_view" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"entity" text NOT NULL,
	"name" text NOT NULL,
	"filters" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	"updated_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "saved_view_entity_check" CHECK ("saved_view"."entity" in ('person', 'company')),
	CONSTRAINT "saved_view_name_check" CHECK (length(trim("saved_view"."name")) between 1 and 80)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "saved_view_id_index" ON "saved_view" USING btree ("id");--> statement-breakpoint
CREATE INDEX "saved_view_organization_id_idx" ON "saved_view" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "saved_view_organization_id_entity_name_idx" ON "saved_view" USING btree ("organization_id","entity","name");