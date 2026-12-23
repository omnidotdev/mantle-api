ALTER TABLE "person_activity" DROP CONSTRAINT "person_activity_source_check";--> statement-breakpoint
ALTER TABLE "organization_settings" ADD COLUMN "people_from_blink_signups" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_settings" ADD COLUMN "people_from_blink_skipped" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_settings" ADD COLUMN "people_from_blink_skipped_at" timestamp(6) with time zone;--> statement-breakpoint
ALTER TABLE "person_activity" ADD CONSTRAINT "person_activity_source_check" CHECK ("person_activity"."source" in ('keystone.form', 'keystone.newsletter', 'blink.signup'));