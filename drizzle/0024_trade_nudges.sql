CREATE TABLE `trade_nudges` (
	`trade_id` text PRIMARY KEY NOT NULL,
	`state` text NOT NULL,
	`notified_at` integer,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`trade_id`) REFERENCES `trades`(`id`) ON UPDATE no action ON DELETE cascade
);
