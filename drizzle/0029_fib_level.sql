ALTER TABLE `trade_journal` ADD `fib_level_id` text;--> statement-breakpoint
-- the Fib levels list (Settings → Journal lists), only where there isn't one yet; a new database gets it from the seed
INSERT INTO `vocab_items` (`id`, `kind`, `label`, `sort`, `created_at`) SELECT 'fib-long-0786', 'fib_level', 'Long 0.786', 0, 1798000000000 WHERE NOT EXISTS (SELECT 1 FROM `vocab_items` WHERE `kind` = 'fib_level');--> statement-breakpoint
INSERT INTO `vocab_items` (`id`, `kind`, `label`, `sort`, `created_at`) SELECT 'fib-short-0236', 'fib_level', 'Short 0.236', 1, 1798000000000 WHERE NOT EXISTS (SELECT 1 FROM `vocab_items` WHERE `kind` = 'fib_level' AND `id` NOT IN ('fib-long-0786'));--> statement-breakpoint
INSERT INTO `vocab_items` (`id`, `kind`, `label`, `sort`, `created_at`) SELECT 'fib-none', 'fib_level', 'No fib level', 2, 1798000000000 WHERE NOT EXISTS (SELECT 1 FROM `vocab_items` WHERE `kind` = 'fib_level' AND `id` NOT IN ('fib-long-0786', 'fib-short-0236'));
