ALTER TABLE "activity" ALTER COLUMN "created_at" SET DEFAULT clock_timestamp();--> statement-breakpoint
CREATE INDEX "idx_activity_created_at" ON "activity" USING btree ("created_at","id");