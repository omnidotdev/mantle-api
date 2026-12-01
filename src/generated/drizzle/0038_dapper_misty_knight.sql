CREATE TABLE "api_key" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"prefix" text NOT NULL,
	"key_hash" text NOT NULL,
	"scopes" text[] DEFAULT '{people:read}'::text[] NOT NULL,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	"last_used_at" timestamp(6) with time zone,
	"revoked_at" timestamp(6) with time zone,
	CONSTRAINT "api_key_name_check" CHECK (length(trim("api_key"."name")) between 1 and 80),
	CONSTRAINT "api_key_scopes_check" CHECK (cardinality("api_key"."scopes") > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "api_key_id_index" ON "api_key" USING btree ("id");--> statement-breakpoint
CREATE UNIQUE INDEX "api_key_key_hash_idx" ON "api_key" USING btree ("key_hash");--> statement-breakpoint
CREATE INDEX "api_key_organization_id_idx" ON "api_key" USING btree ("organization_id");