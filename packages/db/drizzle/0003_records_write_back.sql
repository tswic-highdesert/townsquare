ALTER TABLE "record_versions" ADD COLUMN "status" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "record_versions" ADD COLUMN "note" text;--> statement-breakpoint
ALTER TABLE "records" ADD COLUMN "source_ref" text;--> statement-breakpoint
ALTER TABLE "records" ADD COLUMN "flag" jsonb;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "records_town_source_idx" ON "records" USING btree ("town_id","source_ref");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "records_flagged_idx" ON "records" USING btree ("town_id") WHERE flag is not null;