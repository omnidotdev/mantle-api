CREATE TABLE "person_activity" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"person_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"source_id" text,
	"source_name" text,
	"form_name" text,
	"message" text,
	"dedupe_key" text NOT NULL,
	"occurred_at" timestamp(6) with time zone NOT NULL,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "person_activity_kind_check" CHECK ("person_activity"."kind" in ('keystone_form', 'keystone_newsletter'))
);
--> statement-breakpoint
ALTER TABLE "organization_settings" ADD COLUMN "people_from_keystone_forms" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_settings" ADD COLUMN "people_from_keystone_newsletter" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "person_activity" ADD CONSTRAINT "person_activity_person_id_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."person"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "person_activity_id_index" ON "person_activity" USING btree ("id");--> statement-breakpoint
CREATE UNIQUE INDEX "person_activity_organization_id_dedupe_key_idx" ON "person_activity" USING btree ("organization_id","dedupe_key");--> statement-breakpoint
CREATE INDEX "person_activity_person_id_occurred_at_idx" ON "person_activity" USING btree ("person_id","occurred_at");--> statement-breakpoint
CREATE INDEX "person_activity_organization_id_idx" ON "person_activity" USING btree ("organization_id");