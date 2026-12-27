CREATE TABLE "pending_adjustment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"channel" text NOT NULL,
	"external_order_id" text NOT NULL,
	"refund" jsonb,
	"disputes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"cancelled_at" timestamp(6) with time zone,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	"updated_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "pending_adjustment_channel_check" CHECK ("pending_adjustment"."channel" in ('omni','halo'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "pending_adjustment_organization_channel_order_idx" ON "pending_adjustment" USING btree ("organization_id","channel","external_order_id");--> statement-breakpoint
CREATE INDEX "pending_adjustment_updated_at_idx" ON "pending_adjustment" USING btree ("updated_at");