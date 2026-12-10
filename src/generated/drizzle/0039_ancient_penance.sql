CREATE TABLE "product_variant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"product_id" uuid NOT NULL,
	"sku" text,
	"options" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"price" numeric(12, 2),
	"cost_price" numeric(12, 2),
	"supplier_sku" text,
	"quantity" integer DEFAULT 0 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	"updated_at" timestamp(6) with time zone DEFAULT now()
);
--> statement-breakpoint
ALTER TABLE "product_variant" ADD CONSTRAINT "product_variant_product_id_product_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."product"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "product_variant_id_index" ON "product_variant" USING btree ("id");--> statement-breakpoint
CREATE INDEX "product_variant_organization_id_idx" ON "product_variant" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "product_variant_product_id_idx" ON "product_variant" USING btree ("product_id");--> statement-breakpoint
CREATE INDEX "product_variant_organization_id_sku_idx" ON "product_variant" USING btree ("organization_id","sku");--> statement-breakpoint
CREATE UNIQUE INDEX "product_variant_product_id_options_idx" ON "product_variant" USING btree ("product_id","options");