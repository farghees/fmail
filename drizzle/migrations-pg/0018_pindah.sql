CREATE TABLE "migration_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"domain_id" text,
	"created_by_user_id" text,
	"phase" text DEFAULT 'draft' NOT NULL,
	"copy1_finished_at" bigint,
	"copy2_due_at" bigint,
	"copy2_started_at" bigint,
	"copy2_finished_at" bigint,
	"creds_expire_at" bigint NOT NULL,
	"creds_deleted_at" bigint,
	"report_token" text,
	"completed_at" bigint,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "migration_rows" (
	"id" text PRIMARY KEY NOT NULL,
	"job_id" text NOT NULL,
	"old_address" text NOT NULL,
	"host" text NOT NULL,
	"port" bigint DEFAULT 993 NOT NULL,
	"secure" boolean DEFAULT true NOT NULL,
	"username" text NOT NULL,
	"password_enc" text,
	"target_mailbox_id" text,
	"target_address" text NOT NULL,
	"plan" text,
	"copy1_import_id" text,
	"copy2_import_id" text,
	"error" text,
	"verify_state" text DEFAULT 'none' NOT NULL,
	"verify_started_at" bigint,
	"verify_result" text,
	"verify_error" text,
	"verified_at" bigint,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "migration_jobs" ADD CONSTRAINT "migration_jobs_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "public"."domains"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "migration_jobs" ADD CONSTRAINT "migration_jobs_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "migration_rows" ADD CONSTRAINT "migration_rows_job_id_migration_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."migration_jobs"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "migration_rows" ADD CONSTRAINT "migration_rows_target_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("target_mailbox_id") REFERENCES "public"."mailboxes"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "migration_jobs_report_token_idx" ON "migration_jobs" USING btree ("report_token");
--> statement-breakpoint
CREATE INDEX "migration_jobs_phase_idx" ON "migration_jobs" USING btree ("phase");
--> statement-breakpoint
CREATE INDEX "migration_rows_job_idx" ON "migration_rows" USING btree ("job_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "migration_rows_job_old_idx" ON "migration_rows" USING btree ("job_id","old_address");
