CREATE TABLE `migration_jobs` (
	`id` varchar(191) NOT NULL,
	`name` longtext NOT NULL,
	`domain_id` varchar(191),
	`created_by_user_id` varchar(191),
	`phase` varchar(64) NOT NULL DEFAULT 'draft',
	`copy1_finished_at` bigint,
	`copy2_due_at` bigint,
	`copy2_started_at` bigint,
	`copy2_finished_at` bigint,
	`creds_expire_at` bigint NOT NULL,
	`creds_deleted_at` bigint,
	`report_token` varchar(191),
	`completed_at` bigint,
	`created_at` bigint NOT NULL,
	`updated_at` bigint NOT NULL,
	CONSTRAINT `migration_jobs_id` PRIMARY KEY(`id`),
	CONSTRAINT `migration_jobs_report_token_idx` UNIQUE(`report_token`)
);
--> statement-breakpoint
CREATE TABLE `migration_rows` (
	`id` varchar(191) NOT NULL,
	`job_id` varchar(191) NOT NULL,
	`old_address` varchar(191) NOT NULL,
	`host` longtext NOT NULL,
	`port` bigint NOT NULL DEFAULT 993,
	`secure` boolean NOT NULL DEFAULT true,
	`username` longtext NOT NULL,
	`password_enc` longtext,
	`target_mailbox_id` varchar(191),
	`target_address` longtext NOT NULL,
	`plan` longtext,
	`copy1_import_id` longtext,
	`copy2_import_id` longtext,
	`error` longtext,
	`verify_state` varchar(64) NOT NULL DEFAULT 'none',
	`verify_started_at` bigint,
	`verify_result` longtext,
	`verify_error` longtext,
	`verified_at` bigint,
	`created_at` bigint NOT NULL,
	CONSTRAINT `migration_rows_id` PRIMARY KEY(`id`),
	CONSTRAINT `migration_rows_job_old_idx` UNIQUE(`job_id`,`old_address`)
);
--> statement-breakpoint
ALTER TABLE `migration_jobs` ADD CONSTRAINT `migration_jobs_domain_id_domains_id_fk` FOREIGN KEY (`domain_id`) REFERENCES `domains`(`id`) ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `migration_jobs` ADD CONSTRAINT `migration_jobs_created_by_user_id_users_id_fk` FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `migration_rows` ADD CONSTRAINT `migration_rows_job_id_migration_jobs_id_fk` FOREIGN KEY (`job_id`) REFERENCES `migration_jobs`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `migration_rows` ADD CONSTRAINT `migration_rows_target_mailbox_id_mailboxes_id_fk` FOREIGN KEY (`target_mailbox_id`) REFERENCES `mailboxes`(`id`) ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX `migration_jobs_phase_idx` ON `migration_jobs` (`phase`);
--> statement-breakpoint
CREATE INDEX `migration_rows_job_idx` ON `migration_rows` (`job_id`);
