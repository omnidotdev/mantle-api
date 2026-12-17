CREATE TABLE "event_receipt" (
	"organization_id" text NOT NULL,
	"event_key" text NOT NULL,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "event_receipt_organization_id_event_key_pk" PRIMARY KEY("organization_id","event_key")
);
--> statement-breakpoint
CREATE TABLE "person_activity" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"person_id" uuid NOT NULL,
	"source" text NOT NULL,
	"source_id" text NOT NULL,
	"site_id" text,
	"form_name" text,
	"occurred_at" timestamp(6) with time zone NOT NULL,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "person_activity_source_check" CHECK ("person_activity"."source" in ('keystone.form', 'keystone.newsletter'))
);
--> statement-breakpoint
ALTER TABLE "organization_settings" ADD COLUMN "people_from_keystone_forms" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_settings" ADD COLUMN "people_from_keystone_newsletter" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_settings" ADD COLUMN "people_from_keystone_skipped" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_settings" ADD COLUMN "people_from_keystone_skipped_at" timestamp(6) with time zone;--> statement-breakpoint
ALTER TABLE "person" ADD COLUMN "email_consent_changed_at" timestamp(6) with time zone;--> statement-breakpoint
ALTER TABLE "person_activity" ADD CONSTRAINT "person_activity_person_id_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."person"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "person_activity_id_index" ON "person_activity" USING btree ("id");--> statement-breakpoint
CREATE INDEX "person_activity_person_id_occurred_at_idx" ON "person_activity" USING btree ("person_id","occurred_at");--> statement-breakpoint
CREATE INDEX "person_activity_organization_id_idx" ON "person_activity" USING btree ("organization_id");