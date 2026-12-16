CREATE TABLE `migration_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`domain_id` text,
	`created_by_user_id` text,
	`phase` text DEFAULT 'draft' NOT NULL,
	`copy1_finished_at` integer,
	`copy2_due_at` integer,
	`copy2_started_at` integer,
	`copy2_finished_at` integer,
	`creds_expire_at` integer NOT NULL,
	`creds_deleted_at` integer,
	`report_token` text,
	`completed_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`domain_id`) REFERENCES `domains`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `migration_jobs_report_token_idx` ON `migration_jobs` (`report_token`);
--> statement-breakpoint
CREATE INDEX `migration_jobs_phase_idx` ON `migration_jobs` (`phase`);
--> statement-breakpoint
CREATE TABLE `migration_rows` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text NOT NULL,
	`old_address` text NOT NULL,
	`host` text NOT NULL,
	`port` integer DEFAULT 993 NOT NULL,
	`secure` integer DEFAULT true NOT NULL,
	`username` text NOT NULL,
	`password_enc` text,
	`target_mailbox_id` text,
	`target_address` text NOT NULL,
	`plan` text,
	`copy1_import_id` text,
	`copy2_import_id` text,
	`error` text,
	`verify_state` text DEFAULT 'none' NOT NULL,
	`verify_started_at` integer,
	`verify_result` text,
	`verify_error` text,
	`verified_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `migration_jobs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`target_mailbox_id`) REFERENCES `mailboxes`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `migration_rows_job_idx` ON `migration_rows` (`job_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `migration_rows_job_old_idx` ON `migration_rows` (`job_id`,`old_address`);
