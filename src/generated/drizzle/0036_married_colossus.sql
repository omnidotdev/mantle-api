CREATE TABLE "email_campaign" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"from_address" text NOT NULL,
	"reply_to" text,
	"subject" text NOT NULL,
	"html" text DEFAULT '' NOT NULL,
	"text" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"sent_at" timestamp(6) with time zone,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	"updated_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "email_campaign_status_check" CHECK ("email_campaign"."status" in ('draft', 'sending', 'sent'))
);
--> statement-breakpoint
CREATE TABLE "email_recipient" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"campaign_id" uuid NOT NULL,
	"person_id" uuid,
	"email" text NOT NULL,
	"variables" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"herald_message_id" text,
	"error" text,
	"sent_at" timestamp(6) with time zone,
	"delivered_at" timestamp(6) with time zone,
	"opened_at" timestamp(6) with time zone,
	"open_count" integer DEFAULT 0 NOT NULL,
	"clicked_at" timestamp(6) with time zone,
	"replied_at" timestamp(6) with time zone,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "email_recipient_status_check" CHECK ("email_recipient"."status" in ('pending', 'queued', 'delivered', 'bounced', 'complained', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "email_recipient" ADD CONSTRAINT "email_recipient_campaign_id_email_campaign_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."email_campaign"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_recipient" ADD CONSTRAINT "email_recipient_person_id_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."person"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "email_campaign_id_index" ON "email_campaign" USING btree ("id");--> statement-breakpoint
CREATE INDEX "email_campaign_organization_id_idx" ON "email_campaign" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_recipient_id_index" ON "email_recipient" USING btree ("id");--> statement-breakpoint
CREATE INDEX "email_recipient_campaign_id_idx" ON "email_recipient" USING btree ("campaign_id");--> statement-breakpoint
CREATE INDEX "email_recipient_person_id_idx" ON "email_recipient" USING btree ("person_id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_recipient_herald_message_id_idx" ON "email_recipient" USING btree ("herald_message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_recipient_campaign_id_email_idx" ON "email_recipient" USING btree ("campaign_id","email");