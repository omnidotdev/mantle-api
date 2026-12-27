CREATE TABLE "partner_product_pick" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"partner_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"value" text,
	"product_id" uuid,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "partner_product_pick_kind_check" CHECK ("partner_product_pick"."kind" in ('collection','category','product')),
	CONSTRAINT "partner_product_pick_target_check" CHECK (case when "partner_product_pick"."kind" = 'product' then "partner_product_pick"."product_id" is not null and "partner_product_pick"."value" is null else "partner_product_pick"."product_id" is null and "partner_product_pick"."value" is not null and "partner_product_pick"."value" = trim("partner_product_pick"."value") and length("partner_product_pick"."value") between 1 and 80 end)
);
--> statement-breakpoint
ALTER TABLE "api_key" ADD COLUMN "partner_id" uuid;--> statement-breakpoint
ALTER TABLE "product" ADD COLUMN "collections" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "partner_product_pick" ADD CONSTRAINT "partner_product_pick_partner_id_partner_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partner"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner_product_pick" ADD CONSTRAINT "partner_product_pick_product_id_product_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."product"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "partner_product_pick_id_index" ON "partner_product_pick" USING btree ("id");--> statement-breakpoint
CREATE INDEX "partner_product_pick_organization_id_idx" ON "partner_product_pick" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "partner_product_pick_partner_id_idx" ON "partner_product_pick" USING btree ("partner_id");--> statement-breakpoint
CREATE INDEX "partner_product_pick_product_id_idx" ON "partner_product_pick" USING btree ("product_id");--> statement-breakpoint
CREATE UNIQUE INDEX "partner_product_pick_partner_value_idx" ON "partner_product_pick" USING btree ("partner_id","kind",lower("value"));--> statement-breakpoint
CREATE UNIQUE INDEX "partner_product_pick_partner_product_idx" ON "partner_product_pick" USING btree ("partner_id","product_id");--> statement-breakpoint
ALTER TABLE "api_key" ADD CONSTRAINT "api_key_partner_id_partner_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partner"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "api_key_partner_id_idx" ON "api_key" USING btree ("partner_id");--> statement-breakpoint
ALTER TABLE "api_key" ADD CONSTRAINT "api_key_partner_feed_check" CHECK (("api_key"."partner_id" is not null) = ('partners:feed' = any("api_key"."scopes")) and ("api_key"."partner_id" is null or "api_key"."scopes" = '{partners:feed}'::text[]));--> statement-breakpoint
ALTER TABLE "product" ADD CONSTRAINT "product_collections_check" CHECK (array_position("product"."collections", null) is null);