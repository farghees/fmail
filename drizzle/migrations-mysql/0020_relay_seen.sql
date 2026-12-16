CREATE TABLE `relay_seen` (
	`signature` varchar(191) NOT NULL,
	`seen_at` bigint NOT NULL,
	CONSTRAINT `relay_seen_signature` PRIMARY KEY(`signature`)
);
--> statement-breakpoint
CREATE INDEX `relay_seen_seen_at_idx` ON `relay_seen` (`seen_at`);
