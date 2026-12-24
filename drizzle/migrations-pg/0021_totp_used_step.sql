-- users.totp_last_used_step: the last accepted TOTP time step, so a code cannot be used twice within its window.
-- NULL for every existing user (their next valid code is accepted and recorded). The name differs from upstream's
-- users.totp_last_step on purpose; see src/db/schema/index.ts.
ALTER TABLE "users" ADD COLUMN "totp_last_used_step" bigint;
