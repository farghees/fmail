CREATE TABLE `domain_relays` (
	`domain_id` varchar(191) NOT NULL,
	`secret_enc` longtext NOT NULL,
	`created_at` bigint NOT NULL,
	CONSTRAINT `domain_relays_domain_id` PRIMARY KEY(`domain_id`),
	CONSTRAINT `domain_relays_domain_id_domains_id_fk` FOREIGN KEY (`domain_id`) REFERENCES `domains`(`id`) ON DELETE cascade
);
