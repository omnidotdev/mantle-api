CREATE TABLE "listing_template" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"materials" jsonb,
	"channel_defaults" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	"updated_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "listing_template_tags_check" CHECK (jsonb_typeof("listing_template"."tags") = 'array' and not jsonb_path_exists("listing_template"."tags", '$[*] ? (@.type() != "string")')),
	CONSTRAINT "listing_template_materials_check" CHECK ("listing_template"."materials" is null or (jsonb_typeof("listing_template"."materials") = 'array' and not jsonb_path_exists("listing_template"."materials", '$[*] ? (@.type() != "string")'))),
	CONSTRAINT "listing_template_channel_defaults_check" CHECK (jsonb_typeof("listing_template"."channel_defaults") = 'object')
);
--> statement-breakpoint
ALTER TABLE "product" ADD COLUMN "listing_template_id" uuid;--> statement-breakpoint
ALTER TABLE "product" ADD COLUMN "template_fields" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "product" ADD COLUMN "tags" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "listing_template_id_index" ON "listing_template" USING btree ("id");--> statement-breakpoint
CREATE INDEX "listing_template_organization_id_idx" ON "listing_template" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "listing_template_organization_id_name_idx" ON "listing_template" USING btree ("organization_id","name");--> statement-breakpoint
ALTER TABLE "product" ADD CONSTRAINT "product_listing_template_id_listing_template_id_fk" FOREIGN KEY ("listing_template_id") REFERENCES "public"."listing_template"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "product_listing_template_id_idx" ON "product" USING btree ("listing_template_id");--> statement-breakpoint
ALTER TABLE "product" ADD CONSTRAINT "product_template_fields_check" CHECK (jsonb_typeof("product"."template_fields") = 'object' and not jsonb_path_exists("product"."template_fields", '$.* ? (@.type() != "string")'));--> statement-breakpoint
ALTER TABLE "product" ADD CONSTRAINT "product_tags_check" CHECK (jsonb_typeof("product"."tags") = 'array' and not jsonb_path_exists("product"."tags", '$[*] ? (@.type() != "string")'));