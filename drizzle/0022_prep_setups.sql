CREATE TABLE `prep_setup_trades` (
	`setup_id` text NOT NULL,
	`trade_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`setup_id`, `trade_id`)
);
--> statement-breakpoint
CREATE INDEX `prep_setup_trades_trade_idx` ON `prep_setup_trades` (`trade_id`);--> statement-breakpoint
CREATE TABLE `prep_setups` (
	`id` text PRIMARY KEY NOT NULL,
	`date` text NOT NULL,
	`sort` integer DEFAULT 0 NOT NULL,
	`level` text DEFAULT '' NOT NULL,
	`direction` text,
	`notes` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE INDEX `prep_setups_date_idx` ON `prep_setups` (`date`,`sort`);--> statement-breakpoint
ALTER TABLE `prep_entries` ADD `done_at` integer;--> statement-breakpoint
ALTER TABLE `trade_journal` ADD `prep_setup_id` text;--> statement-breakpoint
ALTER TABLE `trade_journal` ADD `add_rest_at` text;