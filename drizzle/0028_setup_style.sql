ALTER TABLE `trade_journal` ADD `setup_style_id` text;--> statement-breakpoint
-- the Trade styles list (Settings → Journal lists), only where there isn't one yet; a new database gets it from the seed
INSERT INTO `vocab_items` (`id`, `kind`, `label`, `sort`, `created_at`) SELECT 'style-mean-reversion', 'setup_style', 'Mean reversion', 0, 1798000000000 WHERE NOT EXISTS (SELECT 1 FROM `vocab_items` WHERE `kind` = 'setup_style');--> statement-breakpoint
INSERT INTO `vocab_items` (`id`, `kind`, `label`, `sort`, `created_at`) SELECT 'style-momentum', 'setup_style', 'Momentum', 1, 1798000000000 WHERE NOT EXISTS (SELECT 1 FROM `vocab_items` WHERE `kind` = 'setup_style' AND `id` NOT IN ('style-mean-reversion'));
