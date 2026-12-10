ALTER TABLE "product_variant" ADD COLUMN "print_file_key" text;--> statement-breakpoint
ALTER TABLE "product_variant" ADD COLUMN "print_file_sha256" text;--> statement-breakpoint
ALTER TABLE "product_variant" ADD COLUMN "print_file_size_bytes" integer;--> statement-breakpoint
ALTER TABLE "product_variant" ADD COLUMN "print_file_name" text;--> statement-breakpoint
ALTER TABLE "product_variant" ADD COLUMN "print_file_uploaded_at" timestamp(6) with time zone;--> statement-breakpoint
ALTER TABLE "product_variant" ADD COLUMN "supplier_file_id" text;--> statement-breakpoint
ALTER TABLE "product_variant" ADD CONSTRAINT "product_variant_print_file_complete_check" CHECK (num_nulls("product_variant"."print_file_key", "product_variant"."print_file_sha256", "product_variant"."print_file_size_bytes", "product_variant"."print_file_name", "product_variant"."print_file_uploaded_at") in (0, 5));--> statement-breakpoint
ALTER TABLE "product_variant" ADD CONSTRAINT "product_variant_print_file_key_check" CHECK ("product_variant"."print_file_key" is null or starts_with("product_variant"."print_file_key", "product_variant"."organization_id" || '/variants/' || "product_variant"."id"::text || '/'));--> statement-breakpoint
ALTER TABLE "product_variant" ADD CONSTRAINT "product_variant_print_file_sha256_check" CHECK ("product_variant"."print_file_sha256" is null or "product_variant"."print_file_sha256" ~ '^[0-9a-f]{64}$');--> statement-breakpoint
ALTER TABLE "product_variant" ADD CONSTRAINT "product_variant_print_file_size_bytes_check" CHECK ("product_variant"."print_file_size_bytes" is null or "product_variant"."print_file_size_bytes" >= 0);