-- users.spam_strictness arrived in 0017_spam_strictness with the default "strict" (spam at 55). Every mailbox here has always used 70,
-- which is "normal", so existing users keep that; a user can still choose another level in Settings.
ALTER TABLE "users" ALTER COLUMN "spam_strictness" SET DEFAULT 'normal';
--> statement-breakpoint
UPDATE "users" SET "spam_strictness" = 'normal';
