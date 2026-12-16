CREATE TABLE "relay_seen" (
	"signature" text PRIMARY KEY NOT NULL,
	"seen_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX "relay_seen_seen_at_idx" ON "relay_seen" ("seen_at");
