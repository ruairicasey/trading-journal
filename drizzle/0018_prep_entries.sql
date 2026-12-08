CREATE TABLE `prep_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`date` text NOT NULL,
	`status` text DEFAULT 'not_started' NOT NULL,
	`htf_vwap` text DEFAULT '' NOT NULL,
	`mtf_vwap` text DEFAULT '' NOT NULL,
	`htf_range` text DEFAULT '' NOT NULL,
	`flow` text DEFAULT '' NOT NULL,
	`a_tier_setups` text DEFAULT '' NOT NULL,
	`alts` text DEFAULT '' NOT NULL,
	`on_chain` text DEFAULT '' NOT NULL,
	`alerts_done` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `prep_entries_date_uq` ON `prep_entries` (`date`);