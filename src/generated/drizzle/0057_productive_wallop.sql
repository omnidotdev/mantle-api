ALTER TABLE "partner_program" ADD COLUMN "partner_sender_email" text;--> statement-breakpoint
ALTER TABLE "partner_program" ADD COLUMN "welcome_subject" text;--> statement-breakpoint
ALTER TABLE "partner_program" ADD COLUMN "welcome_message" text;--> statement-breakpoint
ALTER TABLE "partner" ADD COLUMN "welcome_sent_on" date;--> statement-breakpoint
ALTER TABLE "partner" ADD COLUMN "dispatch_held_on" date;--> statement-breakpoint
ALTER TABLE "partner_program" ADD CONSTRAINT "partner_program_partner_sender_email_check" CHECK ("partner_program"."partner_sender_email" is null or ("partner_program"."partner_sender_email" like '_%@_%._%' and "partner_program"."partner_sender_email" not like '% %'));--> statement-breakpoint
ALTER TABLE "partner_program" ADD CONSTRAINT "partner_program_welcome_check" CHECK (length(coalesce("partner_program"."welcome_subject", '')) <= 200 and length(coalesce("partner_program"."welcome_message", '')) <= 20000);