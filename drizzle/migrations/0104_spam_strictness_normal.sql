-- users.spam_strictness arrived in 0093_spam_strictness with the default "strict" (spam at 55). Every mailbox here has always used 70,
-- which is "normal", so existing users keep that; a user can still choose another level in Settings.
-- SQLite cannot change a column default; new accounts get "normal" from src/db/schema/index.ts.
UPDATE `users` SET `spam_strictness` = 'normal';
