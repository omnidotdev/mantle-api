ALTER TABLE "person" ADD COLUMN "referred_by_id" uuid;--> statement-breakpoint
ALTER TABLE "person" ADD CONSTRAINT "person_referred_by_id_person_id_fk" FOREIGN KEY ("referred_by_id") REFERENCES "public"."person"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "person_referred_by_id_idx" ON "person" USING btree ("referred_by_id");--> statement-breakpoint
ALTER TABLE "person" ADD CONSTRAINT "person_referred_by_not_self_check" CHECK ("person"."referred_by_id" is null or "person"."referred_by_id" <> "person"."id");