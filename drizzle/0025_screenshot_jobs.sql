CREATE TABLE `screenshot_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`trade_id` text NOT NULL,
	`kind` text NOT NULL,
	`state` text NOT NULL,
	`storage_key` text,
	`source_url` text,
	`screenshot_id` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`trade_id`) REFERENCES `trades`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `screenshot_jobs_trade_kind` ON `screenshot_jobs` (`trade_id`,`kind`);--> statement-breakpoint
CREATE INDEX `screenshot_jobs_state_idx` ON `screenshot_jobs` (`state`);