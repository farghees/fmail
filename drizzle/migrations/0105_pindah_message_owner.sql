-- Pindah imported a customer's Sent and Drafts folders under the administrator who ran the migration. Unsent drafts are
-- now private to their author (0090_security_hardening), which would hide them from the customer, so those
-- messages go to the owner of the mailbox they were copied into.
UPDATE `messages` SET `user_id` = (SELECT `mailboxes`.`user_id` FROM `mailboxes` WHERE `mailboxes`.`id` = `messages`.`mailbox_id`)
WHERE `direction` = 'outbound'
	AND `raw_r2_key` LIKE 'imports/%'
	AND `mailbox_id` IN (SELECT `target_mailbox_id` FROM `migration_rows`)
	AND `user_id` IN (SELECT `created_by_user_id` FROM `migration_jobs`);
