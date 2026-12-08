ALTER TABLE `trade_journal` ADD `a_tier_criteria` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `trade_journal` ADD `trade_style` text;--> statement-breakpoint
ALTER TABLE `trade_journal` ADD `entry_approach` text;--> statement-breakpoint
ALTER TABLE `trade_journal` ADD `order_type` text;--> statement-breakpoint
ALTER TABLE `trade_journal` ADD `rules_broken` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `trade_journal` ADD `two_r_ok` integer;--> statement-breakpoint
ALTER TABLE `trade_journal` ADD `stop_set` integer;--> statement-breakpoint
ALTER TABLE `trade_journal` ADD `sizing_ok` integer;