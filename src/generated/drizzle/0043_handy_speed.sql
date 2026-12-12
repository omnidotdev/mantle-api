CREATE TABLE "channel_order_line" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel_order_id" uuid NOT NULL,
	"external_id" text NOT NULL,
	"sku" text,
	"product_variant_id" uuid,
	"quantity" integer NOT NULL,
	"unit_price" numeric(12, 2) NOT NULL,
	"title" text,
	"created_at" timestamp(6) with time zone DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "channel_order" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"connection_id" uuid,
	"provider" text NOT NULL,
	"external_id" text NOT NULL,
	"status" text NOT NULL,
	"shipping_address" jsonb,
	"placed_at" timestamp(6) with time zone NOT NULL,
	"shipped_at" timestamp(6) with time zone,
	"carrier" text,
	"tracking_number" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	"updated_at" timestamp(6) with time zone DEFAULT now()
);
--> statement-breakpoint
ALTER TABLE "channel_order_line" ADD CONSTRAINT "channel_order_line_channel_order_id_channel_order_id_fk" FOREIGN KEY ("channel_order_id") REFERENCES "public"."channel_order"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_order_line" ADD CONSTRAINT "channel_order_line_product_variant_id_product_variant_id_fk" FOREIGN KEY ("product_variant_id") REFERENCES "public"."product_variant"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_order" ADD CONSTRAINT "channel_order_connection_id_channel_connection_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."channel_connection"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "channel_order_line_id_index" ON "channel_order_line" USING btree ("id");--> statement-breakpoint
CREATE UNIQUE INDEX "channel_order_line_channel_order_id_external_id_idx" ON "channel_order_line" USING btree ("channel_order_id","external_id");--> statement-breakpoint
CREATE INDEX "channel_order_line_channel_order_id_idx" ON "channel_order_line" USING btree ("channel_order_id");--> statement-breakpoint
CREATE INDEX "channel_order_line_product_variant_id_idx" ON "channel_order_line" USING btree ("product_variant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "channel_order_id_index" ON "channel_order" USING btree ("id");--> statement-breakpoint
CREATE UNIQUE INDEX "channel_order_provider_external_id_idx" ON "channel_order" USING btree ("provider","external_id");--> statement-breakpoint
CREATE INDEX "channel_order_organization_id_idx" ON "channel_order" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "channel_order_status_idx" ON "channel_order" USING btree ("status");--> statement-breakpoint
CREATE INDEX "channel_order_updated_at_idx" ON "channel_order" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "channel_order_placed_at_idx" ON "channel_order" USING btree ("placed_at");--> statement-breakpoint
CREATE INDEX "channel_order_connection_id_idx" ON "channel_order" USING btree ("connection_id");